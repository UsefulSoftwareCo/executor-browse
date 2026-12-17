//! Per-vault encryption at rest.
//!
//! * A local **master key** (`<data_dir>/master.key`, `0600`, or `SQ_MASTER_KEY`) wraps every
//!   vault key. It never leaves the device.
//! * Every vault owns a random 256-bit **DEK** (AES-256-GCM). The primary DEK is stored wrapped in
//!   `vaults.wrapped_dek_b64`; all DEKs a vault has ever used live wrapped in `vault_keys`, so data
//!   sealed before a pairing adopted a peer's DEK stays readable without a rewrite.
//! * Every vault also owns a local **index key** used for keyed lookup hashes (e.g. history URLs),
//!   so row keys in SQLite never expose plaintext. Index keys never leave the device.
//! * Sealed envelopes are `SQE1 | key_id(8) | nonce(12) | ciphertext+tag`, authenticated with
//!   associated data that binds them to their vault and row, so ciphertexts cannot be swapped.

use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, RwLock},
};

use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::Engine;
use zeroize::Zeroizing;

#[cfg(windows)]
mod dpapi;

pub const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;
const KEY_ID_LEN: usize = 8;
const SEAL_MAGIC: &[u8; 4] = b"SQE1";
const WRAP_MAGIC: &[u8; 4] = b"SQW1";
const MASTER_KEY_FILE: &str = "master.key";

pub type RawKey = Zeroizing<[u8; KEY_LEN]>;

pub fn random_key() -> RawKey {
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    rand::RngCore::fill_bytes(&mut rand::rng(), key.as_mut());
    key
}

pub fn random_token(prefix: &str) -> String {
    let mut bytes = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::rng(), &mut bytes);
    format!(
        "{prefix}{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    )
}

/// Hash for secrets stored at rest (agent tokens, pairing secrets). Comparisons of the resulting
/// `blake3::Hash` values are constant-time.
pub fn secret_hash(secret: &str) -> String {
    blake3::derive_key("squishy v1 secret hash", secret.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn random_nonce() -> [u8; NONCE_LEN] {
    let mut nonce = [0u8; NONCE_LEN];
    rand::RngCore::fill_bytes(&mut rand::rng(), &mut nonce);
    nonce
}

fn cipher_for(key: &[u8; KEY_LEN]) -> Aes256Gcm {
    Aes256Gcm::new_from_slice(key).expect("AES-256 key is 32 bytes")
}

fn aead_seal(cipher: &Aes256Gcm, nonce: &[u8; NONCE_LEN], aad: &[u8], msg: &[u8]) -> Vec<u8> {
    cipher
        .encrypt(&(*nonce).into(), Payload { msg, aad })
        .expect("AES-GCM encryption cannot fail for in-memory buffers")
}

fn aead_open(cipher: &Aes256Gcm, nonce: &[u8], aad: &[u8], msg: &[u8]) -> Result<Vec<u8>> {
    let nonce: [u8; NONCE_LEN] = nonce
        .try_into()
        .map_err(|_| anyhow!("Invalid nonce length"))?;
    cipher
        .decrypt(&nonce.into(), Payload { msg, aad })
        .map_err(|_| anyhow!("Decryption failed (wrong key or tampered ciphertext)"))
}

/// Parses a 32-byte key from hex (64 chars) or base64 (standard or URL-safe, padded or not).
pub fn parse_key(raw: &str) -> Result<RawKey> {
    let trimmed = raw.trim();
    let bytes = if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        hex::decode(trimmed)?
    } else {
        let engines = [
            base64::engine::general_purpose::STANDARD,
            base64::engine::general_purpose::STANDARD_NO_PAD,
            base64::engine::general_purpose::URL_SAFE,
            base64::engine::general_purpose::URL_SAFE_NO_PAD,
        ];
        engines
            .iter()
            .find_map(|e| e.decode(trimmed).ok())
            .ok_or_else(|| anyhow!("Key is neither 64 hex chars nor base64"))?
    };
    let bytes = Zeroizing::new(bytes);
    ensure!(
        bytes.len() == KEY_LEN,
        "Key must decode to exactly 32 bytes"
    );
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    key.copy_from_slice(&bytes);
    Ok(key)
}

/// Writes `bytes` to a new file readable only by the current user.
pub fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .with_context(|| format!("Cannot create {}", path.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

/// Ensures an existing secret file is a regular file and not readable by group/other.
pub fn tighten_private_file(path: &Path) -> Result<()> {
    let meta = path.symlink_metadata()?;
    ensure!(meta.is_file(), "{} must be a regular file", path.display());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        }
    }
    Ok(())
}

/// The device-local key that wraps every vault key.
pub struct MasterKey {
    cipher: Aes256Gcm,
}

impl MasterKey {
    pub fn from_raw(key: &[u8; KEY_LEN]) -> Self {
        Self {
            cipher: cipher_for(key),
        }
    }

    /// Loads `SQ_MASTER_KEY` when set, otherwise `<data_dir>/master.key` (created `0600` on first run).
    pub fn load_or_create(data_dir: &Path) -> Result<Self> {
        if let Ok(raw) = std::env::var("SQ_MASTER_KEY")
            && !raw.trim().is_empty()
        {
            let key = parse_key(&raw).context("Invalid SQ_MASTER_KEY")?;
            return Ok(Self::from_raw(&key));
        }
        let path = data_dir.join(MASTER_KEY_FILE);
        if path.exists() {
            tighten_private_file(&path)?;
            let raw = Zeroizing::new(std::fs::read(&path)?);
            #[cfg(windows)]
            let raw = dpapi::unprotect(&raw)?;
            ensure!(
                raw.len() == KEY_LEN,
                "master.key must contain exactly 32 bytes"
            );
            let mut key = Zeroizing::new([0u8; KEY_LEN]);
            key.copy_from_slice(&raw);
            return Ok(Self::from_raw(&key));
        }
        let key = random_key();
        #[cfg(windows)]
        write_private_file(&path, &dpapi::protect(key.as_ref())?)?;
        #[cfg(not(windows))]
        write_private_file(&path, key.as_ref())?;
        Ok(Self::from_raw(&key))
    }

    fn aad(purpose: &str) -> Vec<u8> {
        let mut aad = b"squishy-wrap-v1\0".to_vec();
        aad.extend_from_slice(purpose.as_bytes());
        aad
    }

    pub fn seal(&self, purpose: &str, plaintext: &[u8]) -> Vec<u8> {
        let nonce = random_nonce();
        let mut out = WRAP_MAGIC.to_vec();
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&aead_seal(
            &self.cipher,
            &nonce,
            &Self::aad(purpose),
            plaintext,
        ));
        out
    }

    pub fn open(&self, purpose: &str, sealed: &[u8]) -> Result<Vec<u8>> {
        ensure!(
            sealed.len() > 4 + NONCE_LEN && &sealed[..4] == WRAP_MAGIC,
            "Not a master-key envelope"
        );
        aead_open(
            &self.cipher,
            &sealed[4..4 + NONCE_LEN],
            &Self::aad(purpose),
            &sealed[4 + NONCE_LEN..],
        )
    }

    pub fn wrap_key(&self, purpose: &str, key: &[u8; KEY_LEN]) -> String {
        base64::engine::general_purpose::STANDARD.encode(self.seal(purpose, key))
    }

    pub fn unwrap_key(&self, purpose: &str, wrapped_b64: &str) -> Result<RawKey> {
        let sealed = base64::engine::general_purpose::STANDARD
            .decode(wrapped_b64.trim())
            .context("Wrapped key is not base64")?;
        let raw = Zeroizing::new(self.open(purpose, &sealed)?);
        ensure!(raw.len() == KEY_LEN, "Unwrapped key has the wrong length");
        let mut key = Zeroizing::new([0u8; KEY_LEN]);
        key.copy_from_slice(&raw);
        Ok(key)
    }
}

pub fn dek_purpose(vault_id: &str) -> String {
    format!("vault-dek:{vault_id}")
}

pub fn index_purpose(vault_id: &str) -> String {
    format!("vault-index:{vault_id}")
}

pub fn key_id(raw: &[u8; KEY_LEN]) -> [u8; KEY_ID_LEN] {
    let derived = blake3::derive_key("squishy v1 vault key id", raw);
    let mut id = [0u8; KEY_ID_LEN];
    id.copy_from_slice(&derived[..KEY_ID_LEN]);
    id
}

pub fn key_id_hex(raw: &[u8; KEY_LEN]) -> String {
    hex::encode(key_id(raw))
}

/// Wraps a DEK for transfer to a peer during pairing, keyed by the single-use ticket secret.
pub fn wrap_for_transfer(ticket_secret: &str, vault_id: &str, dek: &[u8; KEY_LEN]) -> String {
    let wrap_key = blake3::derive_key("squishy v1 pairing dek transfer", ticket_secret.as_bytes());
    let cipher = cipher_for(&wrap_key);
    let nonce = random_nonce();
    let aad = format!("pair-dek:{vault_id}");
    let mut out = nonce.to_vec();
    out.extend_from_slice(&aead_seal(&cipher, &nonce, aad.as_bytes(), dek));
    base64::engine::general_purpose::STANDARD.encode(out)
}

pub fn unwrap_from_transfer(
    ticket_secret: &str,
    vault_id: &str,
    wrapped_b64: &str,
) -> Result<RawKey> {
    let wrap_key = blake3::derive_key("squishy v1 pairing dek transfer", ticket_secret.as_bytes());
    let cipher = cipher_for(&wrap_key);
    let data = base64::engine::general_purpose::STANDARD.decode(wrapped_b64.trim())?;
    ensure!(data.len() > NONCE_LEN, "Transferred DEK is truncated");
    let aad = format!("pair-dek:{vault_id}");
    let raw = Zeroizing::new(aead_open(
        &cipher,
        &data[..NONCE_LEN],
        aad.as_bytes(),
        &data[NONCE_LEN..],
    )?);
    ensure!(raw.len() == KEY_LEN, "Transferred DEK has the wrong length");
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    key.copy_from_slice(&raw);
    Ok(key)
}

struct VaultDek {
    raw: RawKey,
    cipher: Aes256Gcm,
}

/// All key material for one vault, unwrapped in memory.
pub struct VaultKeys {
    vault_id: String,
    primary: [u8; KEY_ID_LEN],
    deks: HashMap<[u8; KEY_ID_LEN], VaultDek>,
    index_key: RawKey,
}

impl VaultKeys {
    pub(crate) const SEAL_OVERHEAD: usize = SEAL_MAGIC.len() + KEY_ID_LEN + NONCE_LEN + 16;

    pub fn new(vault_id: &str, primary: RawKey, index_key: RawKey) -> Self {
        let id = key_id(&primary);
        let mut deks = HashMap::new();
        deks.insert(
            id,
            VaultDek {
                cipher: cipher_for(&primary),
                raw: primary,
            },
        );
        Self {
            vault_id: vault_id.to_string(),
            primary: id,
            deks,
            index_key,
        }
    }

    pub fn with_dek(mut self, raw: RawKey) -> Self {
        let id = key_id(&raw);
        self.deks.insert(
            id,
            VaultDek {
                cipher: cipher_for(&raw),
                raw,
            },
        );
        self
    }

    pub fn primary_dek(&self) -> &[u8; KEY_LEN] {
        &self.deks[&self.primary].raw
    }

    pub fn primary_key_id(&self) -> String {
        hex::encode(self.primary)
    }

    fn aad(&self, purpose: &str) -> Vec<u8> {
        let mut aad = b"squishy-seal-v1\0".to_vec();
        aad.extend_from_slice(self.vault_id.as_bytes());
        aad.push(0);
        aad.extend_from_slice(purpose.as_bytes());
        aad
    }

    pub fn seal(&self, purpose: &str, plaintext: &[u8]) -> Vec<u8> {
        let dek = &self.deks[&self.primary];
        let nonce = random_nonce();
        let mut out = Vec::with_capacity(Self::SEAL_OVERHEAD + plaintext.len());
        out.extend_from_slice(SEAL_MAGIC);
        out.extend_from_slice(&self.primary);
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&aead_seal(
            &dek.cipher,
            &nonce,
            &self.aad(purpose),
            plaintext,
        ));
        out
    }

    pub fn open(&self, purpose: &str, sealed: &[u8]) -> Result<Vec<u8>> {
        let header = 4 + KEY_ID_LEN + NONCE_LEN;
        ensure!(
            sealed.len() > header && &sealed[..4] == SEAL_MAGIC,
            "Not a vault envelope"
        );
        let id: [u8; KEY_ID_LEN] = sealed[4..4 + KEY_ID_LEN].try_into().expect("slice length");
        let Some(dek) = self.deks.get(&id) else {
            bail!(
                "Vault {} has no key {} for this ciphertext",
                self.vault_id,
                hex::encode(id)
            );
        };
        aead_open(
            &dek.cipher,
            &sealed[4 + KEY_ID_LEN..header],
            &self.aad(purpose),
            &sealed[header..],
        )
    }

    pub fn seal_json<T: serde::Serialize>(&self, purpose: &str, value: &T) -> Result<Vec<u8>> {
        let json = Zeroizing::new(serde_json::to_vec(value)?);
        Ok(self.seal(purpose, &json))
    }

    pub fn open_json<T: serde::de::DeserializeOwned>(
        &self,
        purpose: &str,
        sealed: &[u8],
    ) -> Result<T> {
        let plain = Zeroizing::new(self.open(purpose, sealed)?);
        Ok(serde_json::from_slice(&plain)?)
    }

    /// Stable across pairing and DEK changes, fresh after deletion and recreation.
    pub fn instance_id(&self) -> String {
        self.index("local-vault-instance", &self.vault_id)
    }

    /// Keyed lookup hash, stable for this device and vault, revealing nothing about `value`.
    pub fn index(&self, domain: &str, value: &str) -> String {
        let mut hasher = blake3::Hasher::new_keyed(&self.index_key);
        hasher.update(domain.as_bytes());
        hasher.update(&[0]);
        hasher.update(value.as_bytes());
        hasher.finalize().to_hex()[..40].to_string()
    }
}

/// Unwrapped key material for every live vault.
#[derive(Clone, Default)]
pub struct Keyring {
    vaults: Arc<RwLock<HashMap<String, Arc<VaultKeys>>>>,
}

impl Keyring {
    pub fn get(&self, vault_id: &str) -> Result<Arc<VaultKeys>> {
        self.vaults
            .read()
            .expect("keyring lock")
            .get(vault_id)
            .cloned()
            .ok_or_else(|| anyhow!("Unknown vault '{vault_id}'"))
    }

    pub fn contains(&self, vault_id: &str) -> bool {
        self.vaults
            .read()
            .expect("keyring lock")
            .contains_key(vault_id)
    }

    pub fn insert(&self, keys: VaultKeys) {
        self.vaults
            .write()
            .expect("keyring lock")
            .insert(keys.vault_id.clone(), Arc::new(keys));
    }

    pub fn remove(&self, vault_id: &str) {
        self.vaults.write().expect("keyring lock").remove(vault_id);
    }

    pub fn vault_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .vaults
            .read()
            .expect("keyring lock")
            .keys()
            .cloned()
            .collect();
        ids.sort();
        ids
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_envelopes_are_bound_to_vault_and_purpose() -> Result<()> {
        let keys = VaultKeys::new("personal", random_key(), random_key());
        let sealed = keys.seal("cookies:github.com", b"session=secret");
        assert!(!sealed.windows(6).any(|w| w == b"secret"));
        assert_eq!(keys.open("cookies:github.com", &sealed)?, b"session=secret");
        assert!(keys.open("cookies:evil.com", &sealed).is_err());
        let other = VaultKeys::new("work", random_key(), random_key());
        assert!(other.open("cookies:github.com", &sealed).is_err());
        Ok(())
    }

    #[test]
    fn adopted_dek_keeps_old_ciphertexts_readable() -> Result<()> {
        let old = random_key();
        let before = VaultKeys::new("personal", Zeroizing::new(*old), random_key());
        let sealed_old = before.seal("op", b"old data");
        let index_key = random_key();
        let adopted = random_key();
        let after = VaultKeys::new("personal", adopted, index_key).with_dek(old);
        assert_eq!(after.open("op", &sealed_old)?, b"old data");
        let sealed_new = after.seal("op", b"new data");
        assert_eq!(&sealed_new[4..12], &key_id(after.primary_dek()));
        assert!(before.open("op", &sealed_new).is_err());
        Ok(())
    }

    #[test]
    fn master_key_wraps_and_env_formats_parse() -> Result<()> {
        let raw = random_key();
        let master = MasterKey::from_raw(&raw);
        let dek = random_key();
        let wrapped = master.wrap_key(&dek_purpose("personal"), &dek);
        assert_eq!(
            *master.unwrap_key(&dek_purpose("personal"), &wrapped)?,
            *dek
        );
        assert!(master.unwrap_key(&dek_purpose("work"), &wrapped).is_err());
        assert_eq!(*parse_key(&hex::encode(*raw))?, *raw);
        assert_eq!(
            *parse_key(&base64::engine::general_purpose::STANDARD.encode(*raw))?,
            *raw
        );
        assert!(parse_key("too-short").is_err());

        let dir = tempfile::tempdir()?;
        let a = MasterKey::load_or_create(dir.path())?;
        let b = MasterKey::load_or_create(dir.path())?;
        assert_eq!(b.open("p", &a.seal("p", b"x"))?, b"x");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(MASTER_KEY_FILE))?
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        Ok(())
    }

    #[test]
    fn pairing_transfer_round_trips_only_with_ticket_secret() -> Result<()> {
        let dek = random_key();
        let wrapped = wrap_for_transfer("ticket-secret", "work", &dek);
        assert_eq!(
            *unwrap_from_transfer("ticket-secret", "work", &wrapped)?,
            *dek
        );
        assert!(unwrap_from_transfer("other-secret", "work", &wrapped).is_err());
        assert!(unwrap_from_transfer("ticket-secret", "personal", &wrapped).is_err());
        Ok(())
    }
}
