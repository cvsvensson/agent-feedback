use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use feedback_domain::{
    resolve_short_id, DomainError, FeedbackItem, Sha256Hex, ThreadId, CURRENT_SCHEMA_VERSION,
};

use crate::error::StoreError;
use crate::layout::StoreLayout;

/// Default bounded timeout waiting for an advisory thread lock.
pub const DEFAULT_LOCK_TIMEOUT: Duration = Duration::from_secs(5);

const RENAME_MAX_ATTEMPTS: usize = 5;
const RENAME_BASE_DELAYS_MS: [u64; RENAME_MAX_ATTEMPTS] = [5, 10, 20, 40, 80];

/// A persisted feedback thread paired with its canonical content-hash `etag`.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredThread {
    pub item: FeedbackItem,
    pub etag: Sha256Hex,
}

/// Layer 1 abstraction over per-thread feedback persistence (`DESIGN.md §4.1`).
pub trait FeedbackStore: Send + Sync {
    fn layout(&self) -> &StoreLayout;

    /// Resolves a full UUID or unambiguous `>= 6`-character hex prefix against active threads.
    fn resolve_id(&self, id_or_prefix: &str) -> Result<ThreadId, StoreError>;

    /// Reads a thread by exact ID.
    fn get(&self, id: ThreadId) -> Result<StoredThread, StoreError>;

    /// Lists all persisted threads on disk, skipping corrupt thread files.
    fn list(&self) -> Result<Vec<StoredThread>, StoreError>;

    /// Thread files that [`Self::list`] skips, with the reason each is corrupt.
    fn corrupt_thread_files(&self) -> Result<Vec<(PathBuf, String)>, StoreError>;

    /// Validates and persists a brand-new thread file under its exclusive advisory lock.
    fn create(&self, item: FeedbackItem) -> Result<StoredThread, StoreError>;

    /// Mutates a single thread under exclusive lock with optional `expected_etag` CAS check.
    fn mutate_thread(
        &self,
        id: ThreadId,
        expected_etag: Option<&Sha256Hex>,
        mutate: &mut dyn FnMut(&mut FeedbackItem) -> Result<(), StoreError>,
    ) -> Result<StoredThread, StoreError>;

    /// Physically deletes `<uuid>.json` from disk under exclusive lock with optional
    /// `expected_etag` check. Deleting an imported thread marks its id as deleted.
    fn delete(&self, id: ThreadId, expected_etag: Option<&Sha256Hex>) -> Result<(), StoreError>;

    /// Whether an imported thread with this id was deleted.
    fn is_deleted(&self, id: ThreadId) -> bool;

    /// Resolves `id_or_prefix` and loads the thread.
    fn get_by_ref(&self, id_or_prefix: &str) -> Result<StoredThread, StoreError> {
        let id = self.resolve_id(id_or_prefix)?;
        self.get(id)
    }
}

pub(crate) type ThreadScan = (Vec<StoredThread>, Vec<(PathBuf, String)>);

/// Lock-coordinated per-thread disk persistence in one store directory (see [`StoreLayout`]).
#[derive(Debug, Clone)]
pub struct DiskFeedbackStore {
    layout: StoreLayout,
    lock_timeout: Duration,
}

impl DiskFeedbackStore {
    pub fn new(store_dir: impl Into<PathBuf>) -> Self {
        Self::with_lock_timeout(store_dir, DEFAULT_LOCK_TIMEOUT)
    }

    pub fn with_lock_timeout(store_dir: impl Into<PathBuf>, lock_timeout: Duration) -> Self {
        Self {
            layout: StoreLayout::new(store_dir),
            lock_timeout,
        }
    }

    pub fn lock_timeout(&self) -> Duration {
        self.lock_timeout
    }

    fn read_thread_file(&self, path: &Path) -> Result<Option<StoredThread>, StoreError> {
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(StoreError::io("read", path, err)),
        };

        let item: FeedbackItem =
            serde_json::from_str(&raw).map_err(|err| StoreError::CorruptThreadFile {
                path: path.to_path_buf(),
                reason: err.to_string(),
            })?;

        if path.file_stem() != Some(item.id.to_string().as_ref()) {
            return Err(StoreError::CorruptThreadFile {
                path: path.to_path_buf(),
                reason: format!("file name does not match thread id `{}`", item.id),
            });
        }

        if item.schema_version != CURRENT_SCHEMA_VERSION {
            return Err(StoreError::CorruptThreadFile {
                path: path.to_path_buf(),
                reason: format!("unsupported schema_version {}", item.schema_version),
            });
        }

        item.validate().map_err(|err| StoreError::CorruptThreadFile {
            path: path.to_path_buf(),
            reason: err.to_string(),
        })?;

        let etag = item.compute_etag()?;
        Ok(Some(StoredThread { item, etag }))
    }

    fn write_thread_atomic(&self, item: &FeedbackItem) -> Result<StoredThread, StoreError> {
        item.validate()?;
        let json = serialize_thread_pretty(item)?;
        let etag = Sha256Hex::hash_bytes(json.as_bytes());
        write_file_atomic(&self.layout.thread_path(item.id), json.as_bytes())?;
        Ok(StoredThread {
            item: item.clone(),
            etag,
        })
    }

    /// Reads every thread file, separating valid threads from corrupt files (path, reason).
    pub(crate) fn scan_threads(&self) -> Result<ThreadScan, StoreError> {
        let mut threads = Vec::new();
        let mut corrupt = Vec::new();
        for (_, path) in self.scan_thread_paths()? {
            match self.read_thread_file(&path) {
                Ok(Some(stored)) => threads.push(stored),
                Ok(None) => {}
                Err(StoreError::CorruptThreadFile { path, reason }) => corrupt.push((path, reason)),
                Err(err) => return Err(err),
            }
        }
        Ok((threads, corrupt))
    }

    fn scan_thread_paths(&self) -> Result<Vec<(ThreadId, PathBuf)>, StoreError> {
        let threads_dir = self.layout.threads_dir();
        let entries = match fs::read_dir(&threads_dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(StoreError::io("read directory", &threads_dir, err)),
        };

        let mut results = Vec::new();
        for entry_res in entries {
            let entry = entry_res.map_err(|err| StoreError::io("read directory", &threads_dir, err))?;
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            // Skip dotfiles and temporary atomic-write staging files.
            if file_name.starts_with('.') || file_name.contains(".tmp") {
                continue;
            }
            let Some(stem) = file_name.strip_suffix(".json") else {
                continue;
            };
            let Ok(id) = ThreadId::parse_str(stem) else {
                continue;
            };
            results.push((id, path));
        }
        results.sort_by_key(|(id, _)| *id);
        Ok(results)
    }

    fn open_sorted_locks(
        &self,
        ids: &[ThreadId],
    ) -> Result<Vec<(ThreadId, PathBuf, File)>, StoreError> {
        let mut sorted: BTreeSet<ThreadId> = ids.iter().copied().collect();
        let locks_dir = self.layout.locks_dir();
        fs::create_dir_all(&locks_dir)
            .map_err(|err| StoreError::io("create directory", &locks_dir, err))?;

        let mut locks = Vec::with_capacity(sorted.len());
        for id in std::mem::take(&mut sorted) {
            let lock_path = self.layout.thread_lock_path(id);
            let file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(&lock_path)
                .map_err(|err| StoreError::io("open lockfile", &lock_path, err))?;
            locks.push((id, lock_path, file));
        }
        Ok(locks)
    }

    pub(crate) fn with_thread_lock<F, R>(&self, id: ThreadId, f: F) -> Result<R, StoreError>
    where
        F: FnOnce() -> Result<R, StoreError>,
    {
        let mut locks = self.open_sorted_locks(&[id])?;
        let deadline = Instant::now() + self.lock_timeout;
        let mut callback = Some(f);
        with_sorted_locks_rec(&mut locks, self.lock_timeout, deadline, &mut callback)
    }
}

impl FeedbackStore for DiskFeedbackStore {
    fn layout(&self) -> &StoreLayout {
        &self.layout
    }

    fn resolve_id(&self, id_or_prefix: &str) -> Result<ThreadId, StoreError> {
        let ids = self.scan_thread_paths()?.into_iter().map(|(id, _)| id);
        Ok(resolve_short_id(id_or_prefix.trim(), ids)?)
    }

    fn get(&self, id: ThreadId) -> Result<StoredThread, StoreError> {
        let path = self.layout.thread_path(id);
        match self.read_thread_file(&path)? {
            Some(stored) => Ok(stored),
            None => Err(DomainError::NotFound {
                entity: "thread".to_string(),
                id: id.to_string(),
            }
            .into()),
        }
    }

    fn list(&self) -> Result<Vec<StoredThread>, StoreError> {
        let (threads, corrupt) = self.scan_threads()?;
        for (path, reason) in corrupt {
            tracing::warn!("skipping corrupt thread file `{}`: {reason}", path.display());
        }
        Ok(threads)
    }

    fn corrupt_thread_files(&self) -> Result<Vec<(PathBuf, String)>, StoreError> {
        Ok(self.scan_threads()?.1)
    }

    fn create(&self, item: FeedbackItem) -> Result<StoredThread, StoreError> {
        item.validate()?;
        self.layout.ensure_initialized()?;

        let id = item.id;
        let path = self.layout.thread_path(id);
        self.with_thread_lock(id, || {
            if path.exists() {
                return Err(DomainError::validation_field(
                    "id",
                    format!("thread `{id}` already exists"),
                )
                .into());
            }
            // Checked under the lock that `delete` takes, so a scan racing a delete cannot
            // bring the thread back.
            if !item.origin.is_local() && self.is_deleted(id) {
                return Err(DomainError::validation_field(
                    "id",
                    format!("thread `{id}` was deleted"),
                )
                .into());
            }
            self.write_thread_atomic(&item)
        })
    }

    fn mutate_thread(
        &self,
        id: ThreadId,
        expected_etag: Option<&Sha256Hex>,
        mutate: &mut dyn FnMut(&mut FeedbackItem) -> Result<(), StoreError>,
    ) -> Result<StoredThread, StoreError> {
        let path = self.layout.thread_path(id);

        self.with_thread_lock(id, || {
            let Some(mut stored) = self.read_thread_file(&path)? else {
                return Err(DomainError::NotFound {
                    entity: "thread".to_string(),
                    id: id.to_string(),
                }
                .into());
            };

            if let Some(expected) = expected_etag {
                if &stored.etag != expected {
                    return Err(StoreError::EtagConflict {
                        thread_id: id,
                        expected_etag: expected.clone(),
                        actual_etag: stored.etag,
                        current_item: Box::new(stored.item),
                    });
                }
            }

            mutate(&mut stored.item)?;
            if stored.item.id != id {
                return Err(DomainError::validation_field("id", "a thread's id cannot change").into());
            }
            self.write_thread_atomic(&stored.item)
        })
    }

    fn delete(&self, id: ThreadId, expected_etag: Option<&Sha256Hex>) -> Result<(), StoreError> {
        let path = self.layout.thread_path(id);

        self.with_thread_lock(id, || {
            let Some(stored) = self.read_thread_file(&path)? else {
                return Err(DomainError::NotFound {
                    entity: "thread".to_string(),
                    id: id.to_string(),
                }
                .into());
            };

            if let Some(expected) = expected_etag {
                if &stored.etag != expected {
                    return Err(StoreError::EtagConflict {
                        thread_id: id,
                        expected_etag: expected.clone(),
                        actual_etag: stored.etag,
                        current_item: Box::new(stored.item),
                    });
                }
            }

            if !stored.item.origin.is_local() {
                let marker = self.layout.deleted_path(id);
                fs::create_dir_all(self.layout.deleted_dir())
                    .and_then(|()| fs::write(&marker, b""))
                    .map_err(|err| StoreError::io("mark deleted", marker, err))?;
            }
            remove_with_retry(&path)
        })
    }

    fn is_deleted(&self, id: ThreadId) -> bool {
        self.layout.deleted_path(id).exists()
    }
}

/// Canonical deterministic 2-space pretty-printed LF JSON serialization matching `FeedbackItem::compute_etag`.
pub fn serialize_thread_pretty(item: &FeedbackItem) -> Result<String, StoreError> {
    let mut json = serde_json::to_string_pretty(item)?;
    json.push('\n');
    Ok(json)
}

fn with_sorted_locks_rec<F, R>(
    locks: &mut [(ThreadId, PathBuf, File)],
    lock_timeout: Duration,
    deadline: Instant,
    callback: &mut Option<F>,
) -> Result<R, StoreError>
where
    F: FnOnce() -> Result<R, StoreError>,
{
    let Some(((_id, lock_path, file), rest)) = locks.split_first_mut() else {
        let f = callback
            .take()
            .expect("lock continuation invoked exactly once");
        return f();
    };

    loop {
        match file.try_lock() {
            Ok(()) => {
                let result = with_sorted_locks_rec(rest, lock_timeout, deadline, callback);
                // Explicit, because Windows may release a lock left to handle close with a delay.
                let _ = file.unlock();
                return result;
            }
            Err(TryLockError::WouldBlock) => {
                let now = Instant::now();
                if now >= deadline {
                    return Err(StoreError::LockTimeout {
                        path: lock_path.clone(),
                        timeout: lock_timeout,
                    });
                }
                let jitter = rand::random_range(4..=16);
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(Duration::from_millis(jitter).min(remaining));
            }
            Err(TryLockError::Error(err)) => {
                return Err(StoreError::io("lock", lock_path.as_path(), err))
            }
        }
    }
}

/// Writes `bytes` to a temp file next to `target` and renames it over `target`, so readers
/// never see a partially written file.
pub(crate) fn write_file_atomic(target: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    let dir = target.parent().unwrap_or(Path::new("."));
    let stem = target.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let (tmp_path, mut tmp_file) = create_unique_temp_file(dir, stem)?;
    let written = tmp_file
        .write_all(bytes)
        .map_err(|err| StoreError::io("write", &tmp_path, err))
        .and_then(|()| {
            tmp_file
                .sync_data()
                .map_err(|err| StoreError::io("sync", &tmp_path, err))
        });
    // Close the file handle before renaming (required on Windows).
    drop(tmp_file);
    let result = written.and_then(|()| rename_with_retry(&tmp_path, target));
    if result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    result
}

fn create_unique_temp_file(
    dir: &Path,
    stem: &str,
) -> Result<(PathBuf, File), StoreError> {
    for _ in 0..32 {
        let suffix: u64 = rand::random();
        let tmp_name = format!(".{stem}.{suffix:016x}.tmp");
        let tmp_path = dir.join(tmp_name);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
        {
            Ok(file) => return Ok((tmp_path, file)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(StoreError::io("create temp file", &tmp_path, err)),
        }
    }
    Err(StoreError::io(
        "create temp file",
        dir,
        io::Error::new(
            io::ErrorKind::AlreadyExists,
            "exhausted temp file suffix attempts",
        ),
    ))
}

fn rename_with_retry(src: &Path, dst: &Path) -> Result<(), StoreError> {
    for (attempt, base_ms) in RENAME_BASE_DELAYS_MS.iter().enumerate() {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(err) if attempt + 1 < RENAME_MAX_ATTEMPTS && is_transient_fs_error(&err) => {
                let jitter_ms = rand::random_range(0..=10);
                let delay_ms = (*base_ms + jitter_ms).min(80);
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
            Err(err) => return Err(StoreError::io("rename", dst, err)),
        }
    }
    unreachable!("loop returns on final attempt")
}

fn remove_with_retry(path: &Path) -> Result<(), StoreError> {
    for (attempt, base_ms) in RENAME_BASE_DELAYS_MS.iter().enumerate() {
        match fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) if attempt + 1 < RENAME_MAX_ATTEMPTS && is_transient_fs_error(&err) => {
                let jitter_ms = rand::random_range(0..=10);
                let delay_ms = (*base_ms + jitter_ms).min(80);
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
            Err(err) => return Err(StoreError::io("remove", path, err)),
        }
    }
    unreachable!("loop returns on final attempt")
}

fn is_transient_fs_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::PermissionDenied {
        return true;
    }
    // Windows ERROR_ACCESS_DENIED (5) and ERROR_SHARING_VIOLATION (32)
    matches!(err.raw_os_error(), Some(5) | Some(32))
}
