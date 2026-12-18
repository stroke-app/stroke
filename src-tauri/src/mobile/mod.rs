//! Mobile companion: lets the Stroke phone app browse this computer's
//! databases over the local network.
//!
//! The phone can't run Stroke's drivers, so it asks this app instead. The
//! server is off until the person starts it in Settings → Mobile, and it is
//! read-only: connections, schemas, tables, row counts and pages of rows.
//!
//! Pairing: the desktop shows a one-time code (8 characters, 10 minutes, 5
//! tries). The phone sends it with its name and gets a device token back. Only
//! a SHA-256 of each token is kept, in `mobile-devices.json`, so a revoked
//! phone is cut off on its next request.

pub mod server;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};
use tokio::sync::oneshot;

/// Port the server tries first, so a paired phone finds it again after a restart.
pub const PREFERRED_PORT: u16 = 39850;
const DEVICES_FILE: &str = "mobile-devices.json";
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LEN: usize = 8;
const CODE_TTL: Duration = Duration::from_secs(600);
const CODE_ATTEMPTS: u8 = 5;

/// A paired phone. The token itself is never stored.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub created_at: u64,
    #[serde(default)]
    pub last_seen: u64,
}

/// What the Settings page shows about a paired phone.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub created_at: u64,
    pub last_seen: u64,
}

impl From<&Device> for DeviceInfo {
    fn from(d: &Device) -> Self {
        Self { id: d.id.clone(), name: d.name.clone(), created_at: d.created_at, last_seen: d.last_seen }
    }
}

#[derive(Debug, Clone)]
pub struct PairingCode {
    pub code: String,
    pub expires: Instant,
    pub attempts_left: u8,
}

/// Paired devices and the open pairing code, shared with the server.
#[derive(Default)]
pub struct Registry {
    pub devices: Vec<Device>,
    pub pairing: Option<PairingCode>,
    pub file: Option<PathBuf>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PairError {
    NoCode,
    Expired,
    Wrong { attempts_left: u8 },
}

impl PairError {
    pub fn message(&self) -> String {
        match self {
            PairError::NoCode => "There is no pairing code open. Open Settings → Mobile in Stroke on your computer and press Pair a phone.".into(),
            PairError::Expired => "That code expired. Press Pair a phone in Stroke for a new one.".into(),
            PairError::Wrong { attempts_left: 0 } => "Wrong code. The code is closed now; press Pair a phone in Stroke for a new one.".into(),
            PairError::Wrong { attempts_left } => format!("Wrong code. {attempts_left} tries left."),
        }
    }
}

pub fn hash_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0u8; N];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("No randomness for a pairing code: {e}"))?;
    Ok(bytes)
}

/// A code people can read off a screen and type: no 0/O, 1/I/L.
pub fn new_code() -> Result<String, String> {
    let bytes = random_bytes::<CODE_LEN>()?;
    // 256 % 31 leaves a small bias; irrelevant for a 5-try, 10-minute code.
    Ok(bytes.iter().map(|b| CODE_ALPHABET[(*b as usize) % CODE_ALPHABET.len()] as char).collect())
}

/// Upper-case and drop spaces and dashes, so "abcd-efgh" matches.
pub fn normalize_code(code: &str) -> String {
    code.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

impl Registry {
    pub fn load(file: PathBuf) -> Self {
        let devices = std::fs::read_to_string(&file)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<Device>>(&s).ok())
            .unwrap_or_default();
        Self { devices, pairing: None, file: Some(file) }
    }

    fn save(&self) -> Result<(), String> {
        let Some(file) = &self.file else { return Ok(()) };
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let json = serde_json::to_string_pretty(&self.devices).map_err(|e| e.to_string())?;
        std::fs::write(file, json).map_err(|e| format!("Could not save paired phones: {e}"))
    }

    pub fn open_code(&mut self) -> Result<String, String> {
        let code = new_code()?;
        self.pairing = Some(PairingCode { code: code.clone(), expires: Instant::now() + CODE_TTL, attempts_left: CODE_ATTEMPTS });
        Ok(code)
    }

    /// Check a code from a phone. A right code is used up; a wrong one costs a try.
    pub fn redeem(&mut self, code: &str, now: Instant) -> Result<(), PairError> {
        let Some(open) = self.pairing.as_mut() else { return Err(PairError::NoCode) };
        if now >= open.expires {
            self.pairing = None;
            return Err(PairError::Expired);
        }
        // Both sides are short ASCII; compare every byte so timing says nothing.
        let given = normalize_code(code);
        let matches = given.len() == open.code.len()
            && given.bytes().zip(open.code.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0;
        if matches {
            self.pairing = None;
            return Ok(());
        }
        open.attempts_left = open.attempts_left.saturating_sub(1);
        let attempts_left = open.attempts_left;
        if attempts_left == 0 {
            self.pairing = None;
        }
        Err(PairError::Wrong { attempts_left })
    }

    /// Add a phone and return its token (shown to the phone once).
    pub fn add_device(&mut self, name: &str) -> Result<(Device, String), String> {
        let token: String = random_bytes::<32>()?.iter().map(|b| format!("{b:02x}")).collect();
        let id: String = random_bytes::<8>()?.iter().map(|b| format!("{b:02x}")).collect();
        let name = name.trim();
        let name: String = if name.is_empty() { "Phone".to_string() } else { name.chars().take(60).collect() };
        let now = now_secs();
        let device = Device { id, name, token_hash: hash_token(&token), created_at: now, last_seen: now };
        self.devices.push(device.clone());
        self.save()?;
        Ok((device, token))
    }

    pub fn revoke(&mut self, id: &str) -> Result<(), String> {
        self.devices.retain(|d| d.id != id);
        self.save()
    }

    /// The device a bearer token belongs to, marking it seen.
    pub fn authenticate(&mut self, token: &str) -> Option<DeviceInfo> {
        if token.is_empty() {
            return None;
        }
        let hash = hash_token(token);
        let device = self.devices.iter_mut().find(|d| d.token_hash == hash)?;
        device.last_seen = now_secs();
        Some(DeviceInfo::from(&*device))
    }

    pub fn infos(&self) -> Vec<DeviceInfo> {
        self.devices.iter().map(DeviceInfo::from).collect()
    }
}

pub struct MobileState {
    pub registry: Arc<Mutex<Registry>>,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
    port: Mutex<u16>,
}

impl Default for MobileState {
    fn default() -> Self {
        Self { registry: Arc::new(Mutex::new(Registry::default())), shutdown_tx: Mutex::new(None), port: Mutex::new(0) }
    }
}

impl MobileState {
    /// Called once from `setup()`: reads the paired phones from disk.
    pub fn init(&self, app: &AppHandle) {
        let _ = APP.set(app.clone());
        if let Ok(dir) = app.path().app_data_dir() {
            if let Ok(mut r) = self.registry.lock() {
                *r = Registry::load(dir.join(DEVICES_FILE));
            }
        }
    }
}

static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MobileStatus {
    pub running: bool,
    pub port: u16,
    /// Addresses a phone on the same network can use, best first.
    pub addresses: Vec<String>,
    pub host_name: String,
    pub devices: Vec<DeviceInfo>,
}

fn status_of(mobile: &MobileState) -> Result<MobileStatus, String> {
    let running = mobile.shutdown_tx.lock().map_err(|e| e.to_string())?.is_some();
    let raw = *mobile.port.lock().map_err(|e| e.to_string())?;
    let port = if raw > 0 { raw } else { PREFERRED_PORT };
    let devices = mobile.registry.lock().map_err(|e| e.to_string())?.infos();
    let addresses = if running { lan_addresses().into_iter().map(|ip| format!("{ip}:{port}")).collect() } else { Vec::new() };
    Ok(MobileStatus { running, port, addresses, host_name: host_name(), devices })
}

#[tauri::command]
pub async fn mobile_start(app: AppHandle, mobile: State<'_, MobileState>) -> Result<MobileStatus, String> {
    if mobile.shutdown_tx.lock().map_err(|e| e.to_string())?.is_none() {
        let preferred = match *mobile.port.lock().map_err(|e| e.to_string())? {
            0 => PREFERRED_PORT,
            p => p,
        };
        let (listener, port) = bind_lan(preferred).await?;
        let (tx, rx) = oneshot::channel::<()>();
        let ctx = server::Ctx::new(app.clone(), Arc::clone(&mobile.registry));
        tokio::spawn(server::serve(listener, ctx, rx));
        *mobile.port.lock().map_err(|e| e.to_string())? = port;
        *mobile.shutdown_tx.lock().map_err(|e| e.to_string())? = Some(tx);
    }
    status_of(&mobile)
}

#[tauri::command]
pub async fn mobile_stop(mobile: State<'_, MobileState>) -> Result<MobileStatus, String> {
    if let Some(tx) = mobile.shutdown_tx.lock().map_err(|e| e.to_string())?.take() {
        let _ = tx.send(());
    }
    if let Ok(mut r) = mobile.registry.lock() {
        r.pairing = None;
    }
    status_of(&mobile)
}

#[tauri::command(async)]
pub fn mobile_status(mobile: State<'_, MobileState>) -> Result<MobileStatus, String> {
    status_of(&mobile)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingInfo {
    pub code: String,
    pub expires_in_secs: u64,
}

/// Open a new pairing code (replacing any open one).
#[tauri::command(async)]
pub fn mobile_pairing_code(mobile: State<'_, MobileState>) -> Result<PairingInfo, String> {
    let code = mobile.registry.lock().map_err(|e| e.to_string())?.open_code()?;
    Ok(PairingInfo { code, expires_in_secs: CODE_TTL.as_secs() })
}

#[tauri::command(async)]
pub fn mobile_cancel_pairing(mobile: State<'_, MobileState>) -> Result<(), String> {
    mobile.registry.lock().map_err(|e| e.to_string())?.pairing = None;
    Ok(())
}

#[tauri::command(async)]
pub fn mobile_revoke_device(id: String, mobile: State<'_, MobileState>) -> Result<MobileStatus, String> {
    mobile.registry.lock().map_err(|e| e.to_string())?.revoke(&id)?;
    status_of(&mobile)
}

/// Tell the Settings page a phone paired, so it can close the code.
pub fn emit_paired(device: &DeviceInfo) {
    if let Some(app) = APP.get() {
        use tauri::Emitter;
        let _ = app.emit("mobile-paired", device.clone());
    }
}

// ── Connect requests ─────────────────────────────────────────────────────────
// Each driver's connect (credentials from the keychain, SSH tunnels, provider
// token refresh) lives in the window, so a phone's "open this database" is
// handed to it, and the window answers through `mobile_connect_result`.

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MobileConnect {
    pub request_id: u64,
    pub connection_id: String,
    pub device: String,
}

static CONNECT_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
type ConnectWaiters = std::collections::HashMap<u64, oneshot::Sender<Option<String>>>;
static CONNECT_WAIT: std::sync::LazyLock<Mutex<ConnectWaiters>> = std::sync::LazyLock::new(Default::default);
/// An unreachable host takes ~30 s to fail; leave room for that plus a PIN prompt.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(90);

pub async fn request_connect(connection_id: &str, device: &str) -> Result<(), String> {
    use tauri::Emitter;
    let app = APP.get().ok_or("Stroke's window isn't available.")?;
    let request_id = CONNECT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let (tx, rx) = oneshot::channel();
    CONNECT_WAIT.lock().map_err(|e| e.to_string())?.insert(request_id, tx);
    let payload = MobileConnect { request_id, connection_id: connection_id.to_string(), device: device.to_string() };
    if let Err(e) = app.emit("mobile-connect", payload) {
        if let Ok(mut w) = CONNECT_WAIT.lock() {
            w.remove(&request_id);
        }
        return Err(e.to_string());
    }
    let answer = tokio::time::timeout(CONNECT_TIMEOUT, rx).await;
    if let Ok(mut w) = CONNECT_WAIT.lock() {
        w.remove(&request_id);
    }
    match answer {
        Ok(Ok(None)) => Ok(()),
        Ok(Ok(Some(err))) => Err(err),
        Ok(Err(_)) => Err("Stroke closed the request.".into()),
        Err(_) => Err("Stroke on your computer didn't answer. It may be locked or still connecting.".into()),
    }
}

/// The window's answer to a `mobile-connect` request: None when connected.
#[tauri::command]
pub fn mobile_connect_result(request_id: u64, error: Option<String>) {
    let tx = CONNECT_WAIT.lock().ok().and_then(|mut w| w.remove(&request_id));
    if let Some(tx) = tx {
        let _ = tx.send(error);
    }
}

// ── Network ──────────────────────────────────────────────────────────────────

async fn bind_lan(preferred: u16) -> Result<(tokio::net::TcpListener, u16), String> {
    for port in preferred..preferred.saturating_add(20) {
        if let Ok(l) = tokio::net::TcpListener::bind(("0.0.0.0", port)).await {
            return Ok((l, port));
        }
    }
    Err(format!("No free port from {preferred} to {}.", preferred.saturating_add(19)))
}

/// This machine's address on the network its default route uses. A UDP
/// "connect" only picks a route; no packet is sent.
fn lan_addresses() -> Vec<std::net::IpAddr> {
    let mut out = Vec::new();
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("192.0.2.1:9").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if !addr.ip().is_loopback() && !addr.ip().is_unspecified() {
                    out.push(addr.ip());
                }
            }
        }
    }
    out
}

/// The computer's name as people know it ("Ana's MacBook Pro").
pub fn host_name() -> String {
    static NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    NAME.get_or_init(|| {
        let from_cmd = |cmd: &str, args: &[&str]| {
            std::process::Command::new(cmd)
                .args(args)
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        };
        let name = if cfg!(target_os = "macos") {
            from_cmd("scutil", &["--get", "ComputerName"])
        } else if cfg!(windows) {
            std::env::var("COMPUTERNAME").ok()
        } else {
            std::fs::read_to_string("/etc/hostname").ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
                .or_else(|| from_cmd("hostname", &[]))
        };
        name.unwrap_or_else(|| "Computer".to_string())
    })
    .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> Registry {
        Registry::default()
    }

    #[test]
    fn codes_are_readable() {
        for _ in 0..200 {
            let c = new_code().unwrap();
            assert_eq!(c.len(), CODE_LEN);
            assert!(c.bytes().all(|b| CODE_ALPHABET.contains(&b)), "{c}");
        }
    }

    #[test]
    fn a_right_code_pairs_once() {
        let mut r = registry();
        let code = r.open_code().unwrap();
        let typed = format!("{}-{}", &code[..4], &code[4..]).to_lowercase();
        assert_eq!(r.redeem(&typed, Instant::now()), Ok(()));
        assert_eq!(r.redeem(&code, Instant::now()), Err(PairError::NoCode));
    }

    #[test]
    fn wrong_codes_close_the_code_after_five() {
        let mut r = registry();
        let code = r.open_code().unwrap();
        for left in (0..CODE_ATTEMPTS).rev() {
            assert_eq!(r.redeem("ZZZZZZZZ", Instant::now()), Err(PairError::Wrong { attempts_left: left }));
        }
        // Even the right code is refused now.
        assert_eq!(r.redeem(&code, Instant::now()), Err(PairError::NoCode));
    }

    #[test]
    fn codes_expire() {
        let mut r = registry();
        let code = r.open_code().unwrap();
        assert_eq!(r.redeem(&code, Instant::now() + CODE_TTL), Err(PairError::Expired));
    }

    #[test]
    fn tokens_authenticate_until_revoked() {
        let mut r = registry();
        let (device, token) = r.add_device("  Ana's iPhone ").unwrap();
        assert_eq!(device.name, "Ana's iPhone");
        assert_ne!(device.token_hash, token, "only the hash is kept");
        assert_eq!(r.authenticate(&token).map(|d| d.id), Some(device.id.clone()));
        assert!(r.authenticate("nope").is_none());
        assert!(r.authenticate("").is_none());
        r.revoke(&device.id).unwrap();
        assert!(r.authenticate(&token).is_none());
    }

    #[test]
    fn devices_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("stroke-mobile-test-{}", std::process::id()));
        let file = dir.join(DEVICES_FILE);
        let _ = std::fs::remove_file(&file);
        let mut r = Registry::load(file.clone());
        let (_, token) = r.add_device("Pixel").unwrap();
        let mut again = Registry::load(file.clone());
        assert_eq!(again.authenticate(&token).map(|d| d.name), Some("Pixel".into()));
        let raw = std::fs::read_to_string(&file).unwrap();
        assert!(!raw.contains(&token), "the token never reaches the disk");
        let _ = std::fs::remove_dir_all(dir);
    }
}
