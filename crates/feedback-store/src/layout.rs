use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use feedback_domain::{Sha256Hex, ThreadId, CURRENT_SCHEMA_VERSION};
use serde::{Deserialize, Serialize};

use crate::error::StoreError;
use crate::store::write_file_atomic;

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

    /// Store directories, each listed after its parent.
    fn dirs(&self) -> [PathBuf; 6] {
        [
            self.store_dir.clone(),
            self.threads_dir(),
            self.blobs_dir(),
            self.cache_dir(),
            self.locks_dir(),
            self.thread_locks_dir(),
        ]
    }

    /// Fails if an existing store directory is a symlink or junction, is not a directory, or
    /// resolves outside the workspace root; a repository could commit such links to make the
    /// store read, write or delete files elsewhere.
    pub fn check_dirs(&self) -> Result<(), StoreError> {
        let canonical_root = fs::canonicalize(&self.workspace_root)
            .map_err(|err| StoreError::io("resolve workspace root", &self.workspace_root, err))?;
        for dir in self.dirs() {
            let meta = match fs::symlink_metadata(&dir) {
                Ok(meta) => meta,
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => return Err(StoreError::io("inspect", dir, err)),
            };
            let inside = fs::canonicalize(&dir).is_ok_and(|c| c.starts_with(&canonical_root));
            if meta.file_type().is_symlink() || !meta.is_dir() || !inside {
                return Err(StoreError::io(
                    "check store directory",
                    dir,
                    io::Error::other("not a real directory inside the workspace"),
                ));
            }
        }
        Ok(())
    }

    /// Creates `.agent-feedback/` subdirectories and default metadata files if missing, and
    /// replaces a missing, empty or unparsable `config.json` with the default.
    pub fn ensure_initialized(&self) -> Result<StoreConfig, StoreError> {
        self.check_dirs()?;
        for dir in self.dirs() {
            match fs::create_dir(&dir) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(StoreError::io("create directory", dir, err)),
            }
        }
        self.check_dirs()?;

        write_if_missing(&self.gitignore_path(), STORE_GITIGNORE_CONTENT.as_bytes())?;
        write_if_missing(
            &self.gitattributes_path(),
            STORE_GITATTRIBUTES_CONTENT.as_bytes(),
        )?;

        if let Some(config) = self.read_config()? {
            return Ok(config);
        }
        let config = StoreConfig::default();
        let mut config_json = serde_json::to_string_pretty(&config)?;
        config_json.push('\n');
        write_file_atomic(&self.config_path(), config_json.as_bytes())?;
        Ok(config)
    }

    pub fn is_initialized(&self) -> bool {
        self.config_path().is_file() && self.threads_dir().is_dir()
    }

    /// Reads `config.json`; `None` if it is missing, empty or unparsable.
    pub fn read_config(&self) -> Result<Option<StoreConfig>, StoreError> {
        let path = self.config_path();
        match fs::read_to_string(&path) {
            Ok(raw) => Ok(serde_json::from_str(&raw).ok()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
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
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(err) => Err(StoreError::io("create", path, err)),
    }
}
