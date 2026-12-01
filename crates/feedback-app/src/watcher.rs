use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use feedback_domain::{DomainError, HostEvent, SafeRelativePath, Sha256Hex, ThreadId};
use feedback_store::{FeedbackStore, StoreError};
use notify::{event::ModifyKind, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use tokio::sync::broadcast;
use tracing::{debug, warn};

use crate::error::AppError;
use crate::pdf_sync::{is_pdf_path, PdfSyncContext};

const RECENT_WRITE_TTL: Duration = Duration::from_secs(5);
/// How often the watcher retries watching a threads directory that does not exist yet.
const STORE_WATCH_RETRY: Duration = Duration::from_secs(1);

/// Tracks recent in-process thread writes `(ThreadId, Option<etag>)` to suppress duplicate `notify` self-echoes.
#[derive(Debug, Default)]
pub struct RecentWriteTracker {
    writes: HashMap<ThreadId, (Sha256Hex, Instant)>,
    deletes: HashMap<ThreadId, Instant>,
}

impl RecentWriteTracker {
    pub fn record(&mut self, id: ThreadId, etag: Sha256Hex) {
        let now = Instant::now();
        self.prune(now);
        self.deletes.remove(&id);
        self.writes.insert(id, (etag, now));
    }

    pub fn record_delete(&mut self, id: ThreadId) {
        let now = Instant::now();
        self.prune(now);
        self.writes.remove(&id);
        self.deletes.insert(id, now);
    }

    pub fn is_suppressed(&mut self, id: &ThreadId, etag: &Sha256Hex) -> bool {
        let now = Instant::now();
        self.prune(now);
        self.writes
            .get(id)
            .is_some_and(|(recorded_etag, _)| recorded_etag == etag)
    }

    pub fn is_delete_suppressed(&mut self, id: &ThreadId) -> bool {
        let now = Instant::now();
        self.prune(now);
        self.deletes.contains_key(id)
    }

    fn prune(&mut self, now: Instant) {
        self.writes
            .retain(|_, (_, ts)| now.saturating_duration_since(*ts) <= RECENT_WRITE_TTL);
        self.deletes
            .retain(|_, ts| now.saturating_duration_since(*ts) <= RECENT_WRITE_TTL);
    }
}

/// RAII handle keeping the background filesystem watcher alive until dropped.
pub struct WatcherHandle {
    stop_tx: Option<mpsc::Sender<WatcherMsg>>,
    worker: Option<JoinHandle<()>>,
}

impl Drop for WatcherHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(WatcherMsg::Stop);
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

enum WatcherMsg {
    Notify(notify::Result<Event>),
    Stop,
}

/// Watches the workspace and the store's threads directory, which is watched once it exists.
pub fn start_workspace_watcher(
    canonical_root: PathBuf,
    threads_dir: PathBuf,
    store: Arc<dyn FeedbackStore>,
    recent_writes: Arc<Mutex<RecentWriteTracker>>,
    events_tx: broadcast::Sender<HostEvent>,
    debounce: Duration,
) -> Result<WatcherHandle, AppError> {
    start_workspace_watcher_with_pdf_sync(
        canonical_root,
        threads_dir,
        store,
        recent_writes,
        events_tx,
        debounce,
        None,
    )
}

pub(crate) fn start_workspace_watcher_with_pdf_sync(
    canonical_root: PathBuf,
    threads_dir: PathBuf,
    store: Arc<dyn FeedbackStore>,
    recent_writes: Arc<Mutex<RecentWriteTracker>>,
    events_tx: broadcast::Sender<HostEvent>,
    debounce: Duration,
    pdf_sync: Option<PdfSyncContext>,
) -> Result<WatcherHandle, AppError> {
    let (tx, rx) = mpsc::channel::<WatcherMsg>();
    let event_tx = tx.clone();

    let mut watcher = notify::recommended_watcher(move |res| {
        let _ = event_tx.send(WatcherMsg::Notify(res));
    })
    .map_err(|err| AppError::Internal(format!("failed to start filesystem watcher: {err}")))?;

    watcher
        .watch(&canonical_root, RecursiveMode::Recursive)
        .map_err(|err| {
            AppError::Internal(format!(
                "failed to watch workspace `{}`: {err}",
                canonical_root.display()
            ))
        })?;

    let worker = thread::Builder::new()
        .name("af-workspace-watcher".to_string())
        .spawn(move || {
            run_debounce_loop(
                rx,
                &mut watcher,
                &canonical_root,
                &threads_dir,
                &store,
                &recent_writes,
                &events_tx,
                debounce,
                pdf_sync.as_ref(),
            );
        })
        .map_err(|err| AppError::Internal(format!("failed to spawn watcher thread: {err}")))?;

    Ok(WatcherHandle {
        stop_tx: Some(tx),
        worker: Some(worker),
    })
}

#[allow(clippy::too_many_arguments)]
fn run_debounce_loop(
    rx: mpsc::Receiver<WatcherMsg>,
    watcher: &mut RecommendedWatcher,
    canonical_root: &Path,
    threads_dir: &Path,
    store: &Arc<dyn FeedbackStore>,
    recent_writes: &Arc<Mutex<RecentWriteTracker>>,
    events_tx: &broadcast::Sender<HostEvent>,
    debounce: Duration,
    pdf_sync: Option<&PdfSyncContext>,
) {
    let mut pending_paths: Vec<PathBuf> = Vec::new();
    let mut batch_deadline: Option<Instant> = None;
    let mut try_watch_store =
        || threads_dir.is_dir() && watcher.watch(threads_dir, RecursiveMode::NonRecursive).is_ok();
    let mut store_watched = try_watch_store();

    loop {
        if !store_watched && try_watch_store() {
            store_watched = true;
            // Threads written before the watch began were not seen one by one.
            let _ = events_tx.send(HostEvent::StoreUpdated {
                thread_id: None,
                etag: None,
                action: Some("updated".to_string()),
            });
        }
        let until_batch = batch_deadline.map(|d| d.saturating_duration_since(Instant::now()));
        let timeout = if store_watched {
            until_batch
        } else {
            Some(until_batch.map_or(STORE_WATCH_RETRY, |t| t.min(STORE_WATCH_RETRY)))
        };
        let msg = match timeout {
            Some(timeout) => match rx.recv_timeout(timeout) {
                Ok(m) => Some(m),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            },
            None => match rx.recv() {
                Ok(m) => Some(m),
                Err(_) => break,
            },
        };

        match msg {
            Some(WatcherMsg::Stop) => break,
            Some(WatcherMsg::Notify(Ok(event))) => {
                if !should_handle_event(&event.kind) {
                    continue;
                }
                pending_paths.extend(event.paths);
                if batch_deadline.is_none() {
                    batch_deadline = Some(Instant::now() + debounce);
                }
            }
            Some(WatcherMsg::Notify(Err(err))) => {
                warn!("filesystem watcher error: {err}");
            }
            None if batch_deadline.is_some_and(|d| Instant::now() < d) => {}
            None => {
                if !pending_paths.is_empty() {
                    let batch = std::mem::take(&mut pending_paths);
                    process_event_batch(
                        batch,
                        canonical_root,
                        threads_dir,
                        store,
                        recent_writes,
                        events_tx,
                        pdf_sync,
                    );
                }
                batch_deadline = None;
            }
        }
    }
}

fn should_handle_event(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(_)
            | EventKind::Remove(_)
            | EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Name(_) | ModifyKind::Any)
            | EventKind::Any
    )
}

fn process_event_batch(
    paths: Vec<PathBuf>,
    canonical_root: &Path,
    threads_dir: &Path,
    store: &Arc<dyn FeedbackStore>,
    recent_writes: &Arc<Mutex<RecentWriteTracker>>,
    events_tx: &broadcast::Sender<HostEvent>,
    pdf_sync: Option<&PdfSyncContext>,
) {
    let mut seen_threads = BTreeSet::new();
    let mut changed_artifacts = BTreeSet::new();

    for path in paths {
        if path.parent() == Some(threads_dir) {
            if let Some(thread_id) = parse_thread_file_name(&path) {
                seen_threads.insert(thread_id);
            }
            continue;
        }

        let Some(rel_posix) = relativize_to_posix(canonical_root, &path) else {
            continue;
        };

        if is_ignored_watch_path(&rel_posix) {
            continue;
        }

        if path.is_dir() {
            continue;
        }

        if let Ok(safe) = SafeRelativePath::new(rel_posix) {
            changed_artifacts.insert(safe);
        }
    }

    for thread_id in seen_threads {
        match store.get(thread_id) {
            Ok(stored) => {
                if recent_writes
                    .lock()
                    .is_suppressed(&thread_id, &stored.etag)
                {
                    debug!("suppressed self-echo store event for thread {thread_id}");
                    continue;
                }
                let _ = events_tx.send(HostEvent::StoreUpdated {
                    thread_id: Some(thread_id),
                    etag: Some(stored.etag),
                    action: Some("updated".to_string()),
                });
            }
            Err(StoreError::Domain(DomainError::NotFound { .. })) => {
                if recent_writes.lock().is_delete_suppressed(&thread_id) {
                    debug!("suppressed self-echo delete event for thread {thread_id}");
                    continue;
                }
                let _ = events_tx.send(HostEvent::StoreUpdated {
                    thread_id: Some(thread_id),
                    etag: None,
                    action: Some("deleted".to_string()),
                });
            }
            Err(err) => {
                warn!("failed to inspect changed thread `{thread_id}`: {err}");
            }
        }
    }

    if !changed_artifacts.is_empty() {
        if let Some(syncer) = pdf_sync {
            for rel_path in &changed_artifacts {
                if is_pdf_path(rel_path) {
                    if let Err(err) = syncer.sync_pdf_path(rel_path, false) {
                        warn!(
                            path = %rel_path,
                            error = %err,
                            "failed to ingest native PDF annotations on watcher event"
                        );
                    }
                }
            }
        }

        let _ = events_tx.send(HostEvent::ArtifactChanged {
            paths: changed_artifacts.into_iter().collect(),
        });
    }
}

fn relativize_to_posix(canonical_root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(canonical_root).ok().or_else(|| {
        let stripped_root = strip_windows_verbatim(canonical_root);
        let stripped_path = strip_windows_verbatim(path);
        stripped_path.strip_prefix(stripped_root).ok()
    })?;

    let mut parts = Vec::new();
    for comp in rel.components() {
        if let std::path::Component::Normal(seg) = comp {
            parts.push(seg.to_str()?);
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn strip_windows_verbatim(path: &Path) -> &Path {
    if let Some(s) = path.to_str() {
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return Path::new(rest);
        }
    }
    path
}

fn parse_thread_file_name(path: &Path) -> Option<ThreadId> {
    let file_name = path.file_name()?.to_str()?;
    if file_name.starts_with('.') || file_name.contains(".tmp") {
        return None;
    }
    ThreadId::parse_str(file_name.strip_suffix(".json")?).ok()
}

fn is_ignored_watch_path(rel_posix: &str) -> bool {
    rel_posix
        .split('/')
        .any(|seg| matches!(seg, ".git" | "node_modules" | "target"))
}
