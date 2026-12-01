use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, BlobUploadResponse, FeedbackDetail,
    FeedbackStatus, Geometry2D, LineSpan, ListFeedbackResponse, MediaType, SafeRelativePath,
    SourceConfidence, TextQuote, ViewportInfo,
};
use pretty_assertions::assert_eq;
use serde_json::{json, Value};
use tempfile::TempDir;

fn fixture_path(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/artifacts")
        .join(name)
}

fn run_git(repo: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(args)
        .current_dir(repo)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .expect("git executes");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

struct JsonLineProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: mpsc::Receiver<Value>,
    buffered_events: Vec<Value>,
}

impl JsonLineProcess {
    fn spawn(workspace: &Path, args: &[&str]) -> Self {
        let bin = assert_cmd::cargo::cargo_bin("agent-feedback");
        let mut child = Command::new(bin)
            .env(
                "AGENT_FEEDBACK_DATA_DIR",
                std::env::temp_dir().join("agent-feedback-test-data"),
            )
            .arg("--workspace")
            .arg(workspace)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap_or_else(|err| panic!("failed to spawn agent-feedback {:?}: {err}", args));

        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");

        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line_res in reader.lines() {
                let Ok(line) = line_res else { break };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let parsed: Value = serde_json::from_str(trimmed).unwrap_or_else(|err| {
                    panic!("expected valid JSON-RPC line on stdout, got `{trimmed}`: {err}")
                });
                if tx.send(parsed).is_err() {
                    break;
                }
            }
        });

        thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut sink = String::new();
            while reader.read_line(&mut sink).unwrap_or(0) > 0 {
                sink.clear();
            }
        });

        Self {
            child,
            stdin: Some(stdin),
            rx,
            buffered_events: Vec::new(),
        }
    }

    fn send(&mut self, msg: &Value) {
        let stdin = self.stdin.as_mut().expect("stdin still open");
        let line = serde_json::to_string(msg).unwrap();
        writeln!(stdin, "{line}").unwrap();
        stdin.flush().unwrap();
    }

    fn request(&mut self, id: Value, method: &str, params: Value) -> Value {
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }));

        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let msg = self
                .rx
                .recv_timeout(remaining)
                .unwrap_or_else(|_| panic!("timed out waiting for `{method}` response"));
            if msg.get("method").and_then(Value::as_str) == Some("host.event") {
                self.buffered_events.push(msg);
                continue;
            }
            if msg.get("id") == Some(&id) {
                return msg;
            }
        }
    }

    fn request_optional_params(&mut self, id: Value, method: &str, params: Option<Value>) -> Value {
        let mut payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        self.send(&payload);

        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let msg = self
                .rx
                .recv_timeout(remaining)
                .unwrap_or_else(|_| panic!("timed out waiting for `{method}` response"));
            if msg.get("id") == Some(&id) {
                return msg;
            }
        }
    }

    fn notify(&mut self, method: &str, params: Option<Value>) {
        let mut payload = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        self.send(&payload);
    }

    fn wait_for_matching_event(
        &mut self,
        timeout: Duration,
        predicate: impl Fn(&Value) -> bool,
    ) -> Value {
        if let Some(idx) = self.buffered_events.iter().position(&predicate) {
            return self.buffered_events.remove(idx);
        }
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let msg = self
                .rx
                .recv_timeout(remaining)
                .expect("timed out waiting for matching host.event notification");
            if predicate(&msg) {
                return msg;
            }
            self.buffered_events.push(msg);
        }
    }

    fn shutdown_cleanly(mut self) {
        drop(self.stdin.take());
        let status = self.child.wait().expect("wait for child exit");
        assert_eq!(status.code(), Some(0));
    }
}

impl Drop for JsonLineProcess {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn e2e_git_stdio_rpc_synctex_mcp_multimodal_and_init_skill_full_loop() {
    let ws = TempDir::new().expect("create temp workspace");
    for name in [
        "sample.rs",
        "sample.md",
        "sample.tex",
        "sample.pdf",
        "sample.synctex.gz",
        "sample.png",
    ] {
        fs::copy(fixture_path(name), ws.path().join(name))
            .unwrap_or_else(|err| panic!("copy {name}: {err}"));
    }

    // 1. Initialize temporary Git repo and make initial commit, then modify sample.rs.
    run_git(ws.path(), &["init"]);
    run_git(ws.path(), &["config", "user.name", "E2E Reviewer"]);
    run_git(ws.path(), &["config", "user.email", "e2e@example.com"]);
    run_git(ws.path(), &["add", "."]);
    run_git(ws.path(), &["commit", "-m", "initial commit"]);

    let original_rs = fs::read_to_string(ws.path().join("sample.rs")).unwrap();
    let modified_rs = format!(
        "{original_rs}\n/// Trailing helper added in working tree.\npub fn e2e_diff_marker() -> u32 {{ 7 }}\n"
    );
    fs::write(ws.path().join("sample.rs"), &modified_rs).unwrap();

    // 2. Spawn `agent-feedback --workspace <ws> serve --stdio-rpc`.
    let mut rpc = JsonLineProcess::spawn(ws.path(), &["serve", "--stdio-rpc"]);

    let info_resp = rpc.request(json!(1), "server.info", json!({}));
    assert_eq!(info_resp["result"]["capabilities"]["supportsGitDiff"], true);
    assert_eq!(
        info_resp["result"]["capabilities"]["supportsBlobUpload"],
        true
    );

    // Give the workspace notify watcher a brief moment to register directory watches.
    thread::sleep(Duration::from_millis(120));

    // Verify `diffs.list` returns modified `sample.rs` and excludes `.agent-feedback/`.
    let diffs_resp = rpc.request(json!(2), "diffs.list", json!({}));
    let diffs = diffs_resp["result"].as_array().expect("diffs array");
    assert_eq!(diffs.len(), 1);
    assert_eq!(diffs[0]["new_path"], "sample.rs");
    assert!(
        !diffs
            .iter()
            .any(|d| d["new_path"].as_str().unwrap_or_default().contains(".agent-feedback")),
        "diffs.list must exclude .agent-feedback/: {diffs:?}"
    );

    // Upload sample.png crop via `blobs.upload` -> get BlobRef.
    let sample_png = fs::read(ws.path().join("sample.png")).unwrap();
    let upload_resp = rpc.request(
        json!(3),
        "blobs.upload",
        json!({ "base64": BASE64_STANDARD.encode(&sample_png) }),
    );
    assert!(
        upload_resp.get("error").is_none(),
        "blobs.upload failed: {upload_resp}"
    );
    let uploaded: BlobUploadResponse =
        serde_json::from_value(upload_resp["result"].clone()).unwrap();
    assert_eq!(uploaded.blob.media_type, "image/png");

    // Create a SpatialRegion comment on sample.pdf (page 1 matching sample.synctex.gz) + snapshot BlobRef.
    let pdf_create_resp = rpc.request(
        json!(4),
        "feedback.create",
        json!({
            "anchor": ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("sample.pdf").unwrap(),
                    media_type: MediaType::Pdf,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::SpatialRegion {
                    page: Some(1),
                    diff_side: None,
                    geometry: Geometry2D::Rect {
                        x: 160.0 / 612.0,
                        y: 360.0 / 792.0,
                        w: 200.0 / 612.0,
                        h: 60.0 / 792.0,
                    },
                    viewport: ViewportInfo {
                        width: 612.0,
                        height: 792.0,
                        rotation_deg: 0,
                        view_box: None,
                    },
                    snapshot: Some(uploaded.blob),
                    context_snapshot: None,
                    nearby_text: Some("Throughput Bar Chart Placeholder".to_string()),
                    outline_path: vec!["1.1 Methodology".to_string()],
                },
            },
            "body": "Label the y-axis units on the throughput figure",
            "author": "user",
        }),
    );
    assert!(
        pdf_create_resp.get("error").is_none(),
        "PDF feedback.create failed: {pdf_create_resp}"
    );
    let pdf_detail: FeedbackDetail =
        serde_json::from_value(pdf_create_resp["result"].clone()).unwrap();
    let pdf_id = pdf_detail.item.id;
    assert!(
        pdf_detail.item.source_hints.iter().any(|h| {
            h.path.as_str() == "sample.tex"
                && h.confidence == SourceConfidence::Deterministic
                && h.resolver == "synctex"
                && h.lines == LineSpan::new(24, 24)
        }),
        "expected deterministic SyncTeX hint to sample.tex:24, got {:?}",
        pdf_detail.item.source_hints
    );

    // Create a TextRange comment on sample.rs lines 7..=12 via `feedback.create`.
    let rs_create_resp = rpc.request(
        json!(5),
        "feedback.create",
        json!({
            "anchor": ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("sample.rs").unwrap(),
                    media_type: MediaType::Text,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::TextRange {
                    lines: LineSpan::new(7, 12),
                    quote: TextQuote {
                        exact: String::new(),
                        prefix: String::new(),
                        suffix: String::new(),
                    },
                    heading_or_symbol_path: vec!["ViewportRect".to_string()],
                },
            },
            "body": "Derive Copy on ViewportRect",
            "author": "user",
        }),
    );
    assert!(
        rs_create_resp.get("error").is_none(),
        "sample.rs feedback.create failed: {rs_create_resp}"
    );
    let rs_detail: FeedbackDetail =
        serde_json::from_value(rs_create_resp["result"].clone()).unwrap();
    let rs_id = rs_detail.item.id;

    // Confirm `diffs.list` still excludes `.agent-feedback/` after threads + blobs are written.
    let diffs_after_resp = rpc.request(json!(6), "diffs.list", json!({}));
    let diffs_after = diffs_after_resp["result"].as_array().unwrap();
    assert_eq!(diffs_after.len(), 1);
    assert_eq!(diffs_after[0]["new_path"], "sample.rs");

    // 3. Spawn `agent-feedback --workspace <ws> mcp` with piped stdin/stdout.
    let mcp_log = ws.path().join(".agent-feedback/mcp-e2e.log");
    let mut mcp = JsonLineProcess::spawn(
        ws.path(),
        &["mcp", "--log-file", mcp_log.to_str().unwrap()],
    );

    let init_resp = mcp.request_optional_params(
        json!(1),
        "initialize",
        Some(json!({
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": { "name": "e2e-agent", "version": "0.1.0" }
        })),
    );
    assert!(init_resp.get("error").is_none(), "MCP init failed: {init_resp}");
    mcp.notify("notifications/initialized", None);

    // Call `list_feedback` -> counts.open == 2, best_source_hint on PDF -> sample.tex, zero base64.
    let mcp_list_resp = mcp.request_optional_params(
        json!(2),
        "tools/call",
        Some(json!({ "name": "list_feedback", "arguments": {} })),
    );
    assert!(mcp_list_resp.get("error").is_none(), "{mcp_list_resp}");
    let list_text = mcp_list_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("list_feedback text JSON");
    assert!(!list_text.contains("iVBORw0KGgo"), "base64 leaked into list summary");
    let parsed_list: ListFeedbackResponse = serde_json::from_str(list_text).unwrap();
    assert_eq!(parsed_list.counts.open, 2);
    assert_eq!(parsed_list.counts.resolved, 0);
    let pdf_summary = parsed_list
        .items
        .iter()
        .find(|s| s.id == pdf_id)
        .expect("PDF summary");
    let best_hint = pdf_summary
        .best_source_hint
        .as_ref()
        .expect("PDF best_source_hint");
    assert_eq!(best_hint.path.as_str(), "sample.tex");
    assert_eq!(best_hint.confidence, SourceConfidence::Deterministic);

    // Call `get_feedback` on PDF comment -> BOTH TextContent JSON AND ImageContent (`image/png`).
    let mcp_get_pdf = mcp.request_optional_params(
        json!(3),
        "tools/call",
        Some(json!({
            "name": "get_feedback",
            "arguments": { "id": pdf_id.short_id() }
        })),
    );
    let pdf_content = mcp_get_pdf["result"]["content"].as_array().unwrap();
    assert_eq!(pdf_content[0]["type"], "text");
    let fetched_pdf: FeedbackDetail =
        serde_json::from_str(pdf_content[0]["text"].as_str().unwrap()).unwrap();
    let img_block = pdf_content
        .iter()
        .find(|c| c["type"] == "image")
        .expect("expected inline ImageContent in get_feedback response");
    assert_eq!(img_block["mimeType"], "image/png");
    let decoded_img = BASE64_STANDARD
        .decode(img_block["data"].as_str().unwrap())
        .unwrap();
    assert_eq!(decoded_img, sample_png);

    // Insert 5 lines at top of sample.rs -> call `get_feedback` on sample.rs comment -> shifted!
    let shifted_rs = format!("// line 1\n// line 2\n// line 3\n// line 4\n// line 5\n{modified_rs}");
    fs::write(ws.path().join("sample.rs"), &shifted_rs).unwrap();

    let mcp_get_rs = mcp.request_optional_params(
        json!(4),
        "tools/call",
        Some(json!({
            "name": "get_feedback",
            "arguments": { "id": rs_id.to_string() }
        })),
    );
    let rs_content = mcp_get_rs["result"]["content"].as_array().unwrap();
    let fetched_rs_json: Value =
        serde_json::from_str(rs_content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(fetched_rs_json["resolution"]["status"]["kind"], "shifted");
    let fetched_rs: FeedbackDetail = serde_json::from_value(fetched_rs_json).unwrap();
    let resolved_selector = fetched_rs.resolution.unwrap().resolved_selector.unwrap();
    match resolved_selector {
        AnchorSelector::TextRange { lines, .. } => assert_eq!(lines, LineSpan::new(12, 17)),
        other => panic!("expected shifted TextRange, got {other:?}"),
    }

    // Resolve both comments via MCP `resolve_feedback` with agent fix notes.
    let resolve_pdf_resp = mcp.request_optional_params(
        json!(5),
        "tools/call",
        Some(json!({
            "name": "resolve_feedback",
            "arguments": {
                "id": pdf_id.to_string(),
                "reply": "Added req/s y-axis label in sample.tex figure caption",
                "expected_etag": fetched_pdf.etag,
            }
        })),
    );
    assert_ne!(resolve_pdf_resp["result"]["isError"], Value::Bool(true));

    let resolve_rs_resp = mcp.request_optional_params(
        json!(6),
        "tools/call",
        Some(json!({
            "name": "resolve_feedback",
            "arguments": {
                "id": rs_id.to_string(),
                "reply": "Added Copy derive to ViewportRect",
                "expected_etag": fetched_rs.etag,
            }
        })),
    );
    assert_ne!(resolve_rs_resp["result"]["isError"], Value::Bool(true));

    // Verify stdio-rpc receives live `host.event` (`store.updated`) notifications for both resolves.
    for expected_id in [pdf_id, rs_id] {
        let id_str = expected_id.to_string();
        let ev = rpc.wait_for_matching_event(Duration::from_secs(5), |msg| {
            msg.get("method").and_then(Value::as_str) == Some("host.event")
                && msg["params"]["event"] == "store.updated"
                && msg["params"]["thread_id"] == id_str
                && msg["params"]["action"] == "updated"
        });
        assert_eq!(ev["params"]["event"], "store.updated");
    }

    // Verify MCP counts.resolved == 2 and counts.open == 0.
    let final_list_resp = mcp.request_optional_params(
        json!(7),
        "tools/call",
        Some(json!({
            "name": "list_feedback",
            "arguments": { "status": ["open", "resolved"] }
        })),
    );
    let final_list: ListFeedbackResponse = serde_json::from_str(
        final_list_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(final_list.counts.open, 0);
    assert_eq!(final_list.counts.resolved, 2);
    assert_eq!(final_list.counts.total, 2);
    assert!(final_list
        .items
        .iter()
        .all(|item| item.status == FeedbackStatus::Resolved));

    mcp.shutdown_cleanly();
    rpc.shutdown_cleanly();

    // 4. Run `agent-feedback --workspace <ws> init-skill --target antigravity --json`.
    let bin = assert_cmd::cargo::cargo_bin("agent-feedback");
    let skill_out = Command::new(bin)
        .env(
            "AGENT_FEEDBACK_DATA_DIR",
            std::env::temp_dir().join("agent-feedback-test-data"),
        )
        .arg("--workspace")
        .arg(ws.path())
        .args(["init-skill", "--target", "antigravity", "--json"])
        .output()
        .expect("run init-skill");
    assert_eq!(skill_out.status.code(), Some(0));
    let skill_json: Value = serde_json::from_slice(&skill_out.stdout).unwrap();
    assert_eq!(skill_json["target"], "antigravity");

    let skill_path = ws.path().join(".agent/skills/agent-feedback/SKILL.md");
    assert!(skill_path.is_file(), "expected SKILL.md at {:?}", skill_path);
    let skill_md = fs::read_to_string(&skill_path).unwrap();
    assert!(skill_md.contains("list_feedback"));
    assert!(skill_md.contains("get_feedback"));
    assert!(skill_md.contains("resolve_feedback"));
}
