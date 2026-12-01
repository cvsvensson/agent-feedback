use std::fs;
use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE, HOST, ORIGIN};
use axum::http::{Method, Request, StatusCode};
use axum::response::Response;
use axum::serve::Listener;
use axum::Router;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use chrono::Utc;
use feedback_app::{FeedbackService, ServiceConfig};
use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactContent, ArtifactTarget, AuthorKind,
    BlobUploadResponse, CreateFeedbackRequest, FeedbackDetail, FeedbackItem, FeedbackStatus,
    HostEvent, LineSpan, ListFeedbackResponse, MediaType, ReopenFeedbackRequest,
    ReplyFeedbackRequest, ResolveFeedbackRequest, SafeRelativePath, TextQuote, WorkspaceFileEntry,
};
use feedback_server::{build_server_router, FeedbackServer, ServerConfig};
use feedback_store::{DiskFeedbackStore, FeedbackStore};
use futures_util::StreamExt;
use pretty_assertions::assert_eq;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use tempfile::TempDir;
use tokio::io::DuplexStream;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tower::ServiceExt;

/// Keeps trust records out of the real per-user data directory.
fn test_config(ws: &std::path::Path) -> ServiceConfig {
    ServiceConfig::new(ws).with_data_dir(std::env::temp_dir().join("agent-feedback-test-data"))
}
const SAMPLE_PNG: &[u8] = include_bytes!("../../../fixtures/artifacts/sample.png");

fn setup_router(
    ws: &TempDir,
    config_override: Option<ServerConfig>,
) -> (Arc<FeedbackService>, Router, String) {
    let service = Arc::new(
        FeedbackService::open(ServiceConfig {
            watch_debounce: Duration::from_millis(40),
            ..test_config(ws.path())
        })
        .unwrap(),
    );
    let cfg = config_override.unwrap_or_default();
    let (router, token) = build_server_router(Arc::clone(&service), &cfg);
    (service, router, token)
}

async fn send_req(router: &Router, req: Request<Body>) -> Response {
    router.clone().oneshot(req).await.unwrap()
}

async fn body_bytes(resp: Response) -> Vec<u8> {
    axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap()
        .to_vec()
}

async fn body_text(resp: Response) -> String {
    String::from_utf8(body_bytes(resp).await).unwrap()
}

async fn body_json<T: DeserializeOwned>(resp: Response) -> T {
    let bytes = body_bytes(resp).await;
    serde_json::from_slice(&bytes).unwrap()
}

fn api_get(uri: &str, token: &str) -> Request<Body> {
    Request::builder()
        .method(Method::GET)
        .uri(uri)
        .header(HOST, "127.0.0.1:8080")
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap()
}

fn api_post_json<T: Serialize>(uri: &str, token: &str, payload: &T) -> Request<Body> {
    Request::builder()
        .method(Method::POST)
        .uri(uri)
        .header(HOST, "127.0.0.1:8080")
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(payload).unwrap()))
        .unwrap()
}

struct DuplexListener {
    rx: mpsc::Receiver<DuplexStream>,
    addr: SocketAddr,
}

impl Listener for DuplexListener {
    type Io = DuplexStream;
    type Addr = SocketAddr;

    fn accept(&mut self) -> impl Future<Output = (Self::Io, Self::Addr)> + Send {
        let addr = self.addr;
        async move {
            match self.rx.recv().await {
                Some(stream) => (stream, addr),
                None => std::future::pending().await,
            }
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        Ok(self.addr)
    }
}

fn spawn_in_memory_server(
    router: Router,
) -> (
    mpsc::Sender<DuplexStream>,
    oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    let (conn_tx, conn_rx) = mpsc::channel(16);
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let listener = DuplexListener {
        rx: conn_rx,
        addr: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 8080),
    };
    let handle = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await
            .unwrap();
    });
    (conn_tx, shutdown_tx, handle)
}

#[test]
fn host_check_accepts_bracketed_ipv6_loopback_only() {
    let accepts = |host: &str| {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(HOST, host.parse().unwrap());
        feedback_server::auth::validate_host_header(&headers)
    };
    assert!(accepts("[::1]:8080"));
    assert!(accepts("[::1]"));
    assert!(!accepts("[::2]:8080"));
    assert!(!accepts("[::1]x"));
    assert!(!accepts("::1"));
}

#[tokio::test]
async fn security_middleware_enforces_token_and_loopback_origin_host() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("README.md"), "# Hello\n").unwrap();
    let (_svc, router, token) = setup_router(&ws, None);

    // Missing token -> 401
    let no_tok = send_req(
        &router,
        Request::builder()
            .method(Method::GET)
            .uri("/api/info")
            .header(HOST, "127.0.0.1:8080")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(no_tok.status(), StatusCode::UNAUTHORIZED);
    let no_tok_json: Value = body_json(no_tok).await;
    assert_eq!(no_tok_json["error"]["code"], "unauthorized_actor");

    // Wrong token -> 401
    let bad_tok = send_req(&router, api_get("/api/info", "wrong-token")).await;
    assert_eq!(bad_tok.status(), StatusCode::UNAUTHORIZED);

    // Evil Origin -> 403
    let evil_origin = send_req(
        &router,
        Request::builder()
            .method(Method::GET)
            .uri("/api/info")
            .header(HOST, "127.0.0.1:8080")
            .header(ORIGIN, "https://evil.example")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(evil_origin.status(), StatusCode::FORBIDDEN);
    let evil_origin_json: Value = body_json(evil_origin).await;
    assert_eq!(evil_origin_json["error"]["code"], "unauthorized_actor");

    // Evil Host -> 403
    let evil_host = send_req(
        &router,
        Request::builder()
            .method(Method::GET)
            .uri("/api/info")
            .header(HOST, "evil.example:9000")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(evil_host.status(), StatusCode::FORBIDDEN);

    // WebSocket handshake with evil Origin -> rejected (403)
    let (conn_tx, shutdown_tx, server_task) = spawn_in_memory_server(router.clone());
    let (client_io, server_io) = tokio::io::duplex(65536);
    conn_tx.send(server_io).await.unwrap();
    let mut bad_ws_req = format!("ws://127.0.0.1:8080/api/events?token={token}")
        .into_client_request()
        .unwrap();
    bad_ws_req
        .headers_mut()
        .insert("Origin", "https://evil.example".parse().unwrap());
    let ws_err = tokio_tungstenite::client_async(bad_ws_req, client_io)
        .await
        .unwrap_err();
    match ws_err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }
        other => panic!("expected HTTP 403 on evil WS origin, got {other:?}"),
    }
    let _ = shutdown_tx.send(());
    let _ = server_task.await;

    // Traversal on /api/artifact and /api/raw -> 403
    let trav = send_req(&router, api_get("/api/artifact?path=../secret.txt", &token)).await;
    assert_eq!(trav.status(), StatusCode::FORBIDDEN);

    let trav_raw = send_req(&router, api_get("/api/raw?path=../../secret.txt", &token)).await;
    assert_eq!(trav_raw.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn info_files_artifacts_raw_blobs_and_static_ui_work() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("code.rs"), "fn demo() {}\n").unwrap();
    fs::write(
        ws.path().join("fig.svg"),
        "<svg><script>alert(1)</script></svg>",
    )
    .unwrap();

    let dev_ui = TempDir::new().unwrap();
    fs::write(dev_ui.path().join("index.html"), "<html>DEV-UI</html>").unwrap();

    let (_svc, router, token) = setup_router(
        &ws,
        Some(ServerConfig {
            initial_target: Some("code.rs".to_string()),
            dev_ui_dir: Some(dev_ui.path().to_path_buf()),
            enable_watcher: false,
            ..Default::default()
        }),
    );

    // Static UI root & SPA fallback (unauthenticated)
    let root_html = send_req(
        &router,
        Request::builder()
            .method(Method::GET)
            .uri("/")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(root_html.status(), StatusCode::OK);
    assert_eq!(body_text(root_html).await, "<html>DEV-UI</html>");

    let spa_html = send_req(
        &router,
        Request::builder()
            .method(Method::GET)
            .uri("/workspace/code.rs")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(spa_html.status(), StatusCode::OK);
    assert_eq!(body_text(spa_html).await, "<html>DEV-UI</html>");

    // GET /api/info
    let info: Value = body_json(send_req(&router, api_get("/api/info", &token)).await).await;
    assert_eq!(info["initial_target"], "code.rs");
    assert_eq!(info["capabilities"]["supportsGitDiff"], true);
    assert_eq!(info["capabilities"]["supportsBlobUpload"], true);
    assert_eq!(info["capabilities"]["supportsResolve"], true);
    assert_eq!(info["capabilities"]["supportsRefresh"], true);

    // GET /api/files
    let files: Vec<WorkspaceFileEntry> =
        body_json(send_req(&router, api_get("/api/files", &token)).await).await;
    assert_eq!(files.len(), 2);

    // GET /api/artifact for SVG returns Binary with raw_url; /api/raw sets CSP header
    let svg_artifact: ArtifactContent =
        body_json(send_req(&router, api_get("/api/artifact?path=fig.svg", &token)).await).await;
    match svg_artifact {
        ArtifactContent::Binary { raw_url, .. } => {
            let raw_resp = send_req(
                &router,
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("{raw_url}&token={token}"))
                    .header(HOST, "localhost:8080")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
            assert_eq!(raw_resp.status(), StatusCode::OK);
            assert_eq!(
                raw_resp
                    .headers()
                    .get("content-security-policy")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                "default-src 'none'; style-src 'unsafe-inline'"
            );
            assert!(body_text(raw_resp).await.contains("<svg>"));
        }
        other => panic!("expected Binary for fig.svg, got {other:?}"),
    }

    // /api/diffs -> [] (workspace is not a git repository)
    let diffs: Value = body_json(send_req(&router, api_get("/api/diffs", &token)).await).await;
    assert_eq!(diffs, serde_json::json!([]));

    // Missing blob -> 404
    let blob_missing = send_req(
        &router,
        api_get(&format!("/api/blobs/{}", "a".repeat(64)), &token),
    )
    .await;
    assert_eq!(blob_missing.status(), StatusCode::NOT_FOUND);

    // Invalid empty PNG upload -> 400 validation_error
    let blob_invalid = send_req(
        &router,
        Request::builder()
            .method(Method::POST)
            .uri("/api/blobs")
            .header(HOST, "127.0.0.1:8080")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .header(CONTENT_TYPE, "image/png")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(blob_invalid.status(), StatusCode::BAD_REQUEST);
    let blob_err: Value = body_json(blob_invalid).await;
    assert_eq!(blob_err["error"]["code"], "validation_error");

    // Upload raw PNG bytes -> 201 Created, GET returns exact image/png bytes
    let blob_raw_resp = send_req(
        &router,
        Request::builder()
            .method(Method::POST)
            .uri("/api/blobs")
            .header(HOST, "127.0.0.1:8080")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .header(CONTENT_TYPE, "image/png")
            .body(Body::from(SAMPLE_PNG))
            .unwrap(),
    )
    .await;
    assert_eq!(blob_raw_resp.status(), StatusCode::CREATED);
    let uploaded: BlobUploadResponse = body_json(blob_raw_resp).await;
    assert_eq!(uploaded.blob.media_type, "image/png");
    assert_eq!(uploaded.blob.byte_size, SAMPLE_PNG.len() as u64);

    // Upload same PNG via JSON `{ base64 }` -> idempotent BlobRef
    let blob_json_resp = send_req(
        &router,
        api_post_json(
            "/api/blobs",
            &token,
            &serde_json::json!({ "base64": BASE64_STANDARD.encode(SAMPLE_PNG) }),
        ),
    )
    .await;
    assert_eq!(blob_json_resp.status(), StatusCode::CREATED);
    let uploaded_json: BlobUploadResponse = body_json(blob_json_resp).await;
    assert_eq!(uploaded_json.blob, uploaded.blob);

    let fetched_blob = send_req(
        &router,
        api_get(&format!("/api/blobs/{}", uploaded.blob.sha256), &token),
    )
    .await;
    assert_eq!(fetched_blob.status(), StatusCode::OK);
    assert_eq!(
        fetched_blob
            .headers()
            .get(CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap(),
        "image/png"
    );
    assert_eq!(body_bytes(fetched_blob).await, SAMPLE_PNG);
}

#[tokio::test]
async fn rest_feedback_lifecycle_cas_conflict_and_delete() {
    let ws = TempDir::new().unwrap();
    fs::write(
        ws.path().join("main.rs"),
        "fn main() {\n    println!(\"hi\");\n}\n",
    )
    .unwrap();

    let (svc, router, token) = setup_router(&ws, None);

    // Create -> 201 Created
    let create_resp = send_req(
        &router,
        api_post_json(
            "/api/feedback",
            &token,
            &CreateFeedbackRequest {
                anchor: ArtifactAnchor {
                    target: ArtifactTarget::WorkspaceFile {
                        path: SafeRelativePath::new("main.rs").unwrap(),
                        media_type: MediaType::Text,
                        sha256: None,
                        git_head_oid: None,
                    },
                    selector: AnchorSelector::TextRange {
                        lines: LineSpan::new(2, 2),
                        quote: TextQuote {
                            exact: String::new(),
                            prefix: String::new(),
                            suffix: String::new(),
                        },
                        heading_or_symbol_path: Vec::new(),
                    },
                },
                body: "Use tracing instead of println".to_string(),
                author: AuthorKind::User,
                source_hints: Vec::new(),
            },
        ),
    )
    .await;
    assert_eq!(create_resp.status(), StatusCode::CREATED);
    let created: FeedbackDetail = body_json(create_resp).await;
    let id = created.item.id;
    let short = id.short_id();

    // GET /api/feedback?status=open
    let list: ListFeedbackResponse =
        body_json(send_req(&router, api_get("/api/feedback?status=open", &token)).await).await;
    assert_eq!(list.total_matched, 1);
    assert_eq!(list.counts.open, 1);
    assert_eq!(list.items[0].first_comment, "Use tracing instead of println");
    assert_eq!(list.items[0].last_comment, None);

    // GET by short ID
    let fetched: FeedbackDetail =
        body_json(send_req(&router, api_get(&format!("/api/feedback/{short}"), &token)).await)
            .await;
    assert_eq!(fetched.item.id, id);

    // Reply -> 200
    let reply_resp = send_req(
        &router,
        api_post_json(
            &format!("/api/feedback/{id}/reply"),
            &token,
            &ReplyFeedbackRequest {
                body: "Will switch to tracing::info!".to_string(),
                author: AuthorKind::Agent,
                expected_etag: Some(created.etag.clone()),
            },
        ),
    )
    .await;
    assert_eq!(reply_resp.status(), StatusCode::OK);
    let replied: FeedbackDetail = body_json(reply_resp).await;
    assert_eq!(replied.item.comments.len(), 2);

    // Stale etag -> 409 Conflict with full FeedbackDetail in error.details
    let conflict_resp = send_req(
        &router,
        api_post_json(
            &format!("/api/feedback/{id}/resolve"),
            &token,
            &ResolveFeedbackRequest {
                reply: Some("Stale attempt".to_string()),
                author: AuthorKind::Agent,
                expected_etag: Some(created.etag),
            },
        ),
    )
    .await;
    assert_eq!(conflict_resp.status(), StatusCode::CONFLICT);
    let conflict_json: Value = body_json(conflict_resp).await;
    assert_eq!(conflict_json["error"]["code"], "etag_conflict");
    let latest_detail: FeedbackDetail =
        serde_json::from_value(conflict_json["error"]["details"].clone()).unwrap();
    assert_eq!(latest_detail.etag, replied.etag);

    // Agent resolve with reply note -> 200, status = resolved
    let resolve_resp = send_req(
        &router,
        api_post_json(
            &format!("/api/feedback/{id}/resolve"),
            &token,
            &ResolveFeedbackRequest {
                reply: Some("Replaced println! with tracing::info!".to_string()),
                author: AuthorKind::Agent,
                expected_etag: Some(replied.etag),
            },
        ),
    )
    .await;
    assert_eq!(resolve_resp.status(), StatusCode::OK);
    let resolved: FeedbackDetail = body_json(resolve_resp).await;
    assert_eq!(resolved.item.status, FeedbackStatus::Resolved);
    assert_eq!(resolved.item.comments.len(), 3);

    // User reply on resolved automatically reopens -> open
    let user_reopen: FeedbackDetail = body_json(
        send_req(
            &router,
            api_post_json(
                &format!("/api/feedback/{id}/reply"),
                &token,
                &ReplyFeedbackRequest {
                    body: "Please also add span context".to_string(),
                    author: AuthorKind::User,
                    expected_etag: Some(resolved.etag),
                },
            ),
        )
        .await,
    )
    .await;
    assert_eq!(user_reopen.item.status, FeedbackStatus::Open);

    // User direct resolve (empty body) -> 200, status = resolved
    let resolved2: FeedbackDetail = body_json(
        send_req(
            &router,
            Request::builder()
                .method(Method::POST)
                .uri(format!("/api/feedback/{id}/resolve"))
                .header(HOST, "127.0.0.1:8080")
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await,
    )
    .await;
    assert_eq!(resolved2.item.status, FeedbackStatus::Resolved);

    // Reopen -> 200
    let reopened: FeedbackDetail = body_json(
        send_req(
            &router,
            api_post_json(
                &format!("/api/feedback/{id}/reopen"),
                &token,
                &ReopenFeedbackRequest {
                    reply: Some("Also update README".to_string()),
                    author: AuthorKind::User,
                    expected_etag: Some(resolved2.etag),
                },
            ),
        )
        .await,
    )
    .await;
    assert_eq!(reopened.item.status, FeedbackStatus::Open);

    // Refresh -> 204
    let refresh_resp = send_req(
        &router,
        Request::builder()
            .method(Method::POST)
            .uri("/api/feedback/refresh")
            .header(HOST, "127.0.0.1:8080")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(refresh_resp.status(), StatusCode::NO_CONTENT);

    // Delete -> 204, physically removes file, subsequent GET -> 404
    let thread_file = svc.store().layout().thread_path(id);
    assert!(thread_file.exists());
    let del_resp = send_req(
        &router,
        Request::builder()
            .method(Method::DELETE)
            .uri(format!("/api/feedback/{id}?expected_etag={}", reopened.etag))
            .header(HOST, "127.0.0.1:8080")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(del_resp.status(), StatusCode::NO_CONTENT);
    assert!(!thread_file.exists());

    let get_deleted = send_req(&router, api_get(&format!("/api/feedback/{id}"), &token)).await;
    assert_eq!(get_deleted.status(), StatusCode::NOT_FOUND);

    // Malformed JSON -> 400 validation_error, invalid status query -> 400, unknown /api route -> 404
    let bad_json = send_req(
        &router,
        Request::builder()
            .method(Method::POST)
            .uri("/api/feedback")
            .header(HOST, "127.0.0.1:8080")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from("{invalid json"))
            .unwrap(),
    )
    .await;
    assert_eq!(bad_json.status(), StatusCode::BAD_REQUEST);
    let bad_json_body: Value = body_json(bad_json).await;
    assert_eq!(bad_json_body["error"]["code"], "validation_error");

    let bad_status = send_req(&router, api_get("/api/feedback?status=bogus", &token)).await;
    assert_eq!(bad_status.status(), StatusCode::BAD_REQUEST);

    let api_404 = send_req(&router, api_get("/api/does-not-exist", &token)).await;
    assert_eq!(api_404.status(), StatusCode::NOT_FOUND);
    let api_404_body: Value = body_json(api_404).await;
    assert_eq!(api_404_body["error"]["code"], "not_found");
}

#[tokio::test]
async fn websocket_receives_live_store_updated_from_external_disk_write() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("notes.md"), "# Notes\n\nBody\n").unwrap();

    let (svc, router, token) = setup_router(&ws, None);
    fs::create_dir_all(svc.store().layout().threads_dir()).unwrap();
    let _watcher = svc.start_watcher().unwrap();

    tokio::time::sleep(Duration::from_millis(80)).await;

    let (conn_tx, shutdown_tx, server_task) = spawn_in_memory_server(router);
    let (client_io, server_io) = tokio::io::duplex(65536);
    conn_tx.send(server_io).await.unwrap();

    let (mut ws_stream, resp) = tokio_tungstenite::client_async(
        format!("ws://127.0.0.1:8080/api/events?token={token}"),
        client_io,
    )
    .await
    .unwrap();
    assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);

    let external_store = DiskFeedbackStore::new(svc.store().layout().root());
    let ext_item = FeedbackItem::create(
        ArtifactAnchor {
            target: ArtifactTarget::WorkspaceFile {
                path: SafeRelativePath::new("notes.md").unwrap(),
                media_type: MediaType::Markdown,
                sha256: None,
                git_head_oid: None,
            },
            selector: AnchorSelector::WholeArtifact,
        },
        "External CLI thread".to_string(),
        AuthorKind::Agent,
        Vec::new(),
        Utc::now(),
    )
    .unwrap();
    let ext_id = ext_item.id;
    let saved = external_store.create(ext_item).unwrap();

    let mut received_store_update = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(Ok(WsMessage::Text(text)))) =
            tokio::time::timeout(Duration::from_millis(400), ws_stream.next()).await
        {
            let ev: HostEvent = serde_json::from_str(text.as_str()).unwrap();
            if let HostEvent::StoreUpdated {
                thread_id: Some(id),
                etag: Some(etag),
                ..
            } = ev
            {
                if id == ext_id && etag == saved.etag {
                    received_store_update = true;
                    break;
                }
            }
        }
    }

    assert!(
        received_store_update,
        "expected WebSocket store.updated event for external disk write"
    );

    let _ = ws_stream.close(None).await;
    let _ = shutdown_tx.send(());
    let _ = server_task.await;
}

#[tokio::test]
async fn tcp_server_binds_loopback_and_shuts_down_cleanly() {
    let ws = TempDir::new().unwrap();
    let service = Arc::new(FeedbackService::open(test_config(ws.path())).unwrap());
    let server = FeedbackServer::start(service, ServerConfig::default())
        .await
        .unwrap();
    assert!(server.local_addr().ip().is_loopback());
    assert_eq!(server.session_token().len(), 64);
    assert!(server.viewer_url().contains("#token="));
    server.shutdown().await;
}
