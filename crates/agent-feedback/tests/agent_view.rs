//! What an agent receives for every demo thread, through MCP, the CLI, and the input of the
//! clipboard prompt (`packages/feedback-protocol/src/prompt.golden.test.ts` formats it), against
//! the expectations in `fixtures/golden/`. `AGENT_FEEDBACK_BLESS=1` rewrites them.

mod support;
pub(crate) use support::build;

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Output, Stdio};

use base64::Engine;
use pretty_assertions::assert_eq;
use serde_json::{json, Value};
use support::{assert_golden, Seeded};

fn cli(seeded: &Seeded, args: &[&str]) -> String {
    let out: Output = Command::new(env!("CARGO_BIN_EXE_agent-feedback"))
        .env("AGENT_FEEDBACK_DATA_DIR", seeded.data_dir.path())
        .arg("--workspace")
        .arg(seeded.workspace.path())
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "agent-feedback {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().replace("\r\n", "\n")
}

/// `agent-feedback mcp` spoken to over its stdin and stdout.
struct Mcp {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl Mcp {
    fn start(seeded: &Seeded) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_agent-feedback"))
            .env("AGENT_FEEDBACK_DATA_DIR", seeded.data_dir.path())
            .arg("--workspace")
            .arg(seeded.workspace.path())
            .arg("mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut mcp = Self {
            stdin: child.stdin.take().unwrap(),
            stdout: BufReader::new(child.stdout.take().unwrap()),
            child,
            next_id: 0,
        };
        mcp.request(
            "initialize",
            json!({
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "golden", "version": "0" }
            }),
        );
        mcp.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
        mcp
    }

    fn send(&mut self, msg: &Value) {
        writeln!(self.stdin, "{msg}").unwrap();
        self.stdin.flush().unwrap();
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        loop {
            let mut line = String::new();
            assert!(
                self.stdout.read_line(&mut line).unwrap() > 0,
                "MCP server exited"
            );
            let msg: Value = serde_json::from_str(&line).unwrap();
            if msg["id"] == json!(id) {
                assert!(msg.get("error").is_none(), "{method} failed: {msg}");
                return msg["result"].clone();
            }
        }
    }

    /// The tool's content blocks: text as is, images as their media type and size.
    fn call(&mut self, tool: &str, arguments: Value) -> Vec<String> {
        let result = self.request(
            "tools/call",
            json!({ "name": tool, "arguments": arguments }),
        );
        assert_ne!(result["isError"], json!(true), "{tool} failed: {result}");
        result["content"]
            .as_array()
            .unwrap()
            .iter()
            .map(|block| match block["type"].as_str().unwrap() {
                "text" => block["text"].as_str().unwrap().to_string(),
                "image" => {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(block["data"].as_str().unwrap())
                        .unwrap();
                    let img = image::load_from_memory(&bytes).unwrap();
                    format!(
                        "[image {} {}x{}]",
                        block["mimeType"].as_str().unwrap(),
                        img.width(),
                        img.height()
                    )
                }
                other => panic!("unexpected content block {other}"),
            })
            .collect()
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn pretty(json_text: &str) -> String {
    let value: Value = serde_json::from_str(json_text).unwrap();
    serde_json::to_string_pretty(&value).unwrap() + "\n"
}

/// `01-sample.py-text_range.txt`: number, file and anchor kind of a thread.
fn thread_file_name(n: usize, detail: &Value) -> String {
    let target = &detail["item"]["anchor"]["target"];
    let path = target["path"]
        .as_str()
        .or(target["new_path"].as_str())
        .unwrap();
    let kind = detail["item"]["anchor"]["selector"]["kind"]
        .as_str()
        .unwrap();
    format!("threads/{n:02}-{}-{kind}.txt", path.replace('/', "_"))
}

fn assert_no_incoming(seeded: &Seeded, surface: &str, output: &str) {
    for id in &seeded.incoming {
        assert!(
            !output.contains(&id[..8]),
            "{surface} shows Incoming thread {id}"
        );
    }
    for text in [
        "Could this section open",
        "Which batch sizes",
        "pdf_annotation",
    ] {
        assert!(
            !output.contains(text),
            "{surface} shows Incoming text `{text}`"
        );
    }
}

/// A comment on text that wraps across two lines of a Typst-built PDF, which only the Typst
/// resolver can trace (`sample-typst.pdf` is `typst compile --creation-timestamp 0 sample.typ`).
fn add_typst_comment(seeded: &mut Seeded) {
    use feedback_domain::{
        AnchorSelector, ArtifactAnchor, ArtifactTarget, AuthorKind, CreateFeedbackRequest,
        MediaType, NormRect, PdfPageHighlight, SafeRelativePath, TextQuote, ViewportInfo,
    };

    let dir = seeded.workspace.path().join("typst");
    std::fs::create_dir(&dir).unwrap();
    let fixtures = support::repo_root().join("fixtures/artifacts");
    std::fs::copy(fixtures.join("sample-typst.pdf"), dir.join("sample.pdf")).unwrap();
    std::fs::copy(fixtures.join("sample.typ"), dir.join("sample.typ")).unwrap();
    let letter = ViewportInfo {
        width: 612.0,
        height: 792.0,
        rotation_deg: 0,
        view_box: None,
    };
    // Word boxes from `pdftotext -bbox`, top-left origin in points.
    let rect = |x0: f64, y0: f64, x1: f64, y1: f64| NormRect {
        x: x0 / 612.0,
        y: y0 / 792.0,
        w: (x1 - x0) / 612.0,
        h: (y1 - y0) / 792.0,
    };
    let detail = seeded
        .service()
        .create_feedback(CreateFeedbackRequest {
            anchor: ArtifactAnchor {
                target: ArtifactTarget::WorkspaceFile {
                    path: SafeRelativePath::new("typst/sample.pdf").unwrap(),
                    media_type: MediaType::Pdf,
                    sha256: None,
                    git_head_oid: None,
                },
                selector: AnchorSelector::PdfText {
                    segments: vec![PdfPageHighlight {
                        page: 1,
                        viewport: letter,
                        rects: vec![
                            rect(458.6, 87.6, 537.4, 100.1),
                            rect(72.0, 102.0, 181.4, 114.5),
                        ],
                    }],
                    quote: TextQuote {
                        exact: "Instead of storing\nfragile line offsets alone".to_string(),
                        prefix: String::new(),
                        suffix: String::new(),
                    },
                    outline_path: Vec::new(),
                },
            },
            body: "Say what goes wrong with line offsets.".to_string(),
            author: AuthorKind::User,
            source_hints: Vec::new(),
        })
        .unwrap();
    seeded.visible.push(detail.item.id.to_string());
}

#[test]
fn agent_facing_output_matches_the_golden_corpus() {
    let mut seeded = Seeded::new();
    add_typst_comment(&mut seeded);
    assert_eq!(
        seeded.incoming.len(),
        2,
        "the demo has two Incoming threads"
    );
    let mut mcp = Mcp::start(&seeded);

    let all = json!({ "status": ["open", "resolved"] });
    let mcp_list = mcp.call("list_feedback", all);
    assert_eq!(mcp_list.len(), 1);
    assert_no_incoming(&seeded, "MCP list_feedback", &mcp_list[0]);
    // The CLI also serves the user, so only its counts mention Incoming threads.
    let mut cli_list: Value = serde_json::from_str(&cli(
        &seeded,
        &["list", "--status", "open,resolved", "--json"],
    ))
    .unwrap();
    let mut mcp_list_value: Value = serde_json::from_str(&mcp_list[0]).unwrap();
    assert_eq!(cli_list["counts"]["incoming"], json!(2));
    assert_eq!(mcp_list_value["counts"]["incoming"], json!(0));
    cli_list["counts"]["incoming"] = json!(0);
    mcp_list_value["counts"]["incoming"] = json!(0);
    assert_eq!(
        cli_list, mcp_list_value,
        "CLI list --json and MCP list_feedback differ"
    );
    assert_golden("list-mcp.json", &seeded.normalize(&pretty(&mcp_list[0])));
    let cli_list = cli(&seeded, &["list", "--status", "open,resolved"]);
    assert_no_incoming(&seeded, "CLI list", &cli_list);
    assert_golden("list-cli.txt", &seeded.normalize(&cli_list));

    let mut prompt_input = Vec::new();
    for (i, id) in seeded.visible.iter().enumerate() {
        let blocks = mcp.call("get_feedback", json!({ "id": id }));
        let detail_json = pretty(&blocks[0]);
        let cli_json = cli(&seeded, &["get", id, "--embed-images", "--json"]);
        assert_eq!(
            pretty(&cli_json),
            detail_json,
            "CLI get --json and MCP get_feedback differ"
        );
        let cli_text = cli(&seeded, &["get", id, "--embed-images"]);
        let raw: Value = serde_json::from_str(&detail_json).unwrap();
        if let Some(path) = raw["snapshot_path"].as_str() {
            let crop = image::open(path).unwrap();
            let snapshot = &raw["item"]["anchor"]["selector"]["snapshot"];
            assert_eq!(
                (json!(crop.width()), json!(crop.height())),
                (snapshot["width"].clone(), snapshot["height"].clone()),
                "the crop at snapshot_path is not the thread's snapshot"
            );
        }

        let mut text = String::from("# MCP get_feedback\n");
        text += &detail_json;
        for block in &blocks[1..] {
            text += block;
            text += "\n";
        }
        text += "\n# CLI get --embed-images\n";
        text += &cli_text;
        let normalized = seeded.normalize(&text);
        let detail: Value = serde_json::from_str(&seeded.normalize(&detail_json)).unwrap();
        assert_golden(&thread_file_name(i + 1, &detail), &normalized);
        prompt_input.push(detail);
    }
    for id in &seeded.incoming {
        let result = mcp.request(
            "tools/call",
            json!({ "name": "get_feedback", "arguments": { "id": id } }),
        );
        assert_eq!(
            result["isError"],
            json!(true),
            "MCP get_feedback returns Incoming thread {id}"
        );
    }

    // The clipboard prompt's input: what the extension fetches before formatting.
    assert_golden(
        "prompt-input.json",
        &(serde_json::to_string_pretty(&prompt_input).unwrap() + "\n"),
    );
}
