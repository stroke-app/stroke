//! Stroke Pair, this computer's side: the phone app reaches the databases open
//! here through the stroke.click relay, from anywhere.
//!
//! The webview runs the relay host (src/lib/phone-host.js); Rust keeps what
//! must not live in localStorage and talks to the account:
//!
//! - The pairing (host id, relay room, room key, the room's host secret) is in
//!   the keychain vault, so restarting Stroke doesn't break a paired phone.
//!   Reset makes a new one and cuts every phone off.
//! - Signed in with sync unlocked, the host is saved on the account, sealed
//!   with the sync key (the same record format sync uses), so a phone signed
//!   in to the same account lists it without scanning anything.
//! - "Connect your phone" hands the phone a sign-in code plus the sync key,
//!   sealed with a key that is only in the QR. stroke.click stores bytes it
//!   cannot read and deletes them after one use or five minutes.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::account::{base_url, http, load_token};

/// Vault entry holding the pairing.
const PAIR_VAULT: &str = "__stroke_pair__";
/// AAD for the phone hand-over. The phone opens it with the same string.
const LINK_AAD: &[u8] = b"stroke-link-v1";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub host_id: String,
    pub room: String,
    pub key: String,
    pub secret: String,
}

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn random_b64(n: usize) -> String {
    let mut b = vec![0u8; n];
    getrandom::getrandom(&mut b).expect("getrandom failed");
    b64(&b)
}

fn token_ok(s: &str) -> bool {
    (16..=64).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

impl Pairing {
    /// Same sizes as `strokedb pair` (cli/src/pair.js newPairing).
    fn fresh() -> Self {
        Pairing { host_id: random_b64(12), room: random_b64(16), key: random_b64(32), secret: random_b64(32) }
    }

    fn valid(&self) -> bool {
        [&self.host_id, &self.room, &self.key, &self.secret].iter().all(|s| token_ok(s))
    }
}

/// The pairing plus the name phones show for this computer.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairInfo {
    #[serde(flatten)]
    pub pairing: Pairing,
    pub name: String,
}

/// The saved pairing, or a new one saved for next time, and this computer's name.
#[tauri::command]
pub async fn pair_pairing(app: tauri::AppHandle, reset: bool) -> Result<PairInfo, String> {
    let pairing = load_pairing(&app, reset).await?;
    Ok(PairInfo { pairing, name: crate::account::raw_device_name().await })
}

async fn load_pairing(app: &tauri::AppHandle, reset: bool) -> Result<Pairing, String> {
    if !reset {
        let saved = crate::secrets::read_all_async(app).await.get(PAIR_VAULT).cloned();
        if let Some(p) = saved.and_then(|raw| serde_json::from_str::<Pairing>(&raw).ok()).filter(Pairing::valid) {
            return Ok(p);
        }
    }
    let p = Pairing::fresh();
    let json = serde_json::to_string(&p).map_err(|e| e.to_string())?;
    crate::secrets::update_async(app, move |m| {
        m.insert(PAIR_VAULT.to_string(), json);
    })
    .await?;
    Ok(p)
}

/// The server's error message, or a plain one for the status.
async fn error_text(resp: reqwest::Response) -> String {
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    body["message"]
        .as_str()
        .or_else(|| body["error"]["message"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| format!("stroke.click answered HTTP {status}"))
}

/// The host entry as the account stores it: `{v, kind, name, room, key}`
/// sealed with the sync key, record kind "host", id = host id.
pub fn seal_host(sync_key: &[u8; 32], host_id: &str, name: &str, room: &str, key: &str) -> String {
    let plain = json!({ "v": 1, "kind": "desktop", "name": name, "room": room, "key": key }).to_string();
    crate::sync::encrypt_record(sync_key, "host", host_id, &plain)
}

/// Save this computer as a host on the account. `false` when it can't yet:
/// not signed in, or sync not unlocked on this computer (no key to seal with).
#[tauri::command]
pub async fn pair_register(app: tauri::AppHandle) -> Result<bool, String> {
    let Some(token) = load_token(&app).await else { return Ok(false) };
    let Some((sync_key, _)) = crate::sync::load_local(&app).await else { return Ok(false) };
    let p = load_pairing(&app, false).await?;
    let name = crate::account::raw_device_name().await;
    let sealed = seal_host(&sync_key, &p.host_id, &name, &p.room, &p.key);
    let resp = http()
        .put(format!("{}/api/hosts/{}", base_url(), p.host_id))
        .bearer_auth(token)
        .json(&json!({ "kind": "desktop", "sealed": sealed }))
        .send()
        .await
        .map_err(|e| format!("Couldn't reach stroke.click: {e}"))?;
    if !resp.status().is_success() {
        return Err(error_text(resp).await);
    }
    Ok(true)
}

/// Take a host off the account (before a reset, or when turning access off).
#[tauri::command]
pub async fn pair_unregister(app: tauri::AppHandle, host_id: String) -> Result<(), String> {
    if !token_ok(&host_id) {
        return Err("Invalid host id".into());
    }
    let Some(token) = load_token(&app).await else { return Ok(()) };
    let resp = http()
        .delete(format!("{}/api/hosts/{host_id}", base_url()))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("Couldn't reach stroke.click: {e}"))?;
    if !resp.status().is_success() && resp.status() != reqwest::StatusCode::NOT_FOUND {
        return Err(error_text(resp).await);
    }
    Ok(())
}

/// What the phone gets from the QR, sealed with the transfer key.
pub fn seal_hand_over(transfer: &[u8; 32], sync_key: &[u8; 32], wrapped: &str) -> String {
    let plain = json!({ "v": 1, "syncKey": b64(sync_key), "wrapped": wrapped }).to_string();
    crate::sync::seal(transfer, plain.as_bytes(), LINK_AAD)
}

/// "Connect your phone": a one-time code that signs the phone in to this
/// account. With sync unlocked here, the sync key rides along (sealed), so the
/// phone needs no passphrase. Returns `{url, expiresAt, withKey}`.
#[tauri::command]
pub async fn pair_phone_link(app: tauri::AppHandle) -> Result<Value, String> {
    let token = load_token(&app).await.ok_or_else(|| "Sign in to Stroke first.".to_string())?;
    let mut transfer = [0u8; 32];
    getrandom::getrandom(&mut transfer).map_err(|e| e.to_string())?;
    let local = crate::sync::load_local(&app).await;
    let sealed = local.as_ref().map(|(k, wrapped)| seal_hand_over(&transfer, k, wrapped));
    let resp = http()
        .post(format!("{}/api/mobile/link", base_url()))
        .bearer_auth(token)
        .json(&json!({ "sealed": sealed }))
        .send()
        .await
        .map_err(|e| format!("Couldn't reach stroke.click: {e}"))?;
    if !resp.status().is_success() {
        return Err(error_text(resp).await);
    }
    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    let code = body["code"].as_str().ok_or("stroke.click sent no code")?;
    let mut fragment = format!("c={code}");
    if local.is_some() {
        fragment.push_str(&format!("&t={}", b64(&transfer)));
    }
    Ok(json!({
        "url": format!("{}/link#{fragment}", base_url()),
        "expiresAt": body["expires_at"],
        "withKey": local.is_some(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_pairings_are_valid_and_distinct() {
        let a = Pairing::fresh();
        let b = Pairing::fresh();
        assert!(a.valid() && b.valid());
        assert_ne!(a.room, b.room);
        assert_ne!(a.key, b.key);
        // Same shape the CLI writes: 12/16/32/32 random bytes.
        assert_eq!((a.host_id.len(), a.room.len(), a.key.len(), a.secret.len()), (16, 22, 43, 43));
        let json = serde_json::to_value(&a).unwrap();
        assert!(json.get("hostId").is_some(), "camelCase for the webview: {json}");
    }

    #[test]
    fn rejects_damaged_pairings() {
        let mut p = Pairing::fresh();
        p.room = "short".into();
        assert!(!p.valid());
        let mut p = Pairing::fresh();
        p.key = "has/slash/and+plus/aaaaaaaaaaaaaaaaaaaa".into();
        assert!(!p.valid());
    }

    #[test]
    fn host_record_opens_with_the_sync_key_only() {
        let key = [7u8; 32];
        let sealed = seal_host(&key, "host1234abcd5678", "Laptop", "room", "k");
        let plain = crate::sync::decrypt_record(&key, "host", "host1234abcd5678", &sealed).unwrap();
        let v: Value = serde_json::from_str(&plain).unwrap();
        assert_eq!(v["name"], "Laptop");
        assert_eq!(v["kind"], "desktop");
        // Bound to its id: moving it to another host id fails.
        assert!(crate::sync::decrypt_record(&key, "host", "otherhost1234567", &sealed).is_err());
        assert!(crate::sync::decrypt_record(&[8u8; 32], "host", "host1234abcd5678", &sealed).is_err());
    }

    #[test]
    fn hand_over_opens_with_the_transfer_key() {
        let t = [1u8; 32];
        let sync_key = [2u8; 32];
        let sealed = seal_hand_over(&t, &sync_key, "wrapped-blob");
        let plain = crate::sync::open(&t, &sealed, LINK_AAD).unwrap();
        let v: Value = serde_json::from_slice(&plain).unwrap();
        assert_eq!(v["syncKey"], b64(&sync_key));
        assert_eq!(v["wrapped"], "wrapped-blob");
        assert!(crate::sync::open(&sync_key, &sealed, LINK_AAD).is_err());
    }
}
