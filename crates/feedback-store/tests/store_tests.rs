use std::collections::BTreeSet;
use std::fs::OpenOptions;
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Duration;

use chrono::Utc;
use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, Author, CreateFeedbackInput, DomainError,
    FeedbackCommand, FeedbackItem, FeedbackStatus, LineSpan, MediaType, ResolutionDisposition,
    SafeRelativePath, StateMachineConfig, TextQuote, ThreadId, CURRENT_SCHEMA_VERSION,
};
use feedback_store::{
    BulkMutationDecision, DiskFeedbackStore, FeedbackStore, StoreError,
    STORE_GITATTRIBUTES_CONTENT, STORE_GITIGNORE_CONTENT,
};
use pretty_assertions::assert_eq;
use tempfile::TempDir;
use uuid::Uuid;

fn sample_item(id: Option<ThreadId>, body: &str) -> FeedbackItem {
    let anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("src/main.rs").unwrap(),
            media_type: MediaType::Text,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::TextRange {
            lines: LineSpan::new(1, 3),
            quote: TextQuote {
                exact: "fn main() {}".to_string(),
                prefix: String::new(),
                suffix: String::new(),
            },
            heading_or_symbol_path: Vec::new(),
        },
    };

    FeedbackItem::create(
        CreateFeedbackInput {
            id,
            message_id: None,
            author: Author::human("Alice"),
            body: body.to_string(),
            severity: None,
            tags: BTreeSet::new(),
            anchor,
            source_hints: Vec::new(),
            initial_status: None,
        },
        Utc::now(),
    )
    .unwrap()
}

#[test]
fn layout_and_deterministic_lf_json_created_on_first_write() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());
    assert!(!store.is_initialized());

    let item = sample_item(None, "First comment");
    let saved = store.create(item.clone()).unwrap();

    assert!(store.is_initialized());
    let layout = store.layout();

    assert_eq!(
        std::fs::read_to_string(layout.gitignore_path()).unwrap(),
        STORE_GITIGNORE_CONTENT
    );
    assert_eq!(
        std::fs::read_to_string(layout.gitattributes_path()).unwrap(),
        STORE_GITATTRIBUTES_CONTENT
    );

    let cfg = store.read_config().unwrap().unwrap();
    assert_eq!(cfg.schema_version, CURRENT_SCHEMA_VERSION);

    let thread_raw = std::fs::read_to_string(layout.thread_path(item.id)).unwrap();
    assert!(!thread_raw.contains("\r\n"), "thread JSON must use LF only");
    assert!(thread_raw.ends_with('\n'));
    assert!(thread_raw.contains("  \"schema_version\": 1,"));
    assert_eq!(saved.etag, saved.item.compute_etag().unwrap());
}

#[test]
fn concurrent_mutations_on_same_thread_preserve_all_updates() {
    let dir = TempDir::new().unwrap();
    let store = Arc::new(DiskFeedbackStore::new(dir.path()));
    let created = store.create(sample_item(None, "Initial")).unwrap();
    let id = created.item.id;

    let workers = 8;
    let barrier = Arc::new(Barrier::new(workers));
    let mut handles = Vec::with_capacity(workers);

    for idx in 0..workers {
        let store = Arc::clone(&store);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            store
                .mutate_thread(id, None, &mut |item| {
                    let now = Utc::now().max(item.updated_at);
                    item.apply(
                        FeedbackCommand::Reply {
                            message_id: None,
                            author: Author::human(format!("User-{idx}")),
                            body: format!("Reply {idx}"),
                        },
                        now,
                        StateMachineConfig::default(),
                    )?;
                    Ok(())
                })
                .unwrap();
        }));
    }

    for h in handles {
        h.join().unwrap();
    }

    let latest = store.get(id).unwrap();
    assert_eq!(latest.item.messages.len(), 1 + workers);
}

#[test]
fn etag_cas_rejects_stale_etag_with_latest_item() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());
    let created = store.create(sample_item(None, "Initial")).unwrap();
    let stale_etag = created.etag.clone();

    let updated = store
        .mutate_thread(created.item.id, Some(&stale_etag), &mut |item| {
            let now = Utc::now().max(item.updated_at);
            item.apply(
                FeedbackCommand::Reply {
                    message_id: None,
                    author: Author::human("Bob"),
                    body: "Second".to_string(),
                },
                now,
                StateMachineConfig::default(),
            )?;
            Ok(())
        })
        .unwrap();

    let err = store
        .mutate_thread(created.item.id, Some(&stale_etag), &mut |item| {
            let now = Utc::now().max(item.updated_at);
            item.apply(
                FeedbackCommand::Reply {
                    message_id: None,
                    author: Author::human("Carol"),
                    body: "Should conflict".to_string(),
                },
                now,
                StateMachineConfig::default(),
            )?;
            Ok(())
        })
        .unwrap_err();

    assert_eq!(err.exit_code(), 4);
    match err {
        StoreError::EtagConflict {
            actual_etag,
            current_item,
            ..
        } => {
            assert_eq!(actual_etag, updated.etag);
            assert_eq!(current_item.messages.len(), 2);
        }
        other => panic!("expected EtagConflict, got {other:?}"),
    }
}

#[test]
fn short_id_lookup_handles_unique_short_and_ambiguous_prefixes() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());

    let id_a = ThreadId::from_uuid(Uuid::parse_str("a3f91c00-1111-4111-8111-111111111111").unwrap());
    let id_b = ThreadId::from_uuid(Uuid::parse_str("a3f91c99-2222-4222-8222-222222222222").unwrap());
    store.create(sample_item(Some(id_a), "A")).unwrap();
    store.create(sample_item(Some(id_b), "B")).unwrap();

    assert_eq!(store.resolve_id("a3f91c00").unwrap(), id_a);
    assert_eq!(store.resolve_id(&id_b.to_string()).unwrap(), id_b);

    let too_short = store.resolve_id("a3f91").unwrap_err();
    assert!(matches!(
        too_short,
        StoreError::Domain(DomainError::ShortIdTooShort { .. })
    ));

    let ambiguous = store.resolve_id("a3f91c").unwrap_err();
    assert!(matches!(
        ambiguous,
        StoreError::Domain(DomainError::ShortIdAmbiguous { .. })
    ));
}

#[test]
fn soft_delete_preserves_tombstone_and_filters_reads() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());
    let created = store.create(sample_item(None, "To delete")).unwrap();
    let id = created.item.id;

    let deleted = store
        .soft_delete(id, Some(&created.etag), Utc::now().max(created.item.updated_at))
        .unwrap();
    assert!(deleted.item.deleted_at.is_some());
    assert!(store.layout().thread_path(id).exists());

    assert!(store.list().unwrap().is_empty());
    assert_eq!(store.list_all_including_tombstones().unwrap().len(), 1);
    assert!(store.get_including_tombstone(id).unwrap().is_some());

    let get_err = store.get(id).unwrap_err();
    assert!(matches!(
        get_err,
        StoreError::Domain(DomainError::NotFound { .. })
    ));
    let prefix = id.short_id();
    let resolve_err = store.resolve_id(&prefix).unwrap_err();
    assert!(matches!(
        resolve_err,
        StoreError::Domain(DomainError::NotFound { .. })
    ));
}

#[test]
fn lock_timeout_maps_to_exit_code_6() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::with_lock_timeout(dir.path(), Duration::from_millis(80));
    let created = store.create(sample_item(None, "Locked")).unwrap();
    let id = created.item.id;

    let lock_path = store.layout().thread_lock_path(id);
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .unwrap();
    let mut external_lock = fd_lock::RwLock::new(file);
    let _guard = external_lock.write().unwrap();

    let err = store
        .mutate_thread(id, None, &mut |_item| Ok(()))
        .unwrap_err();
    assert!(matches!(err, StoreError::LockTimeout { .. }));
    assert_eq!(err.exit_code(), 6);
}

#[test]
fn bulk_mutate_acquires_locks_in_ascending_order_without_deadlock() {
    let dir = TempDir::new().unwrap();
    let store = Arc::new(DiskFeedbackStore::new(dir.path()));

    let id1 = ThreadId::from_uuid(Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap());
    let id2 = ThreadId::from_uuid(Uuid::parse_str("22222222-2222-4222-8222-222222222222").unwrap());
    let id3 = ThreadId::from_uuid(Uuid::parse_str("33333333-3333-4333-8333-333333333333").unwrap());
    for id in [id1, id2, id3] {
        let created = store.create(sample_item(Some(id), "Item")).unwrap();
        store
            .mutate_thread(id, Some(&created.etag), &mut |item| {
                let now = Utc::now().max(item.updated_at);
                item.apply(
                    FeedbackCommand::Address {
                        message_id: None,
                        author: Author::agent("codex"),
                        summary: "Fixed".to_string(),
                        commit_oid: None,
                        artifact_sha256: None,
                        files_touched: Vec::new(),
                    },
                    now,
                    StateMachineConfig::default(),
                )?;
                Ok(())
            })
            .unwrap();
    }

    let store_a = Arc::clone(&store);
    let store_b = Arc::clone(&store);
    let barrier = Arc::new(Barrier::new(2));
    let bar_a = Arc::clone(&barrier);
    let bar_b = Arc::clone(&barrier);

    let t1 = thread::spawn(move || {
        bar_a.wait();
        store_a
            .bulk_mutate(&[id3, id1, id2], &mut |item| {
                if item.status == FeedbackStatus::Addressed {
                    let now = Utc::now().max(item.updated_at);
                    item.apply(
                        FeedbackCommand::Resolve {
                            message_id: None,
                            author: Author::human("Alice"),
                            disposition: ResolutionDisposition::Fixed,
                            note: None,
                        },
                        now,
                        StateMachineConfig::default(),
                    )?;
                    Ok(BulkMutationDecision::Persist)
                } else {
                    Ok(BulkMutationDecision::Skip)
                }
            })
            .unwrap()
    });

    let t2 = thread::spawn(move || {
        bar_b.wait();
        store_b
            .bulk_mutate(&[id2, id3, id1], &mut |item| {
                if item.status == FeedbackStatus::Addressed {
                    let now = Utc::now().max(item.updated_at);
                    item.apply(
                        FeedbackCommand::Resolve {
                            message_id: None,
                            author: Author::human("Bob"),
                            disposition: ResolutionDisposition::Fixed,
                            note: None,
                        },
                        now,
                        StateMachineConfig::default(),
                    )?;
                    Ok(BulkMutationDecision::Persist)
                } else {
                    Ok(BulkMutationDecision::Skip)
                }
            })
            .unwrap()
    });

    let r1 = t1.join().unwrap();
    let r2 = t2.join().unwrap();
    assert_eq!(r1.updated.len() + r2.updated.len(), 3);
}
