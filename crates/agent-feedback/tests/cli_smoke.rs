use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Output, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use assert_cmd::Command;
use feedback_domain::{
    FeedbackDetail, FeedbackStatus, ListFeedbackResponse, SelectorKind, Sha256Hex, ThreadOrigin,
};
use feedback_store::{DiskFeedbackStore, FeedbackStore, StoreLayout};
use pretty_assertions::assert_eq;
use serde_json::{json, Value};
use tempfile::TempDir;

fn fixture_path(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/artifacts")
        .join(name)
}

fn setup_workspace() -> TempDir {
    let ws = TempDir::new().expect("create temp workspace");
    fs::copy(fixture_path("sample.rs"), ws.path().join("sample.rs")).expect("copy sample.rs");
    fs::copy(fixture_path("sample.md"), ws.path().join("sample.md")).expect("copy sample.md");
    ws
}

fn test_data_dir() -> PathBuf {
    std::env::temp_dir().join("agent-feedback-test-data")
}

fn cli(ws: &Path) -> Command {
    let mut cmd = Command::cargo_bin("agent-feedback").expect("locate agent-feedback binary");
    cmd.env("AGENT_FEEDBACK_DATA_DIR", test_data_dir())
        .arg("--workspace")
        .arg(ws);
    cmd
}

fn store_layout(ws: &Path) -> StoreLayout {
    StoreLayout::for_workspace(&test_data_dir(), &fs::canonicalize(ws).unwrap())
}

fn parse_stdout_json<T: serde::de::DeserializeOwned>(output: &Output) -> T {
    let stdout = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str(&stdout).unwrap_or_else(|err| {
        panic!(
            "failed parsing stdout JSON: {err}\nstdout:\n{stdout}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

fn parse_stderr_error(output: &Output) -> Value {
    let stderr = String::from_utf8_lossy(&output.stderr);
    serde_json::from_str(&stderr).unwrap_or_else(|err| {
        panic!(
            "failed parsing stderr error JSON: {err}\nstderr:\n{stderr}\nstdout:\n{}",
            String::from_utf8_lossy(&output.stdout)
        )
    })
}

#[test]
fn cli_full_two_state_lifecycle_gc_and_exit_codes() {
    let ws = setup_workspace();

    // 2. create on sample.rs lines 5-10 -> exit 0, open, auto-populated quote.exact
    let create_rs = cli(ws.path())
        .args([
            "create",
            "--file",
            "sample.rs",
            "--lines",
            "5-10",
            "--message",
            "Refactor struct",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(create_rs.status.code(), Some(0));
    let rs_detail: FeedbackDetail = parse_stdout_json(&create_rs);
    let rs_short_id = rs_detail.item.id.short_id();
    let stale_etag = rs_detail.etag.clone();
    assert_eq!(rs_detail.item.status, FeedbackStatus::Open);
    assert_eq!(rs_detail.item.anchor.selector.kind(), SelectorKind::TextRange);
    let quote = rs_detail.item.anchor.selector.quote().expect("TextRange quote");
    assert!(
        quote.exact.contains("pub struct ViewportRect"),
        "expected auto-populated quote.exact, got {:?}",
        quote.exact
    );

    // 3. create on sample.md lines 1-3 -> exit 0
    let create_md = cli(ws.path())
        .args([
            "create",
            "--file",
            "sample.md",
            "--lines",
            "1-3",
            "--message",
            "Expand overview",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(create_md.status.code(), Some(0));
    let md_detail: FeedbackDetail = parse_stdout_json(&create_md);
    let md_short_id = md_detail.item.id.short_id();

    // 4. list --json -> exit 0, counts.open == 2
    let list_out = cli(ws.path()).args(["list", "--json"]).output().unwrap();
    assert_eq!(list_out.status.code(), Some(0));
    let list: ListFeedbackResponse = parse_stdout_json(&list_out);
    assert_eq!(list.counts.open, 2);
    assert_eq!(list.counts.resolved, 0);
    assert_eq!(list.counts.total, 2);
    assert_eq!(list.total_matched, 2);

    // 5. reply as agent -> stays open, 2 comments
    let reply_out = cli(ws.path())
        .args([
            "reply",
            &rs_short_id,
            "--as",
            "agent",
            "--message",
            "Checking field groupings",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(reply_out.status.code(), Some(0));
    let replied: FeedbackDetail = parse_stdout_json(&reply_out);
    assert_eq!(replied.item.status, FeedbackStatus::Open);
    assert_eq!(replied.item.comments.len(), 2);

    // 6. resolve with --reply and --as agent -> exit 0, status resolved, 3 comments
    let resolve_out = cli(ws.path())
        .args([
            "resolve",
            &rs_short_id,
            "--reply",
            "Refactored ViewportRect fields",
            "--as",
            "agent",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(resolve_out.status.code(), Some(0));
    let resolved: FeedbackDetail = parse_stdout_json(&resolve_out);
    assert_eq!(resolved.item.status, FeedbackStatus::Resolved);
    assert_eq!(resolved.item.comments.len(), 3);

    // 7. resolve with stale etag -> exit 4 (etag conflict!)
    let stale_out = cli(ws.path())
        .args([
            "resolve",
            &rs_short_id,
            "--expected-etag",
            stale_etag.as_str(),
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(stale_out.status.code(), Some(4));
    let stale_err = parse_stderr_error(&stale_out);
    assert_eq!(stale_err["error"]["code"], "etag_conflict");
    assert_eq!(stale_err["error"]["exit_code"], 4);

    // 8. user reply on resolved automatically reopens to open!
    let user_reopen = cli(ws.path())
        .args([
            "reply",
            &rs_short_id,
            "--message",
            "Please add a doc comment too",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(user_reopen.status.code(), Some(0));
    let reopened_by_reply: FeedbackDetail = parse_stdout_json(&user_reopen);
    assert_eq!(reopened_by_reply.item.status, FeedbackStatus::Open);

    // 9. user resolve without reply -> resolved, then explicit reopen -> open
    let user_resolve = cli(ws.path())
        .args(["resolve", &rs_short_id, "--json"])
        .output()
        .unwrap();
    assert_eq!(user_resolve.status.code(), Some(0));
    let resolved_again: FeedbackDetail = parse_stdout_json(&user_resolve);
    assert_eq!(resolved_again.item.status, FeedbackStatus::Resolved);

    let reopen_out = cli(ws.path())
        .args([
            "reopen",
            &rs_short_id,
            "--reply",
            "Check docs too",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(reopen_out.status.code(), Some(0));
    let reopened: FeedbackDetail = parse_stdout_json(&reopen_out);
    assert_eq!(reopened.item.status, FeedbackStatus::Open);

    // Resolve sample.md thread too
    let resolve_md = cli(ws.path())
        .args([
            "resolve",
            &md_short_id,
            "--reply",
            "Expanded overview",
            "--as",
            "agent",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(resolve_md.status.code(), Some(0));

    // 10. delete physically removes thread JSON from disk -> get returns exit 3
    let rs_thread_path = store_layout(ws.path()).thread_path(rs_detail.item.id);
    assert!(rs_thread_path.exists());

    let del_out = cli(ws.path())
        .args(["delete", &rs_short_id, "--json"])
        .output()
        .unwrap();
    assert_eq!(del_out.status.code(), Some(0));
    assert!(!rs_thread_path.exists());

    let get_deleted = cli(ws.path())
        .args(["get", &rs_short_id, "--json"])
        .output()
        .unwrap();
    assert_eq!(get_deleted.status.code(), Some(3));

    // 11. get 00000000 --json -> exit 3 (not_found)
    let missing_out = cli(ws.path())
        .args(["get", "00000000", "--json"])
        .output()
        .unwrap();
    assert_eq!(missing_out.status.code(), Some(3));
    let missing_err = parse_stderr_error(&missing_out);
    assert_eq!(missing_err["error"]["code"], "not_found");
    assert_eq!(missing_err["error"]["exit_code"], 3);

    // 12. gc removes unreferenced blob files older than its grace period
    let orphan_sha = Sha256Hex::hash_bytes(b"orphan-blob");
    let orphan_path = store_layout(ws.path()).blob_path(&orphan_sha);
    fs::create_dir_all(orphan_path.parent().unwrap()).unwrap();
    fs::write(&orphan_path, b"not-referenced").unwrap();
    fs::File::options()
        .write(true)
        .open(&orphan_path)
        .unwrap()
        .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(24 * 3600))
        .unwrap();

    let gc_out = cli(ws.path()).args(["gc", "--json"]).output().unwrap();
    assert_eq!(gc_out.status.code(), Some(0));
    let gc_json: Value = parse_stdout_json(&gc_out);
    assert_eq!(gc_json["removed_blobs"], 1);
    assert!(!orphan_path.exists());

    // 13. doctor --json -> exit 0
    let doctor_out = cli(ws.path()).args(["doctor", "--json"]).output().unwrap();
    assert_eq!(doctor_out.status.code(), Some(0));
    let doctor_json: Value = parse_stdout_json(&doctor_out);
    assert_eq!(doctor_json["active_threads"], 1);
}

#[test]
fn cli_validation_path_escape_placeholders_and_workspace_discovery() {
    let ws = setup_workspace();
    let sub = ws.path().join("nested/dir");
    fs::create_dir_all(&sub).unwrap();

    cli(ws.path())
        .args(["create", "--file", "sample.rs", "--message", "First", "--quiet"])
        .assert()
        .success();

    // Auto-discover the workspace root, which has comments, from a nested subdirectory
    let mut create_whole = Command::cargo_bin("agent-feedback").unwrap();
    let whole_out = create_whole
        .env(
            "AGENT_FEEDBACK_DATA_DIR",
            std::env::temp_dir().join("agent-feedback-test-data"),
        )
        .current_dir(&sub)
        .args([
            "create",
            "--file",
            "sample.md",
            "--message",
            "Whole-file review",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(whole_out.status.code(), Some(0));
    let detail: FeedbackDetail = parse_stdout_json(&whole_out);
    assert_eq!(
        detail.item.anchor.selector.kind(),
        SelectorKind::WholeArtifact
    );

    // Human-readable output checks
    let list_human = cli(ws.path()).args(["list"]).output().unwrap();
    assert_eq!(list_human.status.code(), Some(0));
    let list_text = String::from_utf8_lossy(&list_human.stdout);
    assert!(list_text.contains(&detail.item.id.short_id()));
    assert!(list_text.contains("sample.md"));

    let get_human = cli(ws.path())
        .args(["get", &detail.item.id.short_id()])
        .output()
        .unwrap();
    assert_eq!(get_human.status.code(), Some(0));
    let get_text = String::from_utf8_lossy(&get_human.stdout);
    assert!(get_text.contains("Whole-file review"));

    // Path traversal -> exit 2
    let escape_out = cli(ws.path())
        .args([
            "create",
            "--file",
            "../outside.txt",
            "--message",
            "Should fail",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(escape_out.status.code(), Some(2));
    let escape_err = parse_stderr_error(&escape_out);
    assert_eq!(escape_err["error"]["exit_code"], 2);

    // Invalid --lines range -> exit 2
    let bad_lines = cli(ws.path())
        .args([
            "create",
            "--file",
            "sample.rs",
            "--lines",
            "10-5",
            "--message",
            "Inverted range",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(bad_lines.status.code(), Some(2));

    // `init-skill` writes target SKILL.md and guards overwrite unless `--force` is given
    let skill_out = cli(ws.path())
        .args(["init-skill", "--target", "antigravity", "--json"])
        .output()
        .unwrap();
    assert_eq!(skill_out.status.code(), Some(0));
    let skill_json = parse_stdout_json::<Value>(&skill_out);
    assert_eq!(skill_json["target"], "antigravity");
    assert!(ws
        .path()
        .join(".agent/skills/agent-feedback/SKILL.md")
        .is_file());

    let skill_dup = cli(ws.path())
        .args(["init-skill", "--target", "antigravity", "--json"])
        .output()
        .unwrap();
    assert_eq!(skill_dup.status.code(), Some(2));

    let skill_force = cli(ws.path())
        .args(["init-skill", "--target", "antigravity", "--force", "--json"])
        .output()
        .unwrap();
    assert_eq!(skill_force.status.code(), Some(0));

    // `mcp` completes handshake over stdio and exits cleanly with 0 on EOF stdin
    let bin = assert_cmd::cargo::cargo_bin("agent-feedback");
    let mut mcp_child = std::process::Command::new(bin)
        .env(
            "AGENT_FEEDBACK_DATA_DIR",
            std::env::temp_dir().join("agent-feedback-test-data"),
        )
        .arg("--workspace")
        .arg(ws.path())
        .arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn agent-feedback mcp");

    {
        let mut mcp_in = mcp_child.stdin.take().expect("mcp stdin");
        let init_msg = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "cli-smoke", "version": "0.1.0" }
            }
        }))
        .unwrap();
        let inited_msg = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))
        .unwrap();
        writeln!(mcp_in, "{init_msg}").unwrap();
        writeln!(mcp_in, "{inited_msg}").unwrap();
        mcp_in.flush().unwrap();
    }

    let mcp_out = mcp_child.wait_with_output().expect("wait mcp output");
    assert_eq!(mcp_out.status.code(), Some(0));
    let mcp_stdout = String::from_utf8_lossy(&mcp_out.stdout);
    let first_line = mcp_stdout.lines().next().expect("initialize response line");
    let init_resp: Value = serde_json::from_str(first_line).expect("valid MCP JSON-RPC line");
    assert_eq!(init_resp["id"], 1);
    assert_eq!(init_resp["result"]["serverInfo"]["name"], "agent-feedback");
}

#[test]
fn cli_stdio_rpc_serves_ndjson_and_exits_cleanly_on_eof() {
    let ws = setup_workspace();
    let bin = assert_cmd::cargo::cargo_bin("agent-feedback");
    let mut child = std::process::Command::new(bin)
        .env(
            "AGENT_FEEDBACK_DATA_DIR",
            std::env::temp_dir().join("agent-feedback-test-data"),
        )
        .arg("--workspace")
        .arg(ws.path())
        .args(["serve", "--stdio-rpc"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn serve --stdio-rpc");

    let mut stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");
    let mut reader = BufReader::new(stdout);

    let req1 = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "server.info",
        "params": {}
    }))
    .unwrap();
    writeln!(stdin, "{req1}").unwrap();
    stdin.flush().unwrap();

    let mut line1 = String::new();
    reader.read_line(&mut line1).unwrap();
    let resp1: Value = serde_json::from_str(&line1).unwrap();
    assert_eq!(resp1["id"], 1);
    assert_eq!(resp1["result"]["capabilities"]["supportsBlobUpload"], true);

    let req2 = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "feedback.list",
        "params": {}
    }))
    .unwrap();
    writeln!(stdin, "{req2}").unwrap();
    stdin.flush().unwrap();

    let mut line2 = String::new();
    reader.read_line(&mut line2).unwrap();
    let resp2: Value = serde_json::from_str(&line2).unwrap();
    assert_eq!(resp2["id"], 2);
    assert_eq!(resp2["result"]["counts"]["total"], 0);

    // Close stdin -> clean exit 0
    drop(stdin);
    let status = child.wait().unwrap();
    assert_eq!(status.code(), Some(0));
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn spawn_and_read_banner(ws: &Path, args: &[&str]) -> Value {
    let bin = assert_cmd::cargo::cargo_bin("agent-feedback");
    let mut cmd = std::process::Command::new(bin);
    cmd.env(
        "AGENT_FEEDBACK_DATA_DIR",
        std::env::temp_dir().join("agent-feedback-test-data"),
    )
    .arg("--workspace")
    .arg(ws)
    .args(args)
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let mut guard = ChildGuard(cmd.spawn().expect("spawn agent-feedback server"));
    let stdout = guard.0.stdout.take().expect("capture stdout");

    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            let chunk = std::mem::take(&mut line);
            if tx.send(chunk).is_err() {
                break;
            }
        }
    });

    let mut buf = String::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let line = rx
            .recv_timeout(remaining)
            .expect("timed out waiting for server JSON banner on stdout");
        buf.push_str(&line);
        if let Ok(val) = serde_json::from_str::<Value>(&buf) {
            return val;
        }
    }
}

#[test]
fn cli_open_and_serve_emit_viewer_url_json_banners() {
    let ws = setup_workspace();

    // Traversal target on `open` fails fast with exit 2
    let bad_open = cli(ws.path())
        .args(["open", "../outside.rs", "--no-browser", "--json"])
        .output()
        .unwrap();
    assert_eq!(bad_open.status.code(), Some(2));

    let open_banner = spawn_and_read_banner(
        ws.path(),
        &["open", "./sample.rs", "--no-browser", "--json"],
    );
    let open_url = open_banner["url"].as_str().unwrap();
    assert!(open_url.starts_with("http://127.0.0.1:"));
    assert!(open_url.contains("/#token="));
    assert!(open_url.contains("&target=sample.rs"));
    assert_eq!(open_banner["initial_target"], "sample.rs");
    assert_eq!(open_banner["session_token"].as_str().unwrap().len(), 64);

    let serve_banner = spawn_and_read_banner(
        ws.path(),
        &["serve", "--http", "127.0.0.1:0", "--token", "test-secret", "--json"],
    );
    assert_eq!(serve_banner["session_token"], "test-secret");
    assert!(serve_banner["url"]
        .as_str()
        .unwrap()
        .contains("/#token=test-secret"));
}

#[test]
fn human_output_escapes_terminal_control_characters() {
    let ws = setup_workspace();
    cli(ws.path())
        .args([
            "create",
            "--file",
            "sample.rs",
            "--message",
            "alert \u{1b}]0;pwned\u{7} \u{9b}2J",
        ])
        .assert()
        .success();
    let out = cli(ws.path()).arg("list").output().unwrap();
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(
        !stdout.chars().any(|c| c.is_control() && c != '\n' && c != '\r'),
        "{stdout:?}"
    );
    assert!(stdout.contains(r"\u{1b}"), "{stdout:?}");
}

#[test]
fn incoming_threads_are_listed_on_request_and_kept_by_pdf() {
    let ws = setup_workspace();
    fs::copy(fixture_path("sample.pdf"), ws.path().join("paper.pdf")).unwrap();
    let created: FeedbackDetail = parse_stdout_json(
        &cli(ws.path())
            .args(["create", "--file", "paper.pdf", "--message", "Annotation", "--json"])
            .output()
            .unwrap(),
    );
    // As if imported from an annotation in `paper.pdf`.
    DiskFeedbackStore::new(store_layout(ws.path()).root())
        .mutate_thread(created.item.id, None, &mut |item| {
            item.origin = ThreadOrigin::PdfAnnotation { author: None };
            item.incoming = true;
            Ok(())
        })
        .unwrap();

    let listed: ListFeedbackResponse =
        parse_stdout_json(&cli(ws.path()).args(["list", "--json"]).output().unwrap());
    assert!(listed.items.is_empty());
    assert_eq!(listed.counts.incoming, 1);
    let human = cli(ws.path()).args(["list", "--incoming"]).output().unwrap();
    assert!(String::from_utf8_lossy(&human.stdout).contains("[incoming, pdf_annotation]"));

    cli(ws.path())
        .args(["adopt", "--from", "paper.pdf"])
        .assert()
        .success();
    let listed: ListFeedbackResponse =
        parse_stdout_json(&cli(ws.path()).args(["list", "--json"]).output().unwrap());
    assert_eq!(listed.items.len(), 1);
    assert!(!listed.items[0].incoming);
}

#[test]
fn thread_commands_do_not_reach_incoming_threads() {
    let ws = setup_workspace();
    fs::copy(fixture_path("sample.pdf"), ws.path().join("paper.pdf")).unwrap();
    let created: FeedbackDetail = parse_stdout_json(
        &cli(ws.path())
            .args(["create", "--file", "paper.pdf", "--message", "Annotation", "--json"])
            .output()
            .unwrap(),
    );
    let incoming = DiskFeedbackStore::new(store_layout(ws.path()).root())
        .mutate_thread(created.item.id, None, &mut |item| {
            item.origin = ThreadOrigin::PdfAnnotation { author: None };
            item.incoming = true;
            Ok(())
        })
        .unwrap();
    let id = created.item.id.to_string();

    cli(ws.path()).args(["get", &id]).assert().code(3);
    cli(ws.path())
        .args(["resolve", &id, "--as", "agent", "--expected-etag", created.etag.as_str()])
        .assert()
        .code(3);
    let after = DiskFeedbackStore::new(store_layout(ws.path()).root())
        .get(created.item.id)
        .unwrap();
    assert_eq!(after.etag, incoming.etag);
}