use std::fs;
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use feedback_app::{FeedbackService, ServiceConfig};
use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactContent, ArtifactTarget,
    BlobUploadResponse, FeedbackDetail, FeedbackStatus, HostEvent, LineSpan, ListFeedbackResponse,
    MediaType, SafeRelativePath, StoreAction, TextQuote, WorkspaceFileEntry,
};
use feedback_server::{run_stdio_rpc_on, StdioRpcConfig};
use pretty_assertions::assert_eq;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter, DuplexStream};

/// Keeps trust records out of the real per-user data directory.
fn test_config(ws: &std::path::Path) -> ServiceConfig {
    ServiceConfig::new(ws).with_data_dir(std::env::temp_dir().join("agent-feedback-test-data"))
}
const SAMPLE_PNG: &[u8] = include_bytes!("../../../fixtures/artifacts/sample.png");

struct RpcClient {
    writer: BufWriter<tokio::io::WriteHalf<DuplexStream>>,
    lines: tokio::io::Lines<BufReader<tokio::io::ReadHalf<DuplexStream>>>,
    buffered_events: Vec<HostEvent>,
}

impl RpcClient {
    fn new(client_in: DuplexStream, client_out: DuplexStream) -> Self {
        let (_r1, w) = tokio::io::split(client_in);
        let (r, _w2) = tokio::io::split(client_out);
        Self {
            writer: BufWriter::new(w),
            lines: BufReader::new(r).lines(),
            buffered_events: Vec::new(),
        }
    }

    async fn send_raw(&mut self, line: &str) {
        self.writer.write_all(line.as_bytes()).await.unwrap();
        self.writer.write_all(b"\n").await.unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn call(&mut self, id: Value, method: &str, params: Value) -> Value {
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        self.send_raw(&serde_json::to_string(&req).unwrap()).await;
        self.read_response_for(&id).await
    }

    async fn read_response_for(&mut self, expected_id: &Value) -> Value {
        loop {
            let line = tokio::time::timeout(Duration::from_secs(3), self.lines.next_line())
                .await
                .expect("timed out waiting for JSON-RPC line")
                .unwrap()
                .expect("unexpected EOF from stdio-rpc server");
            let msg: Value = serde_json::from_str(&line).unwrap();
            if msg.get("method").and_then(Value::as_str) == Some("host.event") {
                let ev: HostEvent = serde_json::from_value(msg["params"].clone()).unwrap();
                self.buffered_events.push(ev);
                continue;
            }
            assert_eq!(
                msg.get("id"),
                Some(expected_id),
                "unexpected JSON-RPC response id in {msg}"
            );
            return msg;
        }
    }

    /// Skips the watcher's catch-up `StoreUpdated` without a thread id, sent when it starts
    /// watching the threads directory; when that happens depends on the platform's file events.
    async fn next_thread_event(&mut self) -> HostEvent {
        loop {
            let event = if self.buffered_events.is_empty() {
                self.read_event().await
            } else {
                self.buffered_events.remove(0)
            };
            if !matches!(event, HostEvent::StoreUpdated { thread_id: None, .. }) {
                return event;
            }
        }
    }

    async fn read_event(&mut self) -> HostEvent {
        loop {
            let line = tokio::time::timeout(Duration::from_secs(3), self.lines.next_line())
                .await
                .expect("timed out waiting for host.event notification")
                .unwrap()
                .expect("unexpected EOF waiting for host.event");
            let msg: Value = serde_json::from_str(&line).unwrap();
            if msg.get("method").and_then(Value::as_str) == Some("host.event") {
                return serde_json::from_value(msg["params"].clone()).unwrap();
            }
        }
    }

    async fn close(mut self) {
        self.writer.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn stdio_rpc_correlates_requests_blobs_lifecycle_and_pushes_host_events() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("src.rs"), "fn hello() {\n    let x = 1;\n}\n").unwrap();
    fs::write(ws.path().join("plot.png"), SAMPLE_PNG).unwrap();

    let service = Arc::new(
        FeedbackService::open(ServiceConfig {
            watch_debounce: Duration::from_millis(40),
            ..test_config(ws.path())
        })
        .unwrap(),
    );

    let (client_to_server, server_stdin) = tokio::io::duplex(65536);
    let (server_stdout, server_to_client) = tokio::io::duplex(65536);

    let server_task = tokio::spawn(run_stdio_rpc_on(
        Arc::clone(&service),
        server_stdin,
        server_stdout,
        StdioRpcConfig {
            initial_target: Some("src.rs".to_string()),
            enable_watcher: true,
        },
    ));

    let mut rpc = RpcClient::new(client_to_server, server_to_client);

    // 1. server.info
    let info_resp = rpc.call(json!(1), "server.info", json!({})).await;
    assert_eq!(info_resp["result"]["initial_target"], "src.rs");
    assert_eq!(
        info_resp["result"]["protocol_version"],
        feedback_domain::PROTOCOL_VERSION
    );

    // 2. files.list
    let files_resp = rpc.call(json!(2), "files.list", json!({})).await;
    let files: Vec<WorkspaceFileEntry> =
        serde_json::from_value(files_resp["result"].clone()).unwrap();
    assert_eq!(files.len(), 2);

    // 3. artifact.read & artifact.readBytes
    let read_resp = rpc
        .call(
            json!("r-art"),
            "artifact.read",
            json!({
                "target": {
                    "kind": "workspace_file",
                    "path": "src.rs",
                    "media_type": "text"
                }
            }),
        )
        .await;
    let artifact: ArtifactContent = serde_json::from_value(read_resp["result"].clone()).unwrap();
    assert!(matches!(artifact, ArtifactContent::Text { .. }));

    let bytes_resp = rpc
        .call(json!(3), "artifact.readBytes", json!({ "path": "plot.png" }))
        .await;
    assert_eq!(bytes_resp["result"]["mime_type"], "image/png");
    let decoded_png = BASE64_STANDARD
        .decode(bytes_resp["result"]["base64"].as_str().unwrap())
        .unwrap();
    assert_eq!(decoded_png, SAMPLE_PNG);

    // 4. diffs.list
    let diffs_resp = rpc.call(json!(4), "diffs.list", json!({})).await;
    assert_eq!(diffs_resp["result"], json!([]));

    // 5. blobs.upload & blobs.get
    let upload_resp = rpc
        .call(
            json!(5),
            "blobs.upload",
            json!({ "base64": BASE64_STANDARD.encode(SAMPLE_PNG) }),
        )
        .await;
    let uploaded: BlobUploadResponse =
        serde_json::from_value(upload_resp["result"].clone()).unwrap();
    assert_eq!(uploaded.blob.media_type, "image/png");

    let blob_get_resp = rpc
        .call(
            json!(6),
            "blobs.get",
            json!({ "sha256": uploaded.blob.sha256 }),
        )
        .await;
    assert_eq!(blob_get_resp["result"]["media_type"], "image/png");
    let got_png = BASE64_STANDARD
        .decode(blob_get_resp["result"]["base64"].as_str().unwrap())
        .unwrap();
    assert_eq!(got_png, SAMPLE_PNG);

    // 6. feedback.create -> pushes live host.event (store.updated)
    let create_resp = rpc
        .call(
            json!(7),
            "feedback.create",
            json!({
                "anchor": ArtifactAnchor {
                    target: ArtifactTarget::WorkspaceFile {
                        path: SafeRelativePath::new("src.rs").unwrap(),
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
                "body": "Rename variable x",
                "author": "user",
            }),
        )
        .await;
    let created: FeedbackDetail = serde_json::from_value(create_resp["result"].clone()).unwrap();
    assert_eq!(created.item.status, FeedbackStatus::Open);

    let created_event = rpc.next_thread_event().await;
    match created_event {
        HostEvent::StoreUpdated {
            thread_id: Some(id),
            action: StoreAction::Created,
            ..
        } => {
            assert_eq!(id, created.item.id);
        }
        other => panic!("expected StoreUpdated created event, got {other:?}"),
    }

    // 7. feedback.list & feedback.get (short ID)
    let list_resp = rpc.call(json!(8), "feedback.list", json!({})).await;
    let listed: ListFeedbackResponse =
        serde_json::from_value(list_resp["result"].clone()).unwrap();
    assert_eq!(listed.counts.open, 1);
    assert_eq!(listed.counts.resolved, 0);

    let get_resp = rpc
        .call(
            json!(9),
            "feedback.get",
            json!({ "id": created.item.id.short_id() }),
        )
        .await;
    let fetched: FeedbackDetail = serde_json::from_value(get_resp["result"].clone()).unwrap();
    assert_eq!(fetched.item.id, created.item.id);

    // 8. feedback.resolve (as agent with reply note)
    let resolve_resp = rpc
        .call(
            json!(10),
            "feedback.resolve",
            json!({
                "id": created.item.id.to_string(),
                "request": {
                    "reply": "Renamed x -> count",
                    "author": "agent",
                    "expected_etag": created.etag,
                }
            }),
        )
        .await;
    let resolved: FeedbackDetail = serde_json::from_value(resolve_resp["result"].clone()).unwrap();
    assert_eq!(resolved.item.status, FeedbackStatus::Resolved);
    assert_eq!(resolved.item.comments.len(), 2);

    // Stale etag conflict returns structured error
    let stale_resp = rpc
        .call(
            json!(11),
            "feedback.reply",
            json!({
                "id": created.item.id.to_string(),
                "request": {
                    "body": "Conflict",
                    "author": "user",
                    "expected_etag": created.etag,
                }
            }),
        )
        .await;
    assert_eq!(stale_resp["error"]["code"], -32004);
    assert_eq!(stale_resp["error"]["data"]["code"], "etag_conflict");

    // 9. User reply on resolved automatically reopens
    let reply_resp = rpc
        .call(
            json!(12),
            "feedback.reply",
            json!({
                "id": created.item.id.to_string(),
                "request": {
                    "body": "Please make it usize",
                    "author": "user",
                    "expected_etag": resolved.etag,
                }
            }),
        )
        .await;
    let replied: FeedbackDetail = serde_json::from_value(reply_resp["result"].clone()).unwrap();
    assert_eq!(replied.item.status, FeedbackStatus::Open);

    // 10. Resolve without explicit request object -> reopen -> refresh -> delete
    let res2_resp = rpc
        .call(
            json!(13),
            "feedback.resolve",
            json!({ "id": created.item.id.to_string() }),
        )
        .await;
    let res2: FeedbackDetail = serde_json::from_value(res2_resp["result"].clone()).unwrap();
    assert_eq!(res2.item.status, FeedbackStatus::Resolved);

    let reopen_resp = rpc
        .call(
            json!(14),
            "feedback.reopen",
            json!({
                "id": created.item.id.to_string(),
                "request": { "reply": "Check docs", "author": "user" }
            }),
        )
        .await;
    let reopened: FeedbackDetail = serde_json::from_value(reopen_resp["result"].clone()).unwrap();
    assert_eq!(reopened.item.status, FeedbackStatus::Open);
    assert_eq!(reopened.item.comments.len(), 4);

    let refresh_resp = rpc.call(json!(15), "feedback.refresh", json!({})).await;
    assert_eq!(refresh_resp["result"]["ok"], true);

    let del_resp = rpc
        .call(
            json!(16),
            "feedback.delete",
            json!({ "id": created.item.id.to_string() }),
        )
        .await;
    assert_eq!(del_resp["result"]["deleted"], true);
    assert!(!service.store().layout().thread_path(created.item.id).exists());

    // 11. Error handling: unknown method, invalid JSON, notification without id
    let unknown_resp = rpc.call(json!(17), "nope.unknown", json!({})).await;
    assert_eq!(unknown_resp["error"]["code"], -32601);

    rpc.send_raw("{not-json").await;
    let parse_err = rpc.read_response_for(&Value::Null).await;
    assert_eq!(parse_err["error"]["code"], -32700);

    // Close stdin -> server shuts down cleanly with Ok(())
    rpc.close().await;
    let server_res = tokio::time::timeout(Duration::from_secs(3), server_task)
        .await
        .expect("stdio-rpc server did not exit on stdin EOF")
        .unwrap();
    assert!(server_res.is_ok());
}

#[tokio::test]
async fn stdio_rpc_lists_adopts_and_dismisses_incoming_threads() {
    let ws = TempDir::new().unwrap();
    fs::write(ws.path().join("paper.pdf"), "%PDF-1.4\n").unwrap();
    let service = Arc::new(FeedbackService::open(test_config(ws.path())).unwrap());
    let import = |body: &str| {
        let mut item = feedback_domain::FeedbackItem::create(
            ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("paper.pdf").unwrap(),
                    media_type: MediaType::Pdf,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::WholeArtifact,
            },
            body.to_string(),
            feedback_domain::AuthorKind::User,
            Vec::new(),
            chrono::Utc::now(),
        )
        .unwrap();
        item.origin = feedback_domain::ThreadOrigin::PdfAnnotation { author: None };
        item.incoming = true;
        service.store().create(item).unwrap().item.id.to_string()
    };
    let (kept, dropped) = (import("Annotation"), import("Another annotation"));

    let (client_to_server, server_stdin) = tokio::io::duplex(65536);
    let (server_stdout, server_to_client) = tokio::io::duplex(65536);
    let server_task = tokio::spawn(run_stdio_rpc_on(
        service.clone(),
        server_stdin,
        server_stdout,
        StdioRpcConfig {
            initial_target: None,
            enable_watcher: false,
        },
    ));
    let mut rpc = RpcClient::new(client_to_server, server_to_client);

    let listed = rpc
        .call(json!(1), "feedback.list", json!({ "include_incoming": true }))
        .await;
    let listed: ListFeedbackResponse = serde_json::from_value(listed["result"].clone()).unwrap();
    assert_eq!(listed.counts.incoming, 2);
    assert!(listed.items.iter().all(|t| t.incoming));
    let kept_etag = &listed.items.iter().find(|t| t.id.to_string() == kept).unwrap().etag;

    let adopted = rpc
        .call(
            json!(2),
            "feedback.adopt",
            json!({ "threads": [{ "id": kept, "expected_etag": kept_etag }] }),
        )
        .await;
    let adopted: Vec<FeedbackDetail> = serde_json::from_value(adopted["result"].clone()).unwrap();
    assert!(!adopted[0].item.incoming);
    let dismissed = rpc
        .call(json!(3), "feedback.dismiss", json!({ "threads": [{ "id": dropped }] }))
        .await;
    assert_eq!(dismissed["result"]["dismissed"], 1);

    let after = rpc.call(json!(4), "feedback.list", Value::Null).await;
    let after: ListFeedbackResponse = serde_json::from_value(after["result"].clone()).unwrap();
    let ids: Vec<String> = after.items.iter().map(|t| t.id.to_string()).collect();
    assert_eq!(ids, [kept]);
    assert_eq!(after.counts.incoming, 0);

    rpc.close().await;
    server_task.await.unwrap().unwrap();
}