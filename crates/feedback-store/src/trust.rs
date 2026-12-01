use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use feedback_domain::{Sha256Hex, TrustRecord};

use crate::error::StoreError;
use crate::store::write_file_atomic;

/// Overrides the per-user data directory that holds trust records.
pub const DATA_DIR_ENV: &str = "AGENT_FEEDBACK_DATA_DIR";

/// `AGENT_FEEDBACK_DATA_DIR`, else the platform's per-user local data directory joined with
/// `agent-feedback`.
pub fn default_data_dir() -> Option<PathBuf> {
    let env_dir = |name: &str| {
        std::env::var_os(name)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    if let Some(dir) = env_dir(DATA_DIR_ENV) {
        return Some(dir);
    }
    let base = if cfg!(windows) {
        env_dir("LOCALAPPDATA").or_else(|| env_dir("APPDATA"))?
    } else if cfg!(target_os = "macos") {
        env_dir("HOME")?.join("Library/Application Support")
    } else {
        env_dir("XDG_DATA_HOME").or_else(|| env_dir("HOME").map(|h| h.join(".local/share")))?
    };
    Some(base.join("agent-feedback"))
}

/// The trust record of one workspace, kept in the per-user data directory so that workspace
/// content cannot forge it.
#[derive(Debug, Clone)]
pub struct TrustStore {
    path: Option<PathBuf>,
    lock_timeout: Duration,
}

impl TrustStore {
    /// The record lives at `<data_dir>/workspaces/<sha256 of the workspace path>.json`. Without a
    /// data directory, or with one inside the workspace, the store is unavailable: it reads as
    /// empty and refuses writes.
    pub fn new(
        data_dir: Option<&Path>,
        canonical_workspace_root: &Path,
        lock_timeout: Duration,
    ) -> Self {
        let path = data_dir.and_then(|dir| {
            let records_dir = dir.join("workspaces");
            if let Err(err) = fs::create_dir_all(&records_dir) {
                tracing::warn!(
                    "trust record directory `{}` is unusable: {err}",
                    records_dir.display()
                );
                return None;
            }
            let canonical = fs::canonicalize(&records_dir).ok()?;
            if canonical.starts_with(canonical_workspace_root) {
                tracing::warn!(
                    "ignoring trust record directory `{}` inside the workspace",
                    canonical.display()
                );
                return None;
            }
            let key = Sha256Hex::hash_bytes(canonical_workspace_root.to_string_lossy().as_bytes());
            Some(canonical.join(format!("{key}.json")))
        });
        Self { path, lock_timeout }
    }

    pub fn is_available(&self) -> bool {
        self.path.is_some()
    }

    /// Reads the record; a missing or unreadable record reads as empty.
    pub fn load(&self) -> TrustRecord {
        let Some(path) = &self.path else {
            return TrustRecord::default();
        };
        read_record(path).unwrap_or_else(|err| {
            tracing::warn!("trust record `{}` is unreadable: {err}", path.display());
            TrustRecord::default()
        })
    }

    /// Applies `change` to the record under an exclusive lock and saves it.
    pub fn update<R>(&self, change: impl FnOnce(&mut TrustRecord) -> R) -> Result<R, StoreError> {
        let Some(path) = &self.path else {
            return Err(StoreError::io(
                "write trust record",
                PathBuf::new(),
                io::Error::other("no per-user data directory outside the workspace"),
            ));
        };
        let lock_path = path.with_extension("lock");
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&lock_path)
            .map_err(|err| StoreError::io("open lockfile", &lock_path, err))?;
        let mut lock = fd_lock::RwLock::new(file);
        let deadline = Instant::now() + self.lock_timeout;
        let _guard = loop {
            match lock.try_write() {
                Ok(guard) => break guard,
                Err(err)
                    if err.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(rand::random_range(4..=16)));
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    return Err(StoreError::LockTimeout {
                        path: lock_path,
                        timeout: self.lock_timeout,
                    });
                }
                Err(err) => return Err(StoreError::io("lock", &lock_path, err)),
            }
        };

        let mut record = match read_record(path) {
            Ok(record) => record,
            Err(err @ StoreError::Serialization(_)) => {
                tracing::warn!("{err}; starting a new trust record");
                TrustRecord::default()
            }
            Err(err) => return Err(err),
        };
        let result = change(&mut record);
        let mut json = serde_json::to_string_pretty(&record)?;
        json.push('\n');
        write_file_atomic(path, json.as_bytes())?;
        Ok(result)
    }
}

fn read_record(path: &Path) -> Result<TrustRecord, StoreError> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(TrustRecord::default()),
        Err(err) => return Err(StoreError::io("read trust record", path, err)),
    };
    Ok(serde_json::from_str(&raw)?)
}
