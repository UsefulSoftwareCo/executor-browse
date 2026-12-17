//! Per-vault encrypted 4 KiB content blocks under `blocks/<vault_id>/<blake3(plaintext)>`.
//!
//! Block names are the BLAKE3 hash of the plaintext page so identical pages dedupe and peers can
//! request exactly the pages they miss; block contents are sealed with the vault's DEK so the
//! filesystem never holds plaintext OPFS data.

use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{Read, Write},
    ops::Range,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow, ensure};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::crypto::{Keyring, VaultKeys};

pub const BLOCK_SIZE: usize = 4096;

/// Largest sealed block file accepted on read.
const MAX_SEALED: usize = BLOCK_SIZE + VaultKeys::SEAL_OVERHEAD;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileManifest {
    pub total_size: u64,
    pub block_size: usize,
    pub blocks: Vec<String>,
    pub root_hash: String,
}

/// Why a block could not be read.
#[derive(Debug)]
pub enum BlockReadError {
    /// No file for the hash (never stored, swept or removed externally).
    Missing,
    /// The file exists but is oversized, fails to unseal or hashes to something else.
    Corrupt,
    /// The filesystem failed (EIO, permissions, ...).
    Storage(std::io::Error),
    /// The vault's keys are not loaded on this node.
    KeyUnavailable,
}

impl std::fmt::Display for BlockReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing => f.write_str("block is missing"),
            Self::Corrupt => f.write_str("block is corrupt"),
            Self::Storage(e) => write!(f, "block storage error: {e}"),
            Self::KeyUnavailable => f.write_str("vault key unavailable for block"),
        }
    }
}

impl std::error::Error for BlockReadError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Storage(e) => Some(e),
            _ => None,
        }
    }
}

/// Why a block could not be stored.
#[derive(Debug)]
pub enum BlockWriteError {
    /// The data does not hash to the block name (or the name is not a BLAKE3 hex hash).
    HashMismatch,
    /// The filesystem failed (ENOSPC, EIO, ...), or the write can never succeed: a bad vault id
    /// or a page longer than [`BLOCK_SIZE`], both `ErrorKind::InvalidInput`.
    Storage(std::io::Error),
    /// The vault's keys are not loaded on this node.
    KeyUnavailable,
}

impl BlockWriteError {
    /// Whether the failure is the disk being full, which callers surface as `storage_full`.
    pub fn is_storage_full(&self) -> bool {
        matches!(self, Self::Storage(e) if e.kind() == std::io::ErrorKind::StorageFull
            || e.raw_os_error() == Some(28))
    }
}

impl std::fmt::Display for BlockWriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HashMismatch => f.write_str("BLAKE3 hash mismatch"),
            Self::Storage(e) => write!(f, "block storage error: {e}"),
            Self::KeyUnavailable => f.write_str("vault key unavailable for block"),
        }
    }
}

impl std::error::Error for BlockWriteError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Storage(e) => Some(e),
            _ => None,
        }
    }
}

/// A block operation offered to the test fault hook before it touches the filesystem.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BlockFaultOp {
    Read {
        vault: String,
        hash: String,
    },
    Write {
        vault: String,
        hash: String,
    },
    /// A garbage-collection sweep of the vault.
    Retain {
        vault: String,
    },
}

/// Injects deterministic failures: returning `Err` fails the operation. The error is mapped to
/// the typed error when it is (or wraps) a [`BlockReadError`], [`BlockWriteError`] or
/// `std::io::Error` (`NotFound` reads as [`BlockReadError::Missing`]).
pub type BlockFaultHook = Arc<dyn Fn(BlockFaultOp) -> anyhow::Result<()> + Send + Sync>;

/// Coordinates garbage-collection sweeps with concurrent writers and readers.
///
/// Invariant F: any path that relies on a block being present and publishes that reliance (a
/// database row, a lease) checks presence with a touching call (`put_block*`, `missing_blocks`)
/// inside the critical section that publishes it. A sweep computes its keep set inside the same
/// database lock hold as [`BlockStore::begin_sweep`], and the sweeper's check-then-unlink and
/// every touch happen under the fence mutex, so no block written, reused or leased while a sweep
/// runs is deleted. Lock order is always database lock, then fence mutex.
#[derive(Default)]
struct SweepFence {
    inner: Mutex<FenceInner>,
}

#[derive(Default)]
struct FenceInner {
    /// Bumped by every `begin_sweep`.
    generation: u64,
    /// `vault -> hashes touched while that vault's sweep is live`.
    active: HashMap<String, HashSet<String>>,
    leases: HashMap<u64, Lease>,
    next_lease: u64,
}

struct Lease {
    vault_id: String,
    hashes: HashSet<String>,
    expires: Instant,
}

impl SweepFence {
    fn lock(&self) -> std::sync::MutexGuard<'_, FenceInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl FenceInner {
    fn leased(&self, vault_id: &str, hash: &str, now: Instant) -> bool {
        self.leases
            .values()
            .any(|l| l.vault_id == vault_id && l.expires > now && l.hashes.contains(hash))
    }
}

/// Exclusive right to sweep one vault; dropping it ends the sweep.
pub struct SweepTicket {
    vault_id: String,
    fence: Arc<SweepFence>,
}

impl SweepTicket {
    pub fn vault_id(&self) -> &str {
        &self.vault_id
    }
}

impl Drop for SweepTicket {
    fn drop(&mut self) {
        self.fence.lock().active.remove(&self.vault_id);
    }
}

/// Keeps blocks from being swept until it is dropped or its TTL passes (e.g. blocks a peer is
/// fetching from us).
pub struct BlockLease {
    id: u64,
    fence: Arc<SweepFence>,
}

impl BlockLease {
    /// Extends the lease to `ttl` from now and adds `hashes`.
    pub fn renew(&self, hashes: impl IntoIterator<Item = String>, ttl: Duration) {
        let mut inner = self.fence.lock();
        if let Some(l) = inner.leases.get_mut(&self.id) {
            l.hashes.extend(hashes);
            l.expires = Instant::now() + ttl;
        }
    }
}

impl Drop for BlockLease {
    fn drop(&mut self) {
        self.fence.lock().leases.remove(&self.id);
    }
}

#[derive(Clone)]
pub struct BlockStore {
    root: PathBuf,
    keyring: Keyring,
    fence: Arc<SweepFence>,
    fault: Arc<RwLock<Option<BlockFaultHook>>>,
}

pub fn validate_hash(hash: &str) -> Result<()> {
    ensure!(is_block_hash(hash), "Invalid BLAKE3 hex hash");
    Ok(())
}

fn is_block_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn block_purpose(hash: &str) -> String {
    format!("block:{hash}")
}

fn invalid_input(msg: impl Into<String>) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidInput, msg.into())
}

impl BlockStore {
    pub fn open(data_dir: &Path, keyring: Keyring) -> Result<Self> {
        let root = data_dir.join("blocks");
        std::fs::create_dir_all(&root)?;
        // No writer exists yet, so any temp file is a leftover of an interrupted `put_block`.
        for vault in std::fs::read_dir(&root)?.filter_map(Result::ok) {
            let Ok(entries) = std::fs::read_dir(vault.path()) else {
                continue;
            };
            for entry in entries.filter_map(Result::ok) {
                if entry.file_name().to_string_lossy().contains(".tmp.") {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        Ok(Self {
            root,
            keyring,
            fence: Arc::default(),
            fault: Arc::default(),
        })
    }

    /// Installs (or clears) the fault hook. Test-only in spirit; production never sets it.
    pub fn set_fault_hook(&self, hook: Option<BlockFaultHook>) {
        *self.fault.write().unwrap_or_else(|e| e.into_inner()) = hook;
    }

    fn fault(&self, op: BlockFaultOp) -> anyhow::Result<()> {
        let hook = self.fault.read().unwrap_or_else(|e| e.into_inner()).clone();
        match hook {
            Some(h) => h(op),
            None => Ok(()),
        }
    }

    fn vault_dir(&self, vault_id: &str) -> Result<PathBuf> {
        crate::sync::validate_vault_id(vault_id)?;
        Ok(self.root.join(vault_id))
    }

    fn path_for(&self, vault_id: &str, hash: &str) -> Result<PathBuf> {
        validate_hash(hash)?;
        Ok(self.vault_dir(vault_id)?.join(hash))
    }

    /// Non-touching presence check, for diagnostics only (see Invariant F on [`SweepFence`]).
    pub fn has_block(&self, vault_id: &str, hash: &str) -> bool {
        self.path_for(vault_id, hash).is_ok_and(|p| p.is_file())
    }

    /// Records that `hash` is in use if the vault is being swept right now.
    fn touch(&self, vault_id: &str, hash: &str) {
        let mut inner = self.fence.lock();
        if let Some(set) = inner.active.get_mut(vault_id) {
            set.insert(hash.to_string());
        }
    }

    /// Unique hashes of `hashes` that are not on disk. Touches every hash before its stat, so a
    /// concurrent sweep never deletes a block this call reported present.
    pub fn missing_blocks(&self, vault_id: &str, hashes: &[String]) -> Vec<String> {
        let mut seen = HashSet::new();
        hashes
            .iter()
            .filter(|h| seen.insert(h.as_str()))
            .filter(|h| {
                self.touch(vault_id, h);
                !self.has_block(vault_id, h)
            })
            .cloned()
            .collect()
    }

    /// Verifies `data` hashes to `hash`, then stores it sealed with the vault DEK.
    pub fn put_block(&self, vault_id: &str, hash: &str, data: &[u8]) -> Result<()> {
        self.put_block_typed(vault_id, hash, data)
            .map_err(|e| match e {
                BlockWriteError::HashMismatch => anyhow!(
                    "BLAKE3 hash mismatch: expected {hash}, got {}",
                    blake3::hash(data).to_hex()
                ),
                other => anyhow::Error::new(other),
            })
    }

    /// [`Self::put_block`] with a typed error. An existing file of the right sealed length is
    /// trusted; torn or corrupt pages are caught by [`Self::verify_blocks`] and rewritten with
    /// [`Self::put_block_replacing`].
    pub fn put_block_typed(
        &self,
        vault_id: &str,
        hash: &str,
        data: &[u8],
    ) -> Result<(), BlockWriteError> {
        self.write_block(vault_id, hash, data, false)
    }

    /// Stores the block even if a file already exists (repairs a corrupt page).
    pub fn put_block_replacing(
        &self,
        vault_id: &str,
        hash: &str,
        data: &[u8],
    ) -> Result<(), BlockWriteError> {
        self.write_block(vault_id, hash, data, true)
    }

    fn write_block(
        &self,
        vault_id: &str,
        hash: &str,
        data: &[u8],
        replace: bool,
    ) -> Result<(), BlockWriteError> {
        // A page is at most one block. `read_block_typed` refuses anything longer, so an
        // oversized page would be stored only to read back as corrupt for ever.
        if data.len() > BLOCK_SIZE {
            return Err(BlockWriteError::Storage(invalid_input(format!(
                "Block is {} bytes, more than the {BLOCK_SIZE} byte page size",
                data.len()
            ))));
        }
        if !is_block_hash(hash) || blake3::hash(data).to_hex().as_str() != hash {
            return Err(BlockWriteError::HashMismatch);
        }
        let dest = self
            .path_for(vault_id, hash)
            .map_err(|e| BlockWriteError::Storage(invalid_input(e.to_string())))?;
        // Touch before the existence check: a sweep then either skips this hash or has
        // already unlinked it, in which case the file is absent below and rewritten.
        self.touch(vault_id, hash);
        self.fault(BlockFaultOp::Write {
            vault: vault_id.to_string(),
            hash: hash.to_string(),
        })
        .map_err(write_fault)?;
        if !replace
            && std::fs::metadata(&dest).is_ok_and(|m| {
                m.is_file() && m.len() == (data.len() + VaultKeys::SEAL_OVERHEAD) as u64
            })
        {
            return Ok(());
        }
        let keys = self
            .keyring
            .get(vault_id)
            .map_err(|_| BlockWriteError::KeyUnavailable)?;
        let sealed = keys.seal(&block_purpose(hash), data);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(BlockWriteError::Storage)?;
        }
        let tmp = dest.with_extension(format!("tmp.{}", Uuid::new_v4()));
        let written = File::create(&tmp).and_then(|mut f| {
            f.write_all(&sealed)?;
            f.flush()
        });
        if let Err(err) = written {
            let _ = std::fs::remove_file(&tmp);
            return Err(BlockWriteError::Storage(err));
        }
        if let Err(err) = std::fs::rename(&tmp, &dest) {
            let _ = std::fs::remove_file(&tmp);
            if replace || !dest.is_file() {
                return Err(BlockWriteError::Storage(err));
            }
        }
        Ok(())
    }

    /// Returns the verified plaintext page.
    pub fn get_block(&self, vault_id: &str, hash: &str) -> Result<Vec<u8>> {
        self.read_block_typed(vault_id, hash).map_err(|e| match e {
            BlockReadError::Missing => anyhow!("Missing block {hash}"),
            BlockReadError::Corrupt => anyhow!("Corrupt block on disk for {hash}"),
            other => anyhow::Error::new(other).context(format!("Cannot read block {hash}")),
        })
    }

    /// Returns the verified plaintext page, classifying every failure.
    pub fn read_block_typed(&self, vault_id: &str, hash: &str) -> Result<Vec<u8>, BlockReadError> {
        let path = self
            .path_for(vault_id, hash)
            .map_err(|e| BlockReadError::Storage(invalid_input(e.to_string())))?;
        self.fault(BlockFaultOp::Read {
            vault: vault_id.to_string(),
            hash: hash.to_string(),
        })
        .map_err(read_fault)?;
        let mut sealed = Vec::with_capacity(MAX_SEALED + 1);
        File::open(path)
            .and_then(|f| f.take((MAX_SEALED + 1) as u64).read_to_end(&mut sealed))
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => BlockReadError::Missing,
                _ => BlockReadError::Storage(e),
            })?;
        if sealed.len() > MAX_SEALED {
            return Err(BlockReadError::Corrupt);
        }
        let keys = self
            .keyring
            .get(vault_id)
            .map_err(|_| BlockReadError::KeyUnavailable)?;
        let data = keys
            .open(&block_purpose(hash), &sealed)
            .map_err(|_| BlockReadError::Corrupt)?;
        if blake3::hash(&data).to_hex().as_str() != hash {
            return Err(BlockReadError::Corrupt);
        }
        Ok(data)
    }

    /// Unique hashes of `hashes` that are missing or do not verify (read, unseal and hash).
    pub fn verify_blocks(&self, vault_id: &str, hashes: &[String]) -> Vec<String> {
        let mut seen = HashSet::new();
        hashes
            .iter()
            .filter(|h| seen.insert(h.as_str()))
            .filter(|h| self.read_block_typed(vault_id, h).is_err())
            .cloned()
            .collect()
    }

    /// Flushes the given block files and the vault directory to stable storage. Called once per
    /// completed transfer instead of once per block.
    pub(crate) fn sync_blocks(&self, vault_id: &str, hashes: &[String]) -> std::io::Result<()> {
        let mut seen = HashSet::new();
        for h in hashes.iter().filter(|h| seen.insert(h.as_str())) {
            let path = self
                .path_for(vault_id, h)
                .map_err(|e| invalid_input(e.to_string()))?;
            // Windows FlushFileBuffers requires a handle with GENERIC_WRITE.
            File::options()
                .read(true)
                .write(cfg!(windows))
                .open(path)?
                .sync_all()?;
        }
        #[cfg(unix)]
        if !seen.is_empty() {
            let dir = self
                .vault_dir(vault_id)
                .map_err(|e| invalid_input(e.to_string()))?;
            File::open(dir)?.sync_all()?;
        }
        Ok(())
    }

    /// Starts a sweep of `vault_id`. Returns `None` if one is already running for that vault.
    /// Call it, and compute the keep set, inside one database lock hold.
    pub fn begin_sweep(&self, vault_id: &str) -> Option<SweepTicket> {
        let mut inner = self.fence.lock();
        if inner.active.contains_key(vault_id) {
            return None;
        }
        inner.generation += 1;
        inner.active.insert(vault_id.to_string(), HashSet::new());
        Some(SweepTicket {
            vault_id: vault_id.to_string(),
            fence: self.fence.clone(),
        })
    }

    /// Bumped by every [`Self::begin_sweep`]; lets a writer detect a sweep that started after
    /// its unlocked presence check.
    pub fn sweep_generation(&self) -> u64 {
        self.fence.lock().generation
    }

    /// Deletes every block of the ticket's vault that is not in `keep`, was not touched since
    /// the sweep began and is not leased. Returns the number of removed blocks.
    pub fn sweep(&self, ticket: SweepTicket, keep: &HashSet<String>) -> Result<usize> {
        let vault_id = ticket.vault_id.clone();
        let dir = self.vault_dir(&vault_id)?;
        self.fault(BlockFaultOp::Retain {
            vault: vault_id.clone(),
        })?;
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Ok(0);
        };
        let mut removed = 0;
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name().to_string_lossy().to_string();
            // In-flight `<hash>.tmp.<uuid>` files and foreign names are never swept.
            if !is_block_hash(&name) || keep.contains(&name) {
                continue;
            }
            let inner = self.fence.lock();
            let touched = inner
                .active
                .get(&vault_id)
                .is_some_and(|set| set.contains(&name));
            if touched || inner.leased(&vault_id, &name, Instant::now()) {
                continue;
            }
            match std::fs::remove_file(entry.path()) {
                Ok(()) => removed += 1,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
            drop(inner);
        }
        drop(ticket);
        Ok(removed)
    }

    /// Protects `hashes` of `vault_id` from sweeps for `ttl` or until the lease is dropped.
    pub fn lease(
        &self,
        vault_id: &str,
        hashes: impl IntoIterator<Item = String>,
        ttl: Duration,
    ) -> BlockLease {
        let now = Instant::now();
        let mut inner = self.fence.lock();
        inner.leases.retain(|_, l| l.expires > now);
        inner.next_lease += 1;
        let id = inner.next_lease;
        inner.leases.insert(
            id,
            Lease {
                vault_id: vault_id.to_string(),
                hashes: hashes.into_iter().collect(),
                expires: now + ttl,
            },
        );
        BlockLease {
            id,
            fence: self.fence.clone(),
        }
    }

    /// Splits `bytes` into 4 KiB pages, stores each sealed page and returns the manifest.
    #[cfg(test)]
    pub fn ingest_bytes(&self, vault_id: &str, bytes: &[u8]) -> Result<FileManifest> {
        let mut blocks = Vec::with_capacity(bytes.len().div_ceil(BLOCK_SIZE));
        for page in bytes.chunks(BLOCK_SIZE) {
            let hash = blake3::hash(page).to_hex().to_string();
            self.put_block(vault_id, &hash, page)?;
            blocks.push(hash);
        }
        let total_size = bytes.len() as u64;
        Ok(FileManifest {
            root_hash: compute_root_hash(&blocks, total_size),
            total_size,
            block_size: BLOCK_SIZE,
            blocks,
        })
    }

    /// Reassembles and verifies a file from its manifest.
    pub fn read_file(&self, vault_id: &str, manifest: &FileManifest) -> Result<Vec<u8>> {
        self.read_file_range(vault_id, manifest, 0..manifest.total_size)
    }

    pub(crate) fn read_file_range(
        &self,
        vault_id: &str,
        manifest: &FileManifest,
        range: Range<u64>,
    ) -> Result<Vec<u8>> {
        let page_size = BLOCK_SIZE as u64;
        ensure!(
            range.start <= range.end && range.end <= manifest.total_size,
            "Range outside file"
        );
        ensure!(
            manifest.block_size == BLOCK_SIZE
                && manifest.total_size.div_ceil(page_size) == manifest.blocks.len() as u64,
            "Invalid manifest block layout"
        );
        ensure!(
            compute_root_hash(&manifest.blocks, manifest.total_size) == manifest.root_hash,
            "Manifest root_hash mismatch"
        );
        let mut out = Vec::with_capacity(usize::try_from(range.end - range.start)?);
        let mut offset = range.start;
        while offset < range.end {
            let index = (offset / page_size) as usize;
            let hash = &manifest.blocks[index];
            let page = self.get_block(vault_id, hash)?;
            let expected = (manifest.total_size - index as u64 * page_size).min(page_size);
            ensure!(
                page.len() as u64 == expected,
                "Invalid size for block {hash}"
            );
            let start = (offset % page_size) as usize;
            let len = (range.end - offset).min((page.len() - start) as u64);
            out.extend_from_slice(&page[start..start + len as usize]);
            offset += len;
        }
        Ok(out)
    }

    /// Removes every block of the vault from disk.
    pub fn delete_vault(&self, vault_id: &str) -> Result<()> {
        let dir = self.vault_dir(vault_id)?;
        match std::fs::remove_dir_all(&dir) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
}

fn read_fault(err: anyhow::Error) -> BlockReadError {
    let err = match err.downcast::<BlockReadError>() {
        Ok(typed) => return typed,
        Err(e) => e,
    };
    match err.downcast::<std::io::Error>() {
        Ok(io) if io.kind() == std::io::ErrorKind::NotFound => BlockReadError::Missing,
        Ok(io) => BlockReadError::Storage(io),
        Err(other) => BlockReadError::Storage(std::io::Error::other(other.to_string())),
    }
}

fn write_fault(err: anyhow::Error) -> BlockWriteError {
    let err = match err.downcast::<BlockWriteError>() {
        Ok(typed) => return typed,
        Err(e) => e,
    };
    match err.downcast::<std::io::Error>() {
        Ok(io) => BlockWriteError::Storage(io),
        Err(other) => BlockWriteError::Storage(std::io::Error::other(other.to_string())),
    }
}

pub fn compute_root_hash(blocks: &[String], total_size: u64) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"squishy-manifest-v1\0");
    hasher.update(&total_size.to_le_bytes());
    for h in blocks {
        hasher.update(h.as_bytes());
        hasher.update(b"\n");
    }
    hasher.finalize().to_hex().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::random_key;

    fn store(dir: &Path, vaults: &[&str]) -> Result<BlockStore> {
        let keyring = Keyring::default();
        for v in vaults {
            keyring.insert(VaultKeys::new(v, random_key(), random_key()));
        }
        BlockStore::open(dir, keyring)
    }

    #[test]
    fn four_kib_block_dedup_transfers_only_changed_pages() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store_a = store(&dir.path().join("a"), &["personal"])?;
        let store_b = store(&dir.path().join("b"), &["personal"])?;

        let mut content = vec![0x42u8; 256 * 1024]; // 64 x 4 KiB pages
        for (i, chunk) in content.chunks_mut(BLOCK_SIZE).enumerate() {
            chunk[0] = (i & 0xff) as u8;
            chunk[1] = ((i >> 8) & 0xff) as u8;
        }
        let m1 = store_a.ingest_bytes("personal", &content)?;
        assert_eq!(m1.blocks.len(), 64);
        for h in store_b.missing_blocks("personal", &m1.blocks) {
            store_b.put_block("personal", &h, &store_a.get_block("personal", &h)?)?;
        }
        assert_eq!(store_b.read_file("personal", &m1)?, content);

        content[7 * BLOCK_SIZE + 10] ^= 0xff;
        content[42 * BLOCK_SIZE + 99] ^= 0xaa;
        let m2 = store_a.ingest_bytes("personal", &content)?;
        let missing = store_b.missing_blocks("personal", &m2.blocks);
        assert_eq!(missing.len(), 2, "Only 2 x 4 KiB blocks should be missing");
        for h in missing {
            store_b.put_block("personal", &h, &store_a.get_block("personal", &h)?)?;
        }
        assert_eq!(store_b.read_file("personal", &m2)?, content);
        Ok(())
    }

    #[test]
    fn opfs_reads_reject_invalid_page_layout_even_with_valid_hashes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = store(dir.path(), &["personal"])?;
        let mut manifest = store.ingest_bytes("personal", &vec![0; BLOCK_SIZE + 1])?;
        manifest.blocks.reverse();
        manifest.root_hash = compute_root_hash(&manifest.blocks, manifest.total_size);
        assert!(store.read_file("personal", &manifest).is_err());

        let oversized = vec![0; BLOCK_SIZE + 1];
        let hash = blake3::hash(&oversized).to_hex().to_string();
        let keys = store.keyring.get("personal")?;
        std::fs::write(
            store.path_for("personal", &hash)?,
            keys.seal(&block_purpose(&hash), &oversized),
        )?;
        assert!(store.get_block("personal", &hash).is_err());
        Ok(())
    }

    #[test]
    fn blocks_are_sealed_per_vault_on_disk() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = store(dir.path(), &["personal", "work"])?;
        let page = b"top-secret-opfs-page".repeat(100);
        let m = store.ingest_bytes("work", &page)?;
        let hash = &m.blocks[0];
        let on_disk = std::fs::read(dir.path().join("blocks/work").join(hash))?;
        assert!(!on_disk.windows(10).any(|w| w == b"top-secret"));
        assert!(
            !store.has_block("personal", hash),
            "blocks never cross vaults"
        );
        assert!(store.put_block("work", hash, b"tampered").is_err());
        store.delete_vault("work")?;
        assert!(!dir.path().join("blocks/work").exists());
        Ok(())
    }

    fn page(tag: u32) -> (String, Vec<u8>) {
        let mut data = vec![0u8; BLOCK_SIZE];
        data[..4].copy_from_slice(&tag.to_le_bytes());
        (blake3::hash(&data).to_hex().to_string(), data)
    }

    fn io_fault(code: i32) -> BlockFaultHook {
        Arc::new(move |_| Err(std::io::Error::from_raw_os_error(code).into()))
    }

    #[test]
    fn typed_reads_classify_missing_corrupt_storage_and_key_errors() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = store(dir.path(), &["personal"])?;
        let (hash, data) = page(1);
        assert!(matches!(
            store.read_block_typed("personal", &hash),
            Err(BlockReadError::Missing)
        ));
        store.put_block("personal", &hash, &data)?;
        assert_eq!(store.read_block_typed("personal", &hash).unwrap(), data);

        // A same-length file that does not unseal is corrupt.
        let path = store.path_for("personal", &hash)?;
        let len = std::fs::metadata(&path)?.len() as usize;
        std::fs::write(&path, vec![7u8; len])?;
        assert!(matches!(
            store.read_block_typed("personal", &hash),
            Err(BlockReadError::Corrupt)
        ));
        assert!(store.get_block("personal", &hash).is_err());

        // Unknown vault keys.
        let other = store.keyring.clone();
        std::fs::create_dir_all(dir.path().join("blocks/work"))?;
        std::fs::write(dir.path().join("blocks/work").join(&hash), b"x")?;
        assert!(other.get("work").is_err());
        assert!(matches!(
            store.read_block_typed("work", &hash),
            Err(BlockReadError::KeyUnavailable)
        ));

        // Injected faults: EIO is storage, ENOENT reads as missing, a typed fault passes through.
        store.set_fault_hook(Some(io_fault(5)));
        assert!(matches!(
            store.read_block_typed("personal", &hash),
            Err(BlockReadError::Storage(e)) if e.raw_os_error() == Some(5)
        ));
        store.set_fault_hook(Some(io_fault(2)));
        assert!(matches!(
            store.read_block_typed("personal", &hash),
            Err(BlockReadError::Missing)
        ));
        store.set_fault_hook(Some(Arc::new(|op| match op {
            BlockFaultOp::Read { .. } => Err(BlockReadError::Corrupt.into()),
            _ => Ok(()),
        })));
        assert!(matches!(
            store.read_block_typed("personal", &hash),
            Err(BlockReadError::Corrupt)
        ));
        store.set_fault_hook(None);
        Ok(())
    }

    /// A page longer than a block used to be sealed and stored, then read back as corrupt for
    /// ever, because `read_block_typed` caps what it reads.
    #[test]
    fn a_page_larger_than_a_block_is_rejected_before_it_is_stored() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = store(dir.path(), &["personal"])?;
        let oversized = vec![7u8; BLOCK_SIZE + 1];
        let hash = blake3::hash(&oversized).to_hex().to_string();
        for replacing in [false, true] {
            let err = if replacing {
                store.put_block_replacing("personal", &hash, &oversized)
            } else {
                store.put_block_typed("personal", &hash, &oversized)
            }
            .unwrap_err();
            assert!(
                matches!(&err, BlockWriteError::Storage(e)
                    if e.kind() == std::io::ErrorKind::InvalidInput),
                "{err}"
            );
            assert!(!err.is_storage_full());
        }
        let message = store
            .put_block("personal", &hash, &oversized)
            .unwrap_err()
            .to_string();
        assert!(message.contains("4097 bytes"), "{message}");
        assert!(!store.has_block("personal", &hash));
        assert!(
            !dir.path().join("blocks/personal").exists(),
            "nothing written"
        );

        // Exactly one block still fits, and so does an empty page.
        let (hash, data) = page(9);
        store.put_block_typed("personal", &hash, &data).unwrap();
        assert_eq!(store.get_block("personal", &hash)?, data);
        let empty = blake3::hash(b"").to_hex().to_string();
        store.put_block_typed("personal", &empty, b"").unwrap();
        Ok(())
    }

    #[test]
    fn typed_writes_classify_errors_and_replace_torn_pages() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = store(dir.path(), &["personal"])?;
        let (hash, data) = page(2);
        assert!(matches!(
            store.put_block_typed("personal", &hash, b"other"),
            Err(BlockWriteError::HashMismatch)
        ));
        assert!(matches!(
            store.put_block_typed("personal", "not-a-hash", &data),
            Err(BlockWriteError::HashMismatch)
        ));
        assert!(matches!(
            store.put_block_typed("work", &hash, &data),
            Err(BlockWriteError::KeyUnavailable)
        ));
        store.set_fault_hook(Some(io_fault(28)));
        let full = store.put_block_typed("personal", &hash, &data).unwrap_err();
        assert!(full.is_storage_full(), "{full}");
        assert!(!store.has_block("personal", &hash));
        store.set_fault_hook(None);

        // A torn (short) file is not trusted by the early return.
        store.put_block_typed("personal", &hash, &data).unwrap();
        let path = store.path_for("personal", &hash)?;
        std::fs::write(&path, b"torn")?;
        store.put_block_typed("personal", &hash, &data).unwrap();
        assert_eq!(store.get_block("personal", &hash)?, data);

        // A same-length corrupt file needs the replacing write.
        let len = std::fs::metadata(&path)?.len() as usize;
        std::fs::write(&path, vec![0u8; len])?;
        store.put_block_typed("personal", &hash, &data).unwrap();
        assert_eq!(
            store.verify_blocks("personal", std::slice::from_ref(&hash)),
            vec![hash.clone()]
        );
        store.put_block_replacing("personal", &hash, &data).unwrap();
        assert!(
            store
                .verify_blocks("personal", std::slice::from_ref(&hash))
                .is_empty()
        );
        store.sync_blocks("personal", &[hash])?;
        Ok(())
    }

    #[test]
    fn sweeps_skip_kept_touched_leased_and_temporary_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = store(dir.path(), &["personal"])?;
        let pages: Vec<_> = (10..16).map(page).collect();
        for (h, d) in &pages {
            store.put_block("personal", h, d)?;
        }
        let tmp = dir.path().join("blocks/personal/inflight.tmp.1234");
        std::fs::write(&tmp, b"partial")?;

        let g0 = store.sweep_generation();
        let ticket = store.begin_sweep("personal").expect("first sweep");
        assert_eq!(store.sweep_generation(), g0 + 1);
        assert!(
            store.begin_sweep("personal").is_none(),
            "one sweep per vault"
        );
        assert!(
            store.begin_sweep("work").is_some(),
            "other vaults sweep independently"
        );

        let keep = HashSet::from([pages[0].0.clone()]);
        // Reused (touching put), reported present (touching check), leased.
        store.put_block("personal", &pages[1].0, &pages[1].1)?;
        assert!(
            store
                .missing_blocks("personal", &[pages[2].0.clone()])
                .is_empty()
        );
        let lease = store.lease("personal", [pages[3].0.clone()], Duration::from_secs(60));
        let expired = store.lease("personal", [pages[4].0.clone()], Duration::ZERO);
        // `has_block` is diagnostics only and protects nothing.
        assert!(store.has_block("personal", &pages[5].0));

        assert_eq!(store.sweep(ticket, &keep)?, 2);
        for (i, (h, _)) in pages.iter().enumerate() {
            assert_eq!(store.has_block("personal", h), i < 4, "page {i}");
        }
        assert!(tmp.exists(), "in-flight temp files are never swept");
        drop(expired);

        // The ticket is released, and an unprotected block is swept next time.
        drop(lease);
        let ticket = store.begin_sweep("personal").expect("released");
        assert_eq!(store.sweep(ticket, &HashSet::new())?, 4);

        // A failing sweep reports the fault and releases the vault.
        store.set_fault_hook(Some(Arc::new(|op| match op {
            BlockFaultOp::Retain { .. } => Err(anyhow!("injected")),
            _ => Ok(()),
        })));
        let ticket = store.begin_sweep("personal").unwrap();
        assert!(store.sweep(ticket, &HashSet::new()).is_err());
        assert!(store.begin_sweep("personal").is_some());
        store.set_fault_hook(None);

        // Leftover temp files are cleaned when the store opens.
        drop(store);
        let _reopened = BlockStore::open(dir.path(), Keyring::default())?;
        assert!(!tmp.exists());
        Ok(())
    }

    #[test]
    fn concurrent_puts_and_presence_checks_survive_a_racing_sweep() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = store(dir.path(), &["personal"])?;
        for round in 0..40u32 {
            // Unreferenced garbage so the sweep has work while the writer races it.
            let garbage: Vec<_> = (0..64).map(|i| page(1_000_000 + round * 100 + i)).collect();
            for (h, d) in &garbage {
                store.put_block("personal", h, d)?;
            }
            let reused = &garbage[round as usize % garbage.len()];
            let ticket = store.begin_sweep("personal").unwrap();
            let writer = {
                let store = store.clone();
                let reused = reused.clone();
                std::thread::spawn(move || -> Result<Vec<String>> {
                    let mut relied = Vec::new();
                    for i in 0..16 {
                        let (h, d) = page(round * 1000 + i);
                        store.put_block("personal", &h, &d)?;
                        relied.push(h);
                        std::thread::yield_now();
                    }
                    // Reuse of a block that already existed: touching put and touching check.
                    store.put_block("personal", &reused.0, &reused.1)?;
                    if store
                        .missing_blocks("personal", std::slice::from_ref(&reused.0))
                        .is_empty()
                    {
                        relied.push(reused.0.clone());
                    }
                    Ok(relied)
                })
            };
            let sweeper = {
                let store = store.clone();
                std::thread::spawn(move || store.sweep(ticket, &HashSet::new()))
            };
            let relied = writer.join().unwrap()?;
            sweeper.join().unwrap()?;
            for h in relied {
                assert!(
                    store.has_block("personal", &h),
                    "round {round}: a block written or reused during the sweep was deleted"
                );
            }
        }
        Ok(())
    }
}
