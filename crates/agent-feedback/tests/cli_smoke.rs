use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Output, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use assert_cmd::Command;
use feedback_domain::{
    BulkResolveResponse, FeedbackDetail, FeedbackStatus, ListFeedbackResponse, SelectorKind,
    Severity,
};
use pretty_assertions::assert_eq;
use serde_json::Value;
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

fn cli(ws: &Path) -> Command {
    let mut cmd = Command::cargo_bin("agent-feedback").expect("locate agent-feedback binary");
    cmd.arg("--workspace").arg(ws);
    cmd
}

fn parse_stdout_json<T: serde::de::DeserializeOwned>(output: &Output) -> T {
    let stdout = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str(&stdout).unwrap_or_else(|err| {
        panic!("failed parsing stdout JSON: {err}\nstdout:\n{stdout}\nstderr:\n{}", String::from_utf8_lossy(&output.stderr))
    })
}

fn parse_stderr_error(output: &Output) -> Value {
    let stderr = String::from_utf8_lossy(&output.stderr);
    serde_json::from_str(&stderr).unwrap_or_else(|err| {
        panic!("failed parsing stderr error JSON: {err}\nstderr:\n{stderr}\nstdout:\n{}", String::from_utf8_lossy(&output.stdout))
    })
}

#[test]
fn cli_full_milestone1_review_workflow_and_exit_codes() {
    let ws = setup_workspace();

    // 1. init --json -> exit 0
    let init_out = cli(ws.path()).args(["init", "--json"]).output().unwrap();
    assert_eq!(init_out.status.code(), Some(0));
    let init_json: Value = parse_stdout_json(&init_out);
    assert_eq!(init_json["config"]["schema_version"], 1);
    assert!(ws.path().join(".agent-feedback/threads").is_dir());

    // 2. create on sample.rs lines 5-10 -> exit 0, auto-populated quote.exact & short_id
    let create_rs = cli(ws.path())
        .args([
            "create",
            "--file",
            "sample.rs",
            "--lines",
            "5-10",
            "--message",
            "Refactor struct",
            "--severity",
            "major",
            "--tag",
            "refactor,api",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(create_rs.status.code(), Some(0));
    let rs_detail: FeedbackDetail = parse_stdout_json(&create_rs);
    let rs_short_id = rs_detail.item.id.short_id();
    let stale_etag = rs_detail.etag.clone();
    assert_eq!(rs_detail.item.status, FeedbackStatus::Open);
    assert_eq!(rs_detail.item.severity, Some(Severity::Major));
    assert_eq!(rs_detail.item.anchor.selector.kind(), SelectorKind::TextRange);
    let quote = rs_detail.item.anchor.selector.quote().expect("TextRange quote");
    assert!(
        quote.exact.contains("pub struct ViewportRect"),
        "expected auto-populated quote.exact, got {:?}",
        quote.exact
    );
    assert!(rs_detail.item.tags.contains("refactor"));
    assert!(rs_detail.item.tags.contains("api"));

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
    assert_eq!(list.counts.total, 2);
    assert_eq!(list.total_matched, 2);

    // 5. resolve <short_id> --as agent --json -> exit 5 (agent cannot self-resolve!)
    let agent_resolve = cli(ws.path())
        .args(["resolve", &rs_short_id, "--as", "agent", "--json"])
        .output()
        .unwrap();
    assert_eq!(agent_resolve.status.code(), Some(5));
    let agent_resolve_err = parse_stderr_error(&agent_resolve);
    assert_eq!(agent_resolve_err["error"]["code"], "unauthorized_actor");
    assert_eq!(agent_resolve_err["error"]["exit_code"], 5);

    // 6. reply --needs-clarification defaults to agent -> status becomes needs_clarification,
    //    then human reply returns status to open
    let clar_out = cli(ws.path())
        .args([
            "reply",
            &rs_short_id,
            "--message",
            "Which fields should be grouped?",
            "--needs-clarification",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(clar_out.status.code(), Some(0));
    let clar_detail: FeedbackDetail = parse_stdout_json(&clar_out);
    assert_eq!(clar_detail.item.status, FeedbackStatus::NeedsClarification);

    let human_reply = cli(ws.path())
        .args([
            "reply",
            &rs_short_id,
            "--message",
            "Group x/y and width/height into Point/Size.",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(human_reply.status.code(), Some(0));
    let replied_detail: FeedbackDetail = parse_stdout_json(&human_reply);
    assert_eq!(replied_detail.item.status, FeedbackStatus::Open);

    // 7. address <short_id> --summary "Refactored struct fields" --file-touched sample.rs --json -> exit 0, status addressed
    let addr_out = cli(ws.path())
        .args([
            "address",
            &rs_short_id,
            "--summary",
            "Refactored struct fields",
            "--file-touched",
            "sample.rs",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(addr_out.status.code(), Some(0));
    let addr_detail: FeedbackDetail = parse_stdout_json(&addr_out);
    assert_eq!(addr_detail.item.status, FeedbackStatus::Addressed);
    assert_eq!(
        addr_detail
            .item
            .addressed
            .as_ref()
            .unwrap()
            .files_touched
            .len(),
        1
    );

    // 8. address with stale etag -> exit 4 (etag conflict!)
    let stale_out = cli(ws.path())
        .args([
            "address",
            &rs_short_id,
            "--summary",
            "Stale",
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

    // 9. resolve <short_id> --json -> exit 0, status resolved
    let resolve_out = cli(ws.path())
        .args(["resolve", &rs_short_id, "--json"])
        .output()
        .unwrap();
    assert_eq!(resolve_out.status.code(), Some(0));
    let resolved_detail: FeedbackDetail = parse_stdout_json(&resolve_out);
    assert_eq!(resolved_detail.item.status, FeedbackStatus::Resolved);

    // 10. reopen -> address md -> bulk-resolve -> delete -> get returns exit 3
    let reopen_out = cli(ws.path())
        .args(["reopen", &rs_short_id, "--reason", "Check docs too", "--json"])
        .output()
        .unwrap();
    assert_eq!(reopen_out.status.code(), Some(0));
    let reopened: FeedbackDetail = parse_stdout_json(&reopen_out);
    assert_eq!(reopened.item.status, FeedbackStatus::Open);

    let addr_md = cli(ws.path())
        .args([
            "address",
            &md_short_id,
            "--summary",
            "Expanded overview",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(addr_md.status.code(), Some(0));

    let bulk_out = cli(ws.path())
        .args(["bulk-resolve", "--json"])
        .output()
        .unwrap();
    assert_eq!(bulk_out.status.code(), Some(0));
    let bulk_resp: BulkResolveResponse = parse_stdout_json(&bulk_out);
    assert_eq!(bulk_resp.resolved_count, 1);

    let del_out = cli(ws.path())
        .args(["delete", &rs_short_id, "--json"])
        .output()
        .unwrap();
    assert_eq!(del_out.status.code(), Some(0));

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

    // 12. doctor --json -> exit 0
    let doctor_out = cli(ws.path()).args(["doctor", "--json"]).output().unwrap();
    assert_eq!(doctor_out.status.code(), Some(0));
    let doctor_json: Value = parse_stdout_json(&doctor_out);
    assert_eq!(doctor_json["store_initialized"], true);
    assert_eq!(doctor_json["active_threads"], 1);
    assert_eq!(doctor_json["tombstones"], 1);
}

#[test]
fn cli_validation_path_escape_placeholders_and_workspace_discovery() {
    let ws = setup_workspace();
    let sub = ws.path().join("nested/dir");
    fs::create_dir_all(&sub).unwrap();

    // Initialize in workspace root
    assert_eq!(
        cli(ws.path()).args(["init", "--quiet"]).output().unwrap().status.code(),
        Some(0)
    );

    // Auto-discover workspace root from nested subdirectory without --workspace
    let mut create_whole = Command::cargo_bin("agent-feedback").unwrap();
    let whole_out = create_whole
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
    assert_eq!(detail.item.anchor.selector.kind(), SelectorKind::WholeArtifact);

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

    // Unimplemented Milestone 2-3 placeholder subcommands -> exit 2
    for args in [
        vec!["mcp", "--json"],
        vec!["init-skill", "--json"],
        vec!["export", "--json"],
        vec!["import", "patch.json", "--json"],
        vec!["gc", "--json"],
        vec!["serve", "--stdio-rpc", "--json"],
    ] {
        let out = cli(ws.path()).args(args).output().unwrap();
        assert_eq!(out.status.code(), Some(2));
        let err = parse_stderr_error(&out);
        assert_eq!(err["error"]["code"], "unsupported");
        assert_eq!(err["error"]["exit_code"], 2);
    }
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
    cmd.arg("--workspace")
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
fn cli_open_and_serve_emit_studio_url_json_banners() {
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
