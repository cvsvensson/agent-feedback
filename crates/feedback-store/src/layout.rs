use std::fs;
use std::path::{Path, PathBuf};

use feedback_domain::{Sha256Hex, ThreadId};

use crate::error::StoreError;

/// Overrides the per-user data directory that holds every workspace's store.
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

/// Filesystem layout of one workspace's store, `<data dir>/workspaces/<key>/`, where `key` is
/// the SHA-256 of the canonical workspace path.
#[derive(Debug, Clone)]
pub struct StoreLayout {
    store_dir: PathBuf,
}

impl StoreLayout {
    pub fn new(store_dir: impl Into<PathBuf>) -> Self {
        Self {
            store_dir: store_dir.into(),
        }
    }

    pub fn for_workspace(data_dir: &Path, canonical_workspace_root: &Path) -> Self {
        let key = Sha256Hex::hash_bytes(canonical_workspace_root.to_string_lossy().as_bytes());
        Self::new(data_dir.join("workspaces").join(key.as_str()))
    }

    pub fn root(&self) -> &Path {
        &self.store_dir
    }

    pub fn threads_dir(&self) -> PathBuf {
        self.store_dir.join("threads")
    }

    pub fn thread_path(&self, id: ThreadId) -> PathBuf {
        self.threads_dir().join(format!("{id}.json"))
    }

    pub fn blobs_dir(&self) -> PathBuf {
        self.store_dir.join("blobs")
    }

    pub fn blob_path(&self, sha256: &Sha256Hex) -> PathBuf {
        self.blobs_dir().join(format!("{sha256}.png"))
    }

    pub fn text_blob_path(&self, sha256: &Sha256Hex) -> PathBuf {
        self.blobs_dir().join(format!("{sha256}.txt"))
    }

    /// Marks deleted imported threads, so a later import does not bring them back.
    pub fn deleted_dir(&self) -> PathBuf {
        self.store_dir.join("deleted")
    }

    pub fn deleted_path(&self, id: ThreadId) -> PathBuf {
        self.deleted_dir().join(id.to_string())
    }

    pub fn locks_dir(&self) -> PathBuf {
        self.store_dir.join("locks")
    }

    pub fn thread_lock_path(&self, id: ThreadId) -> PathBuf {
        self.locks_dir().join(format!("{id}.lock"))
    }

    /// Creates the store directories if missing.
    pub fn ensure_initialized(&self) -> Result<(), StoreError> {
        for dir in [
            self.threads_dir(),
            self.blobs_dir(),
            self.deleted_dir(),
            self.locks_dir(),
        ] {
            fs::create_dir_all(&dir).map_err(|err| StoreError::io("create directory", dir, err))?;
        }
        Ok(())
    }
}
