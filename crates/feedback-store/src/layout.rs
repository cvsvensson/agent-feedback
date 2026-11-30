use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use feedback_domain::{Sha256Hex, ThreadId, CURRENT_SCHEMA_VERSION};
use serde::{Deserialize, Serialize};

use crate::error::StoreError;

/// Canonical directory name under the workspace root.
pub const STORE_DIR_NAME: &str = ".agent-feedback";

/// Canonical `.agent-feedback/.gitignore` content (`DESIGN.md §4.1`).
pub const STORE_GITIGNORE_CONTENT: &str = "/.cache/\n/.locks/\n*.tmp*\n";

/// Canonical `.agent-feedback/.gitattributes` content (`DESIGN.md §4.1`).
pub const STORE_GITATTRIBUTES_CONTENT: &str = "threads/*.json text eol=lf\nblobs/* binary\n";

/// Persisted workspace store configuration stored in `.agent-feedback/config.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoreConfig {
    pub schema_version: u32,
}

impl Default for StoreConfig {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
        }
    }
}

/// Deterministic filesystem layout under `<workspace>/.agent-feedback/`.
#[derive(Debug, Clone)]
pub struct StoreLayout {
    workspace_root: PathBuf,
    store_dir: PathBuf,
}

impl StoreLayout {
    pub fn new(workspace_root: impl Into<PathBuf>) -> Self {
        let workspace_root = workspace_root.into();
        let store_dir = workspace_root.join(STORE_DIR_NAME);
        Self {
            workspace_root,
            store_dir,
        }
    }

    pub fn workspace_root(&self) -> &Path {
        &self.workspace_root
    }

    pub fn root(&self) -> &Path {
        &self.store_dir
    }

    pub fn gitignore_path(&self) -> PathBuf {
        self.store_dir.join(".gitignore")
    }

    pub fn gitattributes_path(&self) -> PathBuf {
        self.store_dir.join(".gitattributes")
    }

    pub fn config_path(&self) -> PathBuf {
        self.store_dir.join("config.json")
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

    pub fn cache_dir(&self) -> PathBuf {
        self.store_dir.join(".cache")
    }

    pub fn locks_dir(&self) -> PathBuf {
        self.store_dir.join(".locks")
    }

    pub fn thread_locks_dir(&self) -> PathBuf {
        self.locks_dir().join("threads")
    }

    pub fn thread_lock_path(&self, id: ThreadId) -> PathBuf {
        self.thread_locks_dir().join(format!("{id}.lock"))
    }

    /// Creates `.agent-feedback/` subdirectories and default metadata files if missing.
    pub fn ensure_initialized(&self) -> Result<StoreConfig, StoreError> {
        for dir in [
            self.root(),
            &self.threads_dir(),
            &self.blobs_dir(),
            &self.cache_dir(),
            &self.thread_locks_dir(),
        ] {
            fs::create_dir_all(dir).map_err(|err| StoreError::io("create directory", dir, err))?;
        }

        write_if_missing(&self.gitignore_path(), STORE_GITIGNORE_CONTENT.as_bytes())?;
        write_if_missing(
            &self.gitattributes_path(),
            STORE_GITATTRIBUTES_CONTENT.as_bytes(),
        )?;

        let default_config = StoreConfig::default();
        let mut config_json = serde_json::to_string_pretty(&default_config)?;
        config_json.push('\n');
        write_if_missing(&self.config_path(), config_json.as_bytes())?;

        Ok(self.read_config()?.unwrap_or(default_config))
    }

    pub fn is_initialized(&self) -> bool {
        self.config_path().is_file() && self.threads_dir().is_dir()
    }

    pub fn read_config(&self) -> Result<Option<StoreConfig>, StoreError> {
        let path = self.config_path();
        match fs::read_to_string(&path) {
            Ok(raw) => {
                let config: StoreConfig = serde_json::from_str(&raw)?;
                Ok(Some(config))
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(StoreError::io("read", path, err)),
        }
    }
}

fn write_if_missing(path: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    match OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut file) => {
            file.write_all(bytes)
                .map_err(|err| StoreError::io("write", path, err))?;
            file.sync_data()
                .map_err(|err| StoreError::io("sync", path, err))?;
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(err) => Err(StoreError::io("create", path, err)),
    }
}
