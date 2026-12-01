use std::fs::OpenOptions;
use std::io::Cursor;
use std::path::Path;
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{Duration, SystemTime};

use chrono::Utc;
use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, AuthorKind, DomainError, FeedbackItem,
    FeedbackStatus, Geometry2D, LineSpan, MediaType, MessageId, SafeRelativePath, Sha256Hex,
    TextQuote, ThreadId, ViewportInfo, CURRENT_SCHEMA_VERSION,
};
use feedback_store::{
    BlobStore, DiskFeedbackStore, FeedbackStore, StoreError, MAX_BLOB_BYTES,
    STORE_GITATTRIBUTES_CONTENT, STORE_GITIGNORE_CONTENT,
};
use image::{ImageBuffer, ImageFormat, Rgba};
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

    FeedbackItem::create_with_ids(
        id.unwrap_or_default(),
        MessageId::new(),
        anchor,
        body.to_string(),
        AuthorKind::User,
        Vec::new(),
        Utc::now(),
    )
    .unwrap()
}

fn encode_png(width: u32, height: u32) -> Vec<u8> {
    let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
        ImageBuffer::from_pixel(width, height, Rgba([20, 120, 220, 255]));
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png).unwrap();
    buf.into_inner()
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
                    item.reply(format!("Reply {idx}"), AuthorKind::User, now)?;
                    Ok(())
                })
                .unwrap();
        }));
    }

    for h in handles {
        h.join().unwrap();
    }

    let latest = store.get(id).unwrap();
    assert_eq!(latest.item.comments.len(), 1 + workers);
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
            item.resolve(Some("Fixed".to_string()), AuthorKind::Agent, now)?;
            Ok(())
        })
        .unwrap();
    assert_eq!(updated.item.status, FeedbackStatus::Resolved);

    let err = store
        .mutate_thread(created.item.id, Some(&stale_etag), &mut |item| {
            let now = Utc::now().max(item.updated_at);
            item.reply("Should conflict".to_string(), AuthorKind::User, now)?;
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
            assert_eq!(current_item.comments.len(), 2);
        }
        other => panic!("expected EtagConflict, got {other:?}"),
    }
}

#[test]
fn short_id_lookup_handles_unique_short_and_ambiguous_prefixes() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());

    let id_a =
        ThreadId::from_uuid(Uuid::parse_str("a3f91c00-1111-4111-8111-111111111111").unwrap());
    let id_b =
        ThreadId::from_uuid(Uuid::parse_str("a3f91c99-2222-4222-8222-222222222222").unwrap());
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
fn delete_physically_removes_thread_file_and_checks_etag() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());
    let created = store.create(sample_item(None, "To delete")).unwrap();
    let id = created.item.id;
    let thread_path = store.layout().thread_path(id);
    assert!(thread_path.exists());

    // Wrong etag -> conflict, file still present
    let wrong_etag = Sha256Hex::hash_bytes(b"wrong");
    let conflict = store.delete(id, Some(&wrong_etag)).unwrap_err();
    assert_eq!(conflict.exit_code(), 4);
    assert!(thread_path.exists());

    // Matching etag -> physical deletion from disk
    store.delete(id, Some(&created.etag)).unwrap();
    assert!(!thread_path.exists());
    assert!(store.list().unwrap().is_empty());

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
fn png_blob_store_validates_deduplicates_reads_and_gcs_unreferenced() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());

    // Reject empty, non-PNG, corrupt PNG, oversized bytes, and >2048px dimensions
    assert_eq!(store.write_png_blob(&[]).unwrap_err().exit_code(), 2);
    assert_eq!(store.write_png_blob(b"not a png").unwrap_err().exit_code(), 2);

    let mut corrupt = encode_png(16, 16);
    corrupt.truncate(16);
    assert_eq!(store.write_png_blob(&corrupt).unwrap_err().exit_code(), 2);

    let too_big_bytes = vec![0u8; MAX_BLOB_BYTES + 1];
    assert_eq!(
        store.write_png_blob(&too_big_bytes).unwrap_err().exit_code(),
        2
    );

    let too_wide = encode_png(2049, 4);
    assert_eq!(store.write_png_blob(&too_wide).unwrap_err().exit_code(), 2);

    // Valid PNG uploads
    let snap_bytes = encode_png(32, 24);
    let ctx_bytes = encode_png(64, 48);
    let orphan_bytes = encode_png(12, 12);

    let snap_ref = store.write_png_blob(&snap_bytes).unwrap();
    assert_eq!(snap_ref.media_type, "image/png");
    assert_eq!(snap_ref.width, 32);
    assert_eq!(snap_ref.height, 24);
    assert_eq!(snap_ref.byte_size, snap_bytes.len() as u64);
    assert_eq!(snap_ref.sha256, Sha256Hex::hash_bytes(&snap_bytes));

    // Idempotent re-upload returns identical BlobRef
    let snap_ref_dup = store.write_png_blob(&snap_bytes).unwrap();
    assert_eq!(snap_ref_dup, snap_ref);
    assert_eq!(store.get_blob(&snap_ref.sha256).unwrap(), snap_bytes);

    let ctx_ref = store.write_png_blob(&ctx_bytes).unwrap();
    let orphan_ref = store.write_png_blob(&orphan_bytes).unwrap();

    // Missing blob -> NotFound (exit 3)
    let missing = store
        .get_blob(&Sha256Hex::hash_bytes(b"missing"))
        .unwrap_err();
    assert_eq!(missing.exit_code(), 3);

    // Attach snap_ref + ctx_ref to a thread; leave orphan_ref unreferenced
    let item = FeedbackItem::create(
        ArtifactAnchor {
            target: ArtifactTarget::WorkspaceFile {
                path: SafeRelativePath::new("plot.png").unwrap(),
                media_type: MediaType::RasterImage,
                sha256: None,
                git_head_oid: None,
            },
            selector: AnchorSelector::SpatialRegion {
                page: None,
                diff_side: None,
                geometry: Geometry2D::Rect {
                    x: 0.1,
                    y: 0.2,
                    w: 0.3,
                    h: 0.4,
                },
                viewport: ViewportInfo {
                    width: 800.0,
                    height: 600.0,
                    rotation_deg: 0,
                    view_box: None,
                },
                snapshot: Some(snap_ref.clone()),
                context_snapshot: Some(ctx_ref.clone()),
                nearby_text: None,
                outline_path: Vec::new(),
            },
        },
        "Check axis ticks".to_string(),
        AuthorKind::User,
        Vec::new(),
        Utc::now(),
    )
    .unwrap();
    store.create(item).unwrap();

    // A fresh unreferenced blob may belong to a thread about to be created.
    assert_eq!(store.gc_unreferenced_blobs().unwrap(), 0);
    let orphan_path = store.blob_path(&orphan_ref.sha256);
    OpenOptions::new()
        .write(true)
        .open(&orphan_path)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(24 * 3600))
        .unwrap();

    let removed = store.gc_unreferenced_blobs().unwrap();
    assert_eq!(removed, 1);
    assert!(store.blob_path(&snap_ref.sha256).exists());
    assert!(store.blob_path(&ctx_ref.sha256).exists());
    assert!(!store.blob_path(&orphan_ref.sha256).exists());
    assert_eq!(store.gc_unreferenced_blobs().unwrap(), 0);
}

#[test]
fn thread_file_named_after_another_id_is_corrupt_and_mutation_cannot_change_id() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());
    let a = store.create(sample_item(None, "A")).unwrap();
    let a_path = store.layout().thread_path(a.item.id);

    let b_id = ThreadId::new();
    std::fs::copy(&a_path, store.layout().thread_path(b_id)).unwrap();
    assert!(matches!(
        store.get(b_id),
        Err(StoreError::CorruptThreadFile { .. })
    ));
    assert!(store
        .mutate_thread(b_id, None, &mut |item| {
            item.reply("via B".to_string(), AuthorKind::User, Utc::now())?;
            Ok(())
        })
        .is_err());

    let c_id = ThreadId::new();
    assert!(store
        .mutate_thread(a.item.id, None, &mut |item| {
            item.id = c_id;
            Ok(())
        })
        .is_err());
    assert!(!store.layout().thread_path(c_id).exists());
    assert_eq!(store.get(a.item.id).unwrap().etag, a.etag);
}

#[test]
fn corrupt_thread_file_does_not_break_other_threads() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());
    let a = store.create(sample_item(None, "A")).unwrap();
    let corrupt_path = store.layout().thread_path(ThreadId::new());
    std::fs::write(&corrupt_path, "<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> other\n").unwrap();

    let listed: Vec<_> = store.list().unwrap().into_iter().map(|t| t.item.id).collect();
    assert_eq!(listed, vec![a.item.id]);
    assert_eq!(store.get_by_ref(&a.item.id.short_id()).unwrap().etag, a.etag);
    let corrupt: Vec<_> = store.corrupt_thread_files().unwrap().into_iter().map(|(p, _)| p).collect();
    assert_eq!(corrupt, vec![corrupt_path]);
    assert!(store.gc_unreferenced_blobs().is_err());
}

#[test]
fn rewriting_a_thread_keeps_fields_unknown_to_this_version() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());
    let a = store.create(sample_item(None, "A")).unwrap();
    let path = store.layout().thread_path(a.item.id);

    let mut json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    json["labels"] = serde_json::json!(["later"]);
    json["comments"][0]["reactions"] = serde_json::json!({"+1": 2});
    std::fs::write(&path, serde_json::to_string_pretty(&json).unwrap()).unwrap();

    store
        .mutate_thread(a.item.id, None, &mut |item| {
            let now = Utc::now().max(item.updated_at);
            item.reply("Reply".to_string(), AuthorKind::Agent, now)?;
            Ok(())
        })
        .unwrap();

    let after: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(after["labels"], json["labels"]);
    assert_eq!(after["comments"][0]["reactions"], json["comments"][0]["reactions"]);
    assert_eq!(after["comments"].as_array().unwrap().len(), 2);
}

#[test]
fn empty_config_file_is_treated_as_default() {
    let dir = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(dir.path());
    store.ensure_initialized().unwrap();
    std::fs::write(store.layout().config_path(), "").unwrap();

    store.create(sample_item(None, "A")).unwrap();
    assert_eq!(
        store.read_config().unwrap().unwrap().schema_version,
        CURRENT_SCHEMA_VERSION
    );
}

/// Creates a directory symlink (or, on Windows without symlink rights, a junction).
fn link_dir(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link).is_ok()
            || std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .is_ok_and(|out| out.status.success())
    }
}

fn link_file(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link).is_ok()
    }
}

#[test]
fn store_refuses_a_symlinked_store_directory() {
    let outside = TempDir::new().unwrap();
    let ws = TempDir::new().unwrap();
    if !link_dir(outside.path(), &ws.path().join(".agent-feedback")) {
        eprintln!("skipped: cannot create directory links here");
        return;
    }
    let store = DiskFeedbackStore::new(ws.path());

    assert!(store.create(sample_item(None, "A")).is_err());
    assert!(store.list().is_err());
    assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
}

#[test]
fn get_blob_refuses_symlinks_and_non_png_files() {
    let outside = TempDir::new().unwrap();
    let ws = TempDir::new().unwrap();
    let store = DiskFeedbackStore::new(ws.path());
    let blob = store.write_png_blob(&encode_png(4, 4)).unwrap();
    let path = store.blob_path(&blob.sha256);

    std::fs::write(&path, b"not a png").unwrap();
    assert!(store.get_blob(&blob.sha256).is_err());

    let secret = outside.path().join("secret.png");
    std::fs::write(&secret, encode_png(4, 4)).unwrap();
    std::fs::remove_file(&path).unwrap();
    if !link_file(&secret, &path) {
        eprintln!("skipped: cannot create file symlinks here");
        return;
    }
    assert!(store.get_blob(&blob.sha256).is_err());
}
