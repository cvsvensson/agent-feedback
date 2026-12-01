//! Where the demo's comments point after scripted edits to the files, as an agent reads it from
//! the live re-anchoring (`resolution`). Each expectation follows DESIGN.md §4.2.

mod support;
pub(crate) use support::build;

use std::fs;
use std::process::Command;

use pretty_assertions::assert_eq;
use serde_json::{json, Value};
use support::Seeded;

// Thread numbers in the demo's creation order (see fixtures/golden/threads/).
const PY_PEAK: usize = 1; // sample.py:21-23
const PY_UNITS: usize = 2; // sample.py:13
const PY_DIFF: usize = 3; // uncommitted sample.py:42
const MD_PARAGRAPH: usize = 4; // sample.md:7 under Architecture > Overview
const MD_WHOLE: usize = 5;
const PDF_TEXT: usize = 6; // "1 Introduction", page 1
const PDF_REGION: usize = 7; // figure, page 1
const MD_HEADING: usize = 11; // sample.md:1
const PY_IMPORTS: usize = 12; // sample.py:3-4

/// Status kind and the selector the agent is pointed at (the resolved one, if any).
fn located(seeded: &Seeded, n: usize) -> (String, Value) {
    let detail = seeded
        .service()
        .get_feedback(&seeded.visible[n - 1])
        .unwrap();
    let detail = serde_json::to_value(&detail).unwrap();
    let res = &detail["resolution"];
    let selector = if res["resolved_selector"].is_null() {
        Value::Null
    } else {
        res["resolved_selector"].clone()
    };
    (
        res["status"]["kind"].as_str().unwrap().to_string(),
        selector,
    )
}

/// The selector's line span under `key`, `(0, 0)` when it has none.
fn lines(selector: &Value, key: &str) -> (u64, u64) {
    let span = &selector[key];
    let line = |k: &str| span[k].as_u64().unwrap_or(0);
    (line("start_line"), line("end_line"))
}

fn edit(seeded: &Seeded, file: &str, f: impl FnOnce(&str) -> String) {
    let path = seeded.workspace.path().join(file);
    let text = fs::read_to_string(&path).unwrap();
    fs::write(&path, f(&text)).unwrap();
}

fn cli_get(seeded: &Seeded, n: usize) -> String {
    let out = Command::new(env!("CARGO_BIN_EXE_agent-feedback"))
        .env("AGENT_FEEDBACK_DATA_DIR", seeded.data_dir.path())
        .arg("--workspace")
        .arg(seeded.workspace.path())
        .args(["get", &seeded.visible[n - 1]])
        .output()
        .unwrap();
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn comments_follow_lines_inserted_above_them() {
    let seeded = Seeded::new();
    edit(&seeded, "sample.py", |t| {
        t.replacen("\n\n", "\n\n# One\n# Two\n# Three\n", 1)
    });

    for (n, before, after) in [
        (PY_PEAK, (21, 23), (24, 26)),
        (PY_UNITS, (13, 13), (16, 16)),
        (PY_IMPORTS, (3, 4), (6, 7)),
    ] {
        let (status, selector) = located(&seeded, n);
        assert_eq!(
            (status.as_str(), lines(&selector, "lines")),
            ("shifted", after),
            "thread {n} was at {before:?}"
        );
    }
    let (status, selector) = located(&seeded, PY_DIFF);
    assert_eq!(
        (status.as_str(), lines(&selector, "new_lines")),
        ("shifted", (45, 45))
    );

    // The CLI shows the agent where the comment is now, not where it was.
    let shown = cli_get(&seeded, PY_PEAK);
    assert!(shown.contains("Lines: 24-26"), "{shown}");
}

#[test]
fn text_edited_in_place_keeps_its_comment_and_says_so() {
    let seeded = Seeded::new();
    edit(&seeded, "sample.py", |t| {
        t.replace("if peak <= 0.0:", "if peak < 1e-9:")
    });

    let (status, selector) = located(&seeded, PY_PEAK);
    assert_eq!(
        (status.as_str(), lines(&selector, "lines")),
        ("modified_in_place", (21, 23))
    );
    let (status, _) = located(&seeded, PY_UNITS);
    assert_eq!(status, "exact");
}

#[test]
fn deleted_text_detaches_its_comment() {
    let seeded = Seeded::new();
    edit(&seeded, "sample.py", |t| {
        let kept: Vec<&str> = t
            .lines()
            .enumerate()
            .filter(|(i, _)| !(20..23).contains(i))
            .map(|(_, l)| l)
            .collect();
        kept.join("\n") + "\n"
    });

    let (status, selector) = located(&seeded, PY_PEAK);
    assert_eq!((status.as_str(), selector), ("detached", Value::Null));
    let (status, selector) = located(&seeded, PY_UNITS);
    assert_eq!(
        (status.as_str(), lines(&selector, "lines")),
        ("exact", (13, 13))
    );
}

#[test]
fn markdown_comments_stay_put_when_the_file_changes_elsewhere() {
    let seeded = Seeded::new();
    edit(&seeded, "sample.md", |t| {
        format!("{t}\nA new closing paragraph.\n")
    });

    for n in [MD_PARAGRAPH, MD_HEADING, MD_WHOLE] {
        let (status, _) = located(&seeded, n);
        assert_eq!(status, "exact", "thread {n}");
    }
}

/// Moves the commented Overview paragraph to the top of `### Details`; returns its new line.
fn move_paragraph_under_details(seeded: &Seeded) -> u64 {
    let paragraph = "Every thread lives in its own deterministic JSON file under `.agent-feedback/threads/` so parallel branches merge cleanly.";
    edit(seeded, "sample.md", |t| {
        t.replace(&format!("{paragraph}\n\n"), "").replace(
            "### Details\n\n",
            &format!("### Details\n\n{paragraph}\n\n"),
        )
    });
    fs::read_to_string(seeded.workspace.path().join("sample.md"))
        .unwrap()
        .lines()
        .position(|l| l == paragraph)
        .unwrap() as u64
        + 1
}

#[test]
fn a_markdown_paragraph_moved_under_another_heading_takes_its_comment_along() {
    let seeded = Seeded::new();
    let moved_to = move_paragraph_under_details(&seeded);

    let (status, selector) = located(&seeded, MD_PARAGRAPH);
    assert_eq!(
        (
            status.as_str(),
            &selector["heading_path"],
            lines(&selector, "source_lines")
        ),
        (
            "shifted",
            &json!(["Architecture", "Overview", "Details"]),
            (moved_to, moved_to)
        )
    );
}

#[test]
#[ignore = "known defect: re-anchoring numbers Markdown blocks per section, the viewer across the document"]
fn a_moved_markdown_block_gets_the_ordinal_the_viewer_uses() {
    let seeded = Seeded::new();
    move_paragraph_under_details(&seeded);

    let (_, selector) = located(&seeded, MD_PARAGRAPH);
    // Before it in the viewer: two headings, a paragraph, the table and the Details heading.
    assert_eq!(selector["block_ordinal"], json!(5));
}

#[test]
fn a_committed_diff_line_says_it_is_in_head() {
    let seeded = Seeded::new();
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
            .args(args)
            .current_dir(seeded.workspace.path())
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    git(&["commit", "-q", "-am", "Percentages"]);

    let (status, _) = located(&seeded, PY_DIFF);
    assert_eq!(status, "committed_in_head");
}

#[test]
fn pdf_comments_follow_text_onto_the_next_page_of_a_rebuilt_pdf() {
    let seeded = Seeded::new();
    let path = seeded.workspace.path().join("sample.pdf");
    fs::write(&path, with_blank_first_page(&fs::read(&path).unwrap())).unwrap();

    let (status, selector) = located(&seeded, PDF_TEXT);
    assert_eq!(
        (status.as_str(), &selector["segments"][0]["page"]),
        ("shifted", &json!(2))
    );
    // A region without text near it cannot be traced; the changed digest is all there is to say.
    let (status, selector) = located(&seeded, PDF_REGION);
    assert_eq!(
        (status.as_str(), &selector["page"]),
        ("modified_in_place", &json!(1))
    );
}

#[test]
#[ignore = "known defect: PDF re-anchoring finds a quote's page but never moves its highlight"]
fn a_pdf_highlight_follows_text_moved_down_its_page() {
    let seeded = Seeded::new();
    let path = seeded.workspace.path().join("sample.pdf");
    let mut doc = lopdf::Document::load_mem(&fs::read(&path).unwrap()).unwrap();
    let page = doc.get_pages()[&1];
    let mut content = b"q 1 0 0 1 0 -40 cm\n".to_vec();
    content.extend(doc.get_page_content(page));
    content.extend(b"\nQ");
    doc.change_page_content(page, content).unwrap();
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    fs::write(&path, out).unwrap();

    let (status, selector) = located(&seeded, PDF_TEXT);
    let y = selector["segments"][0]["rects"][0]["y"]
        .as_f64()
        .unwrap_or(0.0);
    assert_eq!(status, "shifted");
    assert!(
        (y - (96.0 + 40.0) / 792.0).abs() < 0.01,
        "highlight at y={y}"
    );
}

/// `pdf` with an empty page in front, as when a rebuilt document gains a title page.
fn with_blank_first_page(pdf: &[u8]) -> Vec<u8> {
    use lopdf::{dictionary, Document, Object, Stream};

    let mut doc = Document::load_mem(pdf).unwrap();
    let first = doc.get_pages()[&1];
    let pages_id = doc
        .get_dictionary(first)
        .unwrap()
        .get(b"Parent")
        .unwrap()
        .as_reference()
        .unwrap();
    let content = doc.add_object(Stream::new(dictionary! {}, Vec::new()));
    let blank = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Contents" => content,
    });
    let pages = doc.get_dictionary_mut(pages_id).unwrap();
    let mut kids = pages.get(b"Kids").unwrap().as_array().unwrap().clone();
    kids.insert(0, Object::Reference(blank));
    let count = kids.len() as i64;
    pages.set("Kids", kids);
    pages.set("Count", count);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}
