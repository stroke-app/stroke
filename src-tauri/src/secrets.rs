use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::Manager;

// Session cache: once loaded (or written) it is authoritative for the process,
// so a value is always readable immediately after it is stored - even if the OS
// keychain read-back is flaky, unavailable, or (mis)configured as the mock store.
// Durable persistence still goes to the keychain/file below; this only guarantees
// read-after-write within a run.
static CACHE: OnceLock<Mutex<Option<HashMap<String, String>>>> = OnceLock::new();
fn cache() -> &'static Mutex<Option<HashMap<String, String>>> {
    CACHE.get_or_init(|| Mutex::new(None))
}

// Serialises read-modify-write of the vault. Every caller rewrites the whole
// map, so two unguarded updates (a provider token refresh and an AI key save,
// say) each wrote back the map they read and one silently undid the other.
static VAULT_LOCK: Mutex<()> = Mutex::new(());

// All secrets (AI keys, provider OAuth tokens, Cloudflare tokens) live in one
// JSON map stored in the OS keychain - macOS Keychain, Windows Credential
// Manager, or Linux Secret Service. A plaintext file (`ai-keys.json`) is the
// fallback when the keychain can't hold it, and the pre-keychain format.
const KEYCHAIN_SERVICE: &str = "app.stroke.desktop";
const KEYCHAIN_ACCOUNT: &str = "secrets-vault";

// Windows caps one credential at 2560 bytes of UTF-16 - 1280 characters. A
// single OAuth access + refresh token pair is past that, so the map is split
// across several credentials there. Before this, every write after the first
// sign-in failed, the tokens went to the fallback file, and the next launch
// read the older, smaller credential first: signed out on every restart.
#[cfg(windows)]
const KEYCHAIN_CHUNK_UTF16: usize = 1200;
// macOS and Linux have no practical limit; one chunk keeps a single item.
#[cfg(not(windows))]
const KEYCHAIN_CHUNK_UTF16: usize = 1 << 20;

type Map = HashMap<String, String>;

fn legacy_path(app: &tauri::AppHandle) -> std::path::PathBuf {
    app.path()
        .app_data_dir()
        .expect("app data dir not found")
        .join("ai-keys.json")
}

// ── Credential store ─────────────────────────────────────────────────────────

/// Named secret slots. The OS keychain in the app; an in-memory map in tests.
trait CredStore {
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn set(&self, account: &str, value: &str) -> Result<(), String>;
    fn delete(&self, account: &str) -> Result<(), String>;
    /// Largest value one slot takes, in UTF-16 code units.
    fn max_utf16(&self) -> usize;
}

struct Keychain;

impl Keychain {
    fn entry(account: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|e| e.to_string())
    }
}

impl CredStore for Keychain {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        match Self::entry(account)?.get_password() {
            Ok(s) => Ok(Some(s)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn set(&self, account: &str, value: &str) -> Result<(), String> {
        Self::entry(account)?.set_password(value).map_err(|e| e.to_string())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        match Self::entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
    fn max_utf16(&self) -> usize {
        KEYCHAIN_CHUNK_UTF16
    }
}

// ── Chunked vault format ─────────────────────────────────────────────────────
//
// `secrets-vault` holds a small header, `{"v":2,"gen":"…","chunks":N}`, and the
// map's JSON is split over `secrets-vault.<gen>.<i>`. Each write uses a fresh
// `gen`, so the header flips from the old chunk set to the new one in a single
// write and a failure part-way never leaves a mix of both. A header that is not
// a v2 object is the old format: the whole map in one credential.

#[derive(serde::Serialize, serde::Deserialize)]
struct Header {
    v: u8,
    gen: String,
    chunks: usize,
}

fn chunk_account(gen: &str, i: usize) -> String {
    format!("{KEYCHAIN_ACCOUNT}.{gen}.{i}")
}

/// Split on char boundaries into pieces of at most `max` UTF-16 units.
fn split_utf16(s: &str, max: usize) -> Vec<String> {
    let mut out = vec![String::new()];
    let mut units = 0;
    for c in s.chars() {
        let n = c.len_utf16();
        if units + n > max {
            out.push(String::new());
            units = 0;
        }
        out.last_mut().expect("non-empty").push(c);
        units += n;
    }
    out
}

fn parse_map(s: &str) -> Option<Map> {
    serde_json::from_str::<Map>(s).ok()
}

fn read_header(store: &dyn CredStore) -> Result<Option<(String, Option<Header>)>, String> {
    let Some(raw) = store.get(KEYCHAIN_ACCOUNT)? else {
        return Ok(None);
    };
    // A blank item holds no secrets. Some Secret Service setups leave one
    // behind (an item created while the collection was locked), and reading it
    // as a broken vault failed every load and blocked every save after it.
    if raw.trim().is_empty() {
        return Ok(None);
    }
    let header = serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .filter(|v| v.get("v").and_then(|v| v.as_u64()) == Some(2))
        .and_then(|v| serde_json::from_value::<Header>(v).ok());
    Ok(Some((raw, header)))
}

/// The stored map, `None` when the keychain holds nothing.
fn read_vault(store: &dyn CredStore) -> Result<Option<Map>, String> {
    let Some((raw, header)) = read_header(store)? else {
        return Ok(None);
    };
    let Some(h) = header else {
        // Old single-credential format.
        return parse_map(&raw).map(Some).ok_or_else(|| "keychain vault is not valid JSON".into());
    };
    let mut json = String::new();
    for i in 0..h.chunks {
        json.push_str(
            &store
                .get(&chunk_account(&h.gen, i))?
                .ok_or_else(|| format!("keychain vault is missing part {i}"))?,
        );
    }
    parse_map(&json).map(Some).ok_or_else(|| "keychain vault is not valid JSON".into())
}

/// Write `map` and prove it round-trips. On failure nothing the old header
/// points at has been touched.
fn write_vault(store: &dyn CredStore, map: &Map) -> Result<(), String> {
    let json = serde_json::to_string(map).map_err(|e| e.to_string())?;
    let old = read_header(store).ok().flatten().and_then(|(_, h)| h);
    let gen = {
        let mut b = [0u8; 6];
        getrandom::getrandom(&mut b).map_err(|e| e.to_string())?;
        b.iter().map(|x| format!("{x:02x}")).collect::<String>()
    };
    let chunks = split_utf16(&json, store.max_utf16());
    // Fits in one credential: store the map itself under `secrets-vault`, the
    // old single-credential format. A header plus one chunk is two keychain
    // items, and macOS asks for the password once per item.
    if chunks.len() == 1 {
        store.set(KEYCHAIN_ACCOUNT, &json)?;
        if read_vault(store).ok().flatten().as_ref() != Some(map) {
            return Err("keychain did not keep the vault".into());
        }
        if let Some(h) = old {
            for i in 0..h.chunks {
                let _ = store.delete(&chunk_account(&h.gen, i));
            }
        }
        return Ok(());
    }
    let cleanup_new = |upto: usize| {
        for i in 0..upto {
            let _ = store.delete(&chunk_account(&gen, i));
        }
    };
    for (i, c) in chunks.iter().enumerate() {
        if let Err(e) = store.set(&chunk_account(&gen, i), c) {
            cleanup_new(i);
            return Err(e);
        }
    }
    let header = serde_json::to_string(&Header { v: 2, gen: gen.clone(), chunks: chunks.len() })
        .map_err(|e| e.to_string())?;
    if let Err(e) = store.set(KEYCHAIN_ACCOUNT, &header) {
        cleanup_new(chunks.len());
        return Err(e);
    }
    // A write can "succeed" yet not persist (keyring's mock store, a locked
    // keyring): only a read-back that matches counts.
    if read_vault(store).ok().flatten().as_ref() != Some(map) {
        return Err("keychain did not keep the vault".into());
    }
    if let Some(h) = old {
        for i in 0..h.chunks {
            let _ = store.delete(&chunk_account(&h.gen, i));
        }
    }
    Ok(())
}

/// Remove the vault from the keychain entirely (header first, so a half-done
/// delete reads as empty rather than as a broken vault).
fn clear_vault(store: &dyn CredStore) -> Result<(), String> {
    let old = read_header(store)?.and_then(|(_, h)| h);
    store.delete(KEYCHAIN_ACCOUNT)?;
    if let Some(h) = old {
        for i in 0..h.chunks {
            let _ = store.delete(&chunk_account(&h.gen, i));
        }
    }
    Ok(())
}

// ── Fallback file ────────────────────────────────────────────────────────────

fn write_file<T: serde::Serialize>(path: &Path, map: &T) -> Result<(), String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string(map).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    // Plaintext secrets: private to this user.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
    f.write_all(json.as_bytes())
        .and_then(|_| f.sync_all())
        .map_err(|e| e.to_string())?;
    drop(f);
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

// ── Durable load / persist ───────────────────────────────────────────────────
//
// Invariant: the fallback file exists only while it is the newest copy. A
// keychain write that round-trips deletes it; a keychain write that fails
// writes it and then removes the keychain copy. So on load the file, when
// present, always wins - which also rescues installs where the old code left a
// stale credential in front of a newer file.

#[cfg(test)]
fn load_from(path: &Path, store: &dyn CredStore) -> Map {
    read_durable(path, store).unwrap_or_default()
}

/// What the file or keychain holds right now. `Err` when the keychain refused
/// to answer (a denied macOS prompt, a locked keyring): that is not the same
/// as an empty vault, and must never be written back as one.
fn read_durable(path: &Path, store: &dyn CredStore) -> Result<Map, String> {
    if let Some(map) = std::fs::read_to_string(path).ok().and_then(|s| parse_map(&s)) {
        // Move it into the keychain when that verifiably works.
        let _ = persist_to(path, store, &map);
        return Ok(map);
    }
    let map = read_vault(store)?.unwrap_or_default();
    // A header + single chunk from an earlier version: fold it into one item so
    // later launches prompt once.
    if matches!(read_header(store), Ok(Some((_, Some(h)))) if h.chunks == 1) {
        let _ = write_vault(store, &map);
    }
    Ok(map)
}

/// Changes this process made: a key set to a value, or removed (`None`).
type Changes = HashMap<String, Option<String>>;

fn diff(before: &Map, after: &Map) -> Changes {
    let mut out = Changes::new();
    for (k, v) in after {
        if before.get(k) != Some(v) {
            out.insert(k.clone(), Some(v.clone()));
        }
    }
    for k in before.keys() {
        if !after.contains_key(k) {
            out.insert(k.clone(), None);
        }
    }
    out
}

fn apply(map: &mut Map, changes: &Changes) {
    for (k, v) in changes {
        match v {
            Some(v) => map.insert(k.clone(), v.clone()),
            None => map.remove(k),
        };
    }
}

/// Apply `changes` to what is stored now and write the result back. Only the
/// keys this process changed are touched, so a sign-in the other app (Stroke
/// or Stroke Nightly, which share the vault) saved since this one started is
/// kept. Returns the merged map. On `Err` nothing was written.
fn commit(path: &Path, store: &dyn CredStore, changes: &Changes) -> Result<Map, String> {
    let mut map = read_current(path, store)?;
    if !changes.is_empty() {
        apply(&mut map, changes);
        persist_to(path, store, &map)?;
    }
    Ok(map)
}

// ── No keychain service at all ───────────────────────────────────────────────
//
// Plenty of Linux setups run no Secret Service (a bare window manager, a
// container, a KeePassXC that is not started yet). Every read fails there, and
// since a failed read must never be written back as an empty vault, nothing was
// ever saved: passwords and sign-ins were gone after each restart. The changes
// themselves are safe to keep, though. They go to `secrets-pending.json` as a
// list of changes, never as a whole vault, and are applied to the real vault
// the first time a keychain answers.

/// True when the error says that no keychain service exists here, as opposed to
/// one that is locked, denied, or slow to start.
fn no_keychain_service(err: &str) -> bool {
    [
        // dbus-daemon, then dbus-broker.
        "org.freedesktop.secrets was not provided by any .service files",
        "org.freedesktop.secrets is not activatable",
        // No session bus to ask.
        "Unable to autolaunch a dbus-daemon",
    ]
    .iter()
    .any(|m| err.contains(m))
}

fn pending_path(path: &Path) -> std::path::PathBuf {
    path.with_file_name("secrets-pending.json")
}

fn read_pending(path: &Path) -> Option<Changes> {
    let raw = std::fs::read_to_string(pending_path(path)).ok()?;
    serde_json::from_str::<Changes>(&raw).ok().filter(|c| !c.is_empty())
}

/// `read_durable`, with the changes saved while there was no keychain folded in
/// and written back. They stay on disk until that write succeeds.
fn read_current(path: &Path, store: &dyn CredStore) -> Result<Map, String> {
    let mut map = read_durable(path, store)?;
    if let Some(changes) = read_pending(path) {
        apply(&mut map, &changes);
        persist_to(path, store, &map)?;
        let p = pending_path(path);
        if std::fs::remove_file(&p).is_err() {
            // Left in place it would undo later changes on the next read.
            write_file(&p, &Changes::new())?;
        }
    }
    Ok(map)
}

/// Keep `changes` on disk until a keychain exists. Newer changes win.
fn save_pending(path: &Path, changes: &Changes) -> Result<(), String> {
    let mut all = read_pending(path).unwrap_or_default();
    all.extend(changes.iter().map(|(k, v)| (k.clone(), v.clone())));
    write_file(&pending_path(path), &all)
}

fn persist_to(path: &Path, store: &dyn CredStore, map: &Map) -> Result<(), String> {
    if write_vault(store, map).is_ok() {
        if path.exists() && std::fs::remove_file(path).is_err() {
            // Could not delete it: keep it current instead, or it would win the
            // next load with old contents.
            write_file(path, map)?;
        }
        return Ok(());
    }
    // Keychain missing, too small, or not round-tripping: the file becomes the
    // store, and the keychain copy goes so it can never be read instead of it.
    write_file(path, map)?;
    let _ = clear_vault(store);
    Ok(())
}

// Set once a full round of retries has failed in this run. The retries are for
// a Secret Service that is still starting; callers after that ask once.
static GAVE_UP: AtomicBool = AtomicBool::new(false);

/// Present when the last launch found no keychain service. That launch waited
/// out the retries; the next one asks once instead of holding the window back
/// for 1.5 seconds again. Any answer from a keychain removes it.
fn absent_marker(path: &Path) -> std::path::PathBuf {
    path.with_file_name("no-keychain")
}

/// The durable vault, retried briefly when the keychain refuses: right after
/// login, or after an update relaunches the app, the Secret Service can answer
/// with an error for a moment while it unlocks.
fn load_durable(
    path: &Path,
    store: &dyn CredStore,
    gave_up: &AtomicBool,
    sleep: impl Fn(std::time::Duration),
) -> Result<Map, String> {
    let marker = absent_marker(path);
    let mut attempt = 0;
    loop {
        let err = match read_current(path, store) {
            Ok(map) => {
                gave_up.store(false, Ordering::Relaxed);
                let _ = std::fs::remove_file(&marker);
                return Ok(map);
            }
            Err(e) => e,
        };
        let absent = no_keychain_service(&err);
        if attempt == 3 || gave_up.load(Ordering::Relaxed) || (absent && marker.exists()) {
            if !gave_up.swap(true, Ordering::Relaxed) {
                log::warn!("secrets: keychain unreadable: {err}");
            }
            if absent && !marker.exists() {
                let _ = write_file(&marker, &true);
            }
            return Err(err);
        }
        attempt += 1;
        sleep(std::time::Duration::from_millis(250 * attempt));
    }
}

/// The vault, or `Err` when the keychain could not be read. A failed read is
/// not cached: it used to be stored as an empty vault for the rest of the run,
/// which read as "signed out" and put up the sign-in screen after an update.
/// With no keychain service, the answer is what was saved without one, and it
/// is not cached either, so a service that starts later is still picked up.
pub(crate) fn try_read_all(app: &tauri::AppHandle) -> Result<Map, String> {
    let mut guard = cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = guard.as_ref() {
        return Ok(map.clone());
    }
    let path = legacy_path(app);
    match load_durable(&path, &Keychain, &GAVE_UP, std::thread::sleep) {
        Ok(map) => {
            *guard = Some(map.clone());
            Ok(map)
        }
        Err(e) if no_keychain_service(&e) => {
            let changes = read_pending(&path).ok_or(e)?;
            let mut map = Map::new();
            apply(&mut map, &changes);
            Ok(map)
        }
        Err(e) => Err(e),
    }
}

pub(crate) fn read_all(app: &tauri::AppHandle) -> Map {
    try_read_all(app).unwrap_or_default()
}

// Changes not yet written because the durable store could not be read. They
// are kept for this run and retried on the next write.
static PENDING: Mutex<Option<Changes>> = Mutex::new(None);

fn set_cache(map: &Map) {
    *cache().lock().unwrap_or_else(|e| e.into_inner()) = Some(map.clone());
}

/// Read, change and write the vault as one step. Use this for every change.
///
/// `f` runs on the session cache, but only the keys it changed are written,
/// applied to a fresh read of the durable store. Stroke and Stroke Nightly
/// share the vault and can run at once; writing the whole cached map back put
/// every other key as it was when this process started, so one app signing in
/// to Cloudflare was undone the next time the other saved anything, and both
/// showed "Not connected" after a restart. When the store can't be read the
/// change stays in this session only, rather than overwriting what is there.
/// When there is no store at all, it is also saved to be applied to one later.
pub(crate) fn update<R>(app: &tauri::AppHandle, f: impl FnOnce(&mut Map) -> R) -> Result<R, String> {
    let _guard = VAULT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let before = read_all(app);
    let mut after = before.clone();
    let r = f(&mut after);
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    let changes = pending.get_or_insert_with(Changes::new);
    changes.extend(diff(&before, &after));
    match commit(&legacy_path(app), &Keychain, changes) {
        Ok(merged) => {
            *pending = None;
            set_cache(&merged);
        }
        Err(e) => {
            if no_keychain_service(&e) {
                if let Err(e) = save_pending(&legacy_path(app), changes) {
                    log::warn!("secrets: no keychain, and the change could not be saved: {e}");
                }
            } else {
                log::warn!("secrets: keychain unreadable, keeping the change for this session: {e}");
            }
            set_cache(&after);
        }
    }
    Ok(r)
}

/// The vault as stored right now, with this session's unsaved changes on
/// top. For a refresh token: the other app may have rotated it since launch,
/// and the cached one is then rejected. Falls back to the cache.
pub(crate) fn read_fresh(app: &tauri::AppHandle) -> Map {
    let _guard = VAULT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    match read_current(&legacy_path(app), &Keychain) {
        Ok(mut map) => {
            if let Some(changes) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                apply(&mut map, changes);
            }
            set_cache(&map);
            map
        }
        Err(_) => read_all(app),
    }
}

// ── Keychain access must never run on the caller's thread ────────────────────
//
// A keychain call blocks for an unbounded time: the first one of a run can put
// the OS "<app> wants to use your confidential information" prompt on screen and
// only returns once the user answers it. Tauri runs a command *without* `async`
// on the main thread (see "Async Commands" in the Tauri docs), and blocking the
// main thread stalls the event loop - the window stops compositing and shows an
// unpainted surface (pure white) for as long as the prompt is up. Inside an
// async command the same call instead parks a runtime worker, stalling unrelated
// queries.
//
// So every path that can reach the keychain goes through `read_all_async` /
// `update_async`, which move the blocking work to the dedicated blocking pool.
// The sync `read_all`/`update` stay for use *inside* those closures.
async fn off_thread<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())
}

pub(crate) async fn read_all_async(app: &tauri::AppHandle) -> Map {
    let app = app.clone();
    // A join error here means the closure panicked; an empty vault is the same
    // answer callers already handle for "nothing stored yet".
    off_thread(move || read_all(&app)).await.unwrap_or_default()
}

pub(crate) async fn try_read_all_async(app: &tauri::AppHandle) -> Result<Map, String> {
    let app = app.clone();
    off_thread(move || try_read_all(&app)).await.unwrap_or_else(|_| Err("vault read panicked".into()))
}

pub(crate) async fn read_fresh_async(app: &tauri::AppHandle) -> Map {
    let app = app.clone();
    off_thread(move || read_fresh(&app)).await.unwrap_or_default()
}

pub(crate) async fn update_async<R, F>(app: &tauri::AppHandle, f: F) -> Result<R, String>
where
    F: FnOnce(&mut Map) -> R + Send + 'static,
    R: Send + 'static,
{
    let app = app.clone();
    off_thread(move || update(&app, f)).await?
}

#[tauri::command]
pub async fn ai_store_key(
    app: tauri::AppHandle,
    profile_id: String,
    api_key: String,
) -> Result<(), String> {
    update_async(&app, move |map| {
        if api_key.is_empty() {
            map.remove(&profile_id);
        } else {
            map.insert(profile_id, api_key);
        }
    })
    .await
}

#[tauri::command]
pub async fn ai_load_key(app: tauri::AppHandle, profile_id: String) -> Result<String, String> {
    Ok(read_all_async(&app)
        .await
        .get(&profile_id)
        .cloned()
        .unwrap_or_default())
}

#[tauri::command]
pub async fn ai_delete_key(app: tauri::AppHandle, profile_id: String) -> Result<(), String> {
    update_async(&app, move |map| {
        map.remove(&profile_id);
    })
    .await
}

// ── Saved-connection secrets ─────────────────────────────────────────────────
//
// Passwords, tokens and keys of saved connections, as one JSON object keyed by
// connection id (stores/connections.js splits them out of the connection list,
// which lives in localStorage and connections.json). Kept in the same vault as
// the AI keys, so there is one keychain item and one prompt.

const CONN_SECRETS_KEY: &str = "__connection_secrets__";

#[tauri::command]
pub async fn conn_secrets_read(app: tauri::AppHandle) -> Result<Option<String>, String> {
    Ok(read_all_async(&app).await.get(CONN_SECRETS_KEY).cloned())
}

#[tauri::command]
pub async fn conn_secrets_write(app: tauri::AppHandle, json: String) -> Result<(), String> {
    serde_json::from_str::<serde_json::Value>(&json).map_err(|e| format!("Not JSON: {e}"))?;
    update_async(&app, move |map| {
        if json.trim().is_empty() || json.trim() == "{}" {
            map.remove(CONN_SECRETS_KEY);
        } else {
            map.insert(CONN_SECRETS_KEY.to_string(), json);
        }
    })
    .await
}

// Stroke and Stroke Nightly share this vault (same keychain service) and can
// run at once, but each process trusts its own session cache. A write built
// from that cache put back whatever the process read at launch, so one track
// silently dropped passwords the other had saved since. The connection
// secrets are therefore read fresh from the durable store before a merge, and
// written as a merge: ids this app sends are replaced, ids it names as deleted
// are removed, and every other id is left as the other app saved it.

/// The connection secrets as the durable store holds them right now, or `None`
/// when it can't be read (then the session cache is the best answer).
fn fresh_conn_secrets(app: &tauri::AppHandle) -> Option<Option<String>> {
    let path = legacy_path(app);
    if let Some(map) = std::fs::read_to_string(&path).ok().and_then(|s| parse_map(&s)) {
        return Some(map.get(CONN_SECRETS_KEY).cloned());
    }
    match read_vault(&Keychain) {
        Ok(map) => Some(map.and_then(|m| m.get(CONN_SECRETS_KEY).cloned())),
        Err(_) => None,
    }
}

/// `base` (the stored `{ id: { field: secret } }`) with `set` applied (an empty
/// object clears that id) and `removed` ids dropped. `None` when nothing is left.
fn merge_conn_secrets(base: Option<&str>, set: &serde_json::Map<String, serde_json::Value>, removed: &[String]) -> Option<String> {
    let mut map: serde_json::Map<String, serde_json::Value> = base
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    for (id, sec) in set {
        if sec.as_object().is_some_and(|o| !o.is_empty()) {
            map.insert(id.clone(), sec.clone());
        } else {
            map.remove(id);
        }
    }
    for id in removed {
        map.remove(id);
    }
    (!map.is_empty()).then(|| serde_json::Value::Object(map).to_string())
}

/// Like `conn_secrets_read`, but from the durable store, so secrets the other
/// track saved after this one started are seen. Refreshes the session cache.
#[tauri::command]
pub async fn conn_secrets_read_fresh(app: tauri::AppHandle) -> Result<Option<String>, String> {
    update_async(&app.clone(), move |map| {
        if let Some(fresh) = fresh_conn_secrets(&app) {
            match &fresh {
                Some(v) => map.insert(CONN_SECRETS_KEY.to_string(), v.clone()),
                None => map.remove(CONN_SECRETS_KEY),
            };
        }
        map.get(CONN_SECRETS_KEY).cloned()
    })
    .await
}

/// Merge this app's connection secrets into the vault: `set` is
/// `{ id: { field: secret } }` for every connection this app has (an empty
/// object clears that id), `removed` the ids it deleted.
#[tauri::command]
pub async fn conn_secrets_merge(app: tauri::AppHandle, set: String, removed: Vec<String>) -> Result<(), String> {
    let set: serde_json::Value = serde_json::from_str(&set).map_err(|e| format!("Not JSON: {e}"))?;
    let set = set.as_object().cloned().ok_or("Expected an object of connection secrets")?;
    update_async(&app.clone(), move |map| {
        let base = match fresh_conn_secrets(&app) {
            Some(fresh) => fresh,
            None => map.get(CONN_SECRETS_KEY).cloned(),
        };
        match merge_conn_secrets(base.as_deref(), &set, &removed) {
            Some(v) => map.insert(CONN_SECRETS_KEY.to_string(), v),
            None => map.remove(CONN_SECRETS_KEY),
        };
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn connection_secrets_merge_keeps_the_other_tracks_ids() {
        let base = r#"{"stable":{"password":"s"},"nightly":{"password":"n"},"old":{"password":"o"}}"#;
        let set: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(r#"{"stable":{"password":"s2"},"cleared":{},"new":{"apiKey":"k"}}"#).unwrap();
        let out: serde_json::Value =
            serde_json::from_str(&merge_conn_secrets(Some(base), &set, &["old".into()]).unwrap()).unwrap();
        assert_eq!(out["stable"]["password"], "s2");
        assert_eq!(out["nightly"]["password"], "n", "an id this app never had is left alone");
        assert_eq!(out["new"]["apiKey"], "k");
        assert!(out.get("old").is_none() && out.get("cleared").is_none());
        let empty = serde_json::Map::new();
        assert_eq!(merge_conn_secrets(Some(r#"{"a":{"password":"x"}}"#), &empty, &["a".into()]), None);
    }

    /// In-memory keychain with Windows' per-credential limit, and switches to
    /// make it refuse writes.
    struct MemStore {
        slots: RefCell<HashMap<String, String>>,
        max: usize,
        fail_writes: RefCell<bool>,
    }

    impl MemStore {
        fn new(max: usize) -> Self {
            Self { slots: RefCell::new(HashMap::new()), max, fail_writes: RefCell::new(false) }
        }
    }

    impl CredStore for MemStore {
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            Ok(self.slots.borrow().get(account).cloned())
        }
        fn set(&self, account: &str, value: &str) -> Result<(), String> {
            if *self.fail_writes.borrow() {
                return Err("keychain unavailable".into());
            }
            // What Windows Credential Manager enforces (keyring's TooLong).
            if value.encode_utf16().count() * 2 > 2560 {
                return Err("Attribute 'password' is longer than platform limit of 2560 chars".into());
            }
            self.slots.borrow_mut().insert(account.into(), value.into());
            Ok(())
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            self.slots.borrow_mut().remove(account);
            Ok(())
        }
        fn max_utf16(&self) -> usize {
            self.max
        }
    }

    fn big_map() -> Map {
        // Roughly an access + refresh token pair per provider, plus an AI key.
        let token = "x".repeat(1800);
        HashMap::from([
            ("__prisma_access__".into(), token.clone()),
            ("__prisma_refresh__".into(), token.clone()),
            ("__neon_access__".into(), token),
            ("openai".into(), "sk-test".into()),
        ])
    }

    fn tmp_path(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("stroke-secrets-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("ai-keys.json")
    }

    #[test]
    fn a_vault_past_the_windows_limit_round_trips_in_chunks() {
        let store = MemStore::new(1200);
        let map = big_map();
        write_vault(&store, &map).unwrap();
        assert_eq!(read_vault(&store).unwrap(), Some(map));
        assert!(store.slots.borrow().len() > 2, "expected several chunks");
    }

    #[test]
    fn rewriting_drops_the_previous_chunks() {
        let store = MemStore::new(1200);
        write_vault(&store, &big_map()).unwrap();
        let small = HashMap::from([("k".to_string(), "v".to_string())]);
        write_vault(&store, &small).unwrap();
        assert_eq!(read_vault(&store).unwrap(), Some(small));
        // Small enough for one credential: a single item, no header.
        assert_eq!(store.slots.borrow().len(), 1);
    }

    #[test]
    fn a_header_with_one_chunk_is_folded_into_one_item_on_load() {
        let store = MemStore::new(1 << 20);
        let map = HashMap::from([("openai".to_string(), "sk".to_string())]);
        store.slots.borrow_mut().insert(chunk_account("abc", 0), serde_json::to_string(&map).unwrap());
        store.slots.borrow_mut().insert(KEYCHAIN_ACCOUNT.into(), r#"{"v":2,"gen":"abc","chunks":1}"#.into());
        assert_eq!(load_from(&tmp_path("fold"), &store), map);
        assert_eq!(store.slots.borrow().len(), 1);
        assert_eq!(read_vault(&store).unwrap(), Some(map));
    }

    #[test]
    fn the_old_single_credential_format_still_reads() {
        let store = MemStore::new(1200);
        store.slots.borrow_mut().insert(KEYCHAIN_ACCOUNT.into(), r#"{"openai":"sk-old"}"#.into());
        assert_eq!(read_vault(&store).unwrap().unwrap()["openai"], "sk-old");
    }

    #[test]
    fn a_blank_credential_reads_as_empty_and_can_be_written_over() {
        let store = MemStore::new(1200);
        store.slots.borrow_mut().insert(KEYCHAIN_ACCOUNT.into(), String::new());
        assert_eq!(read_vault(&store).unwrap(), None);
        let path = tmp_path("blank");
        let mut changes = Changes::new();
        changes.insert("openai".into(), Some("sk-new".into()));
        assert_eq!(commit(&path, &store, &changes).unwrap()["openai"], "sk-new");
        assert_eq!(read_vault(&store).unwrap().unwrap()["openai"], "sk-new");
    }

    #[test]
    fn a_newer_fallback_file_beats_a_stale_credential() {
        // What the old code left behind on Windows: a small credential from
        // before sign-in, and the tokens only in the file.
        let store = MemStore::new(1200);
        store.slots.borrow_mut().insert(KEYCHAIN_ACCOUNT.into(), r#"{"openai":"sk-old"}"#.into());
        let path = tmp_path("stale");
        write_file(&path, &big_map()).unwrap();

        let loaded = load_from(&path, &store);
        assert_eq!(loaded, big_map());
        // ...and it was moved into the (chunked) keychain, file gone.
        assert_eq!(read_vault(&store).unwrap(), Some(big_map()));
        assert!(!path.exists());
    }

    #[test]
    fn a_failing_keychain_falls_back_to_the_file_and_stays_signed_in() {
        let store = MemStore::new(1200);
        store.slots.borrow_mut().insert(KEYCHAIN_ACCOUNT.into(), r#"{"openai":"sk-old"}"#.into());
        *store.fail_writes.borrow_mut() = true;
        let path = tmp_path("fallback");

        persist_to(&path, &store, &big_map()).unwrap();
        // The stale credential can't be read in place of the file any more.
        assert_eq!(read_vault(&store).unwrap(), None);
        // Next launch.
        assert_eq!(load_from(&path, &store), big_map());
    }

    #[test]
    fn a_write_keeps_keys_the_other_app_saved_since_launch() {
        // Nightly started with only an AI key; Stable then signed in to
        // Cloudflare. Nightly saving a connection must not undo that.
        let store = MemStore::new(1 << 20);
        let path = tmp_path("merge");
        let at_launch = HashMap::from([("openai".to_string(), "sk".to_string())]);
        write_vault(&store, &at_launch).unwrap();
        let mut other = at_launch.clone();
        other.insert("__cf_access_token__".into(), "cf".into());
        write_vault(&store, &other).unwrap();

        let mut mine = at_launch.clone();
        mine.insert("__connection_secrets__".into(), "{}".into());
        mine.remove("openai");
        let merged = commit(&path, &store, &diff(&at_launch, &mine)).unwrap();
        assert_eq!(merged["__cf_access_token__"], "cf");
        assert_eq!(merged["__connection_secrets__"], "{}");
        assert!(!merged.contains_key("openai"), "a removal still applies");
        assert_eq!(read_vault(&store).unwrap(), Some(merged));
    }

    #[test]
    fn an_unreadable_keychain_is_never_overwritten() {
        struct Locked(MemStore);
        impl CredStore for Locked {
            fn get(&self, _: &str) -> Result<Option<String>, String> {
                Err("User canceled the operation.".into())
            }
            fn set(&self, a: &str, v: &str) -> Result<(), String> { self.0.set(a, v) }
            fn delete(&self, a: &str) -> Result<(), String> { self.0.delete(a) }
            fn max_utf16(&self) -> usize { self.0.max_utf16() }
        }
        let store = Locked(MemStore::new(1 << 20));
        store.0.slots.borrow_mut().insert(KEYCHAIN_ACCOUNT.into(), r#"{"__cf_access_token__":"cf"}"#.into());
        let path = tmp_path("locked");
        let changes = Changes::from([("openai".to_string(), Some("sk".to_string()))]);
        assert!(commit(&path, &store, &changes).is_err());
        assert_eq!(store.0.slots.borrow()[KEYCHAIN_ACCOUNT], r#"{"__cf_access_token__":"cf"}"#);
        assert!(!path.exists());
    }

    const NO_SERVICE: &str = "Platform secure storage failure: DBus error: The name org.freedesktop.secrets was not provided by any .service files";

    /// A keychain that answers every read with `err` while `down` is set.
    struct Flaky {
        inner: MemStore,
        down: RefCell<Option<&'static str>>,
        reads: RefCell<usize>,
    }
    impl Flaky {
        fn new(err: &'static str) -> Self {
            Self { inner: MemStore::new(1 << 20), down: RefCell::new(Some(err)), reads: RefCell::new(0) }
        }
    }
    impl CredStore for Flaky {
        fn get(&self, a: &str) -> Result<Option<String>, String> {
            *self.reads.borrow_mut() += 1;
            match *self.down.borrow() {
                Some(e) => Err(e.into()),
                None => self.inner.get(a),
            }
        }
        fn set(&self, a: &str, v: &str) -> Result<(), String> {
            match *self.down.borrow() {
                Some(e) => Err(e.into()),
                None => self.inner.set(a, v),
            }
        }
        fn delete(&self, a: &str) -> Result<(), String> { self.inner.delete(a) }
        fn max_utf16(&self) -> usize { self.inner.max_utf16() }
    }

    /// Attempts and total milliseconds slept for one load.
    fn load(path: &Path, store: &Flaky, gave_up: &AtomicBool) -> (Result<Map, String>, usize, u128) {
        *store.reads.borrow_mut() = 0;
        let slept = RefCell::new(0);
        let r = load_durable(path, store, gave_up, |d| *slept.borrow_mut() += d.as_millis());
        let n = *store.reads.borrow();
        (r, n, slept.into_inner())
    }

    #[test]
    fn a_machine_with_no_keychain_service_waits_once_not_on_every_launch() {
        let store = Flaky::new(NO_SERVICE);
        let path = tmp_path("absent");
        let run = AtomicBool::new(false);
        let (r, reads, slept) = load(&path, &store, &run);
        assert!(r.is_err());
        assert_eq!((reads, slept), (4, 1500));
        // Later callers in the same run ask once.
        assert_eq!((load(&path, &store, &run).1, load(&path, &store, &run).2), (1, 0));
        // So does the next launch.
        assert_eq!((load(&path, &store, &AtomicBool::new(false)).1), 1);
        // A keychain that turns up is used, and gets its retries back.
        *store.down.borrow_mut() = None;
        assert!(load(&path, &store, &AtomicBool::new(false)).0.is_ok());
        *store.down.borrow_mut() = Some(NO_SERVICE);
        assert_eq!(load(&path, &store, &AtomicBool::new(false)).2, 1500);
    }

    #[test]
    fn a_locked_keychain_is_retried_on_every_launch() {
        let store = Flaky::new("Couldn't access platform secure storage: locked");
        let path = tmp_path("locked-retry");
        assert_eq!(load(&path, &store, &AtomicBool::new(false)).2, 1500);
        assert_eq!(load(&path, &store, &AtomicBool::new(false)).2, 1500);
    }

    #[test]
    fn changes_made_without_a_keychain_reach_the_vault_once_there_is_one() {
        let store = Flaky::new(NO_SERVICE);
        store.inner.set(KEYCHAIN_ACCOUNT, r#"{"__cf_access_token__":"cf","openai":"old","stale":"x"}"#).unwrap();
        let path = tmp_path("pending");
        let first = Changes::from([("openai".to_string(), Some("a".to_string())), ("stale".to_string(), None)]);
        assert!(commit(&path, &store, &first).is_err());
        save_pending(&path, &first).unwrap();
        save_pending(&path, &Changes::from([("openai".to_string(), Some("b".to_string()))])).unwrap();
        assert!(!path.exists(), "a partial vault must never sit in the fallback file");

        *store.down.borrow_mut() = None;
        let want = Map::from([("__cf_access_token__".to_string(), "cf".to_string()), ("openai".to_string(), "b".to_string())]);
        assert_eq!(read_current(&path, &store).unwrap(), want);
        assert_eq!(read_vault(&store).unwrap(), Some(want));
        assert!(!pending_path(&path).exists());
    }

    #[test]
    fn split_respects_the_limit_and_char_boundaries() {
        let s = "aé😀".repeat(500);
        let parts = split_utf16(&s, 7);
        assert!(parts.iter().all(|p| p.encode_utf16().count() <= 7));
        assert_eq!(parts.concat(), s);
    }
}
