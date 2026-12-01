//! The demo workspace in temporary folders, and the normalisation that makes what an agent
//! receives from it comparable across runs.

#![allow(dead_code)]

use std::fs;
use std::path::{Path, PathBuf};

use feedback_app::{FeedbackService, ServiceConfig};
use feedback_domain::ListFeedbackQuery;
use regex::{Captures, Regex};
use tempfile::TempDir;

// The seed of `cargo run -p xtask -- demo`, so the goldens check the threads the demo shows.
#[path = "../../../../xtask/src/demo.rs"]
pub mod demo;

/// Stands in for xtask's `build` module, the only other one `demo.rs` uses.
pub mod build {
    pub fn workspace_root() -> anyhow::Result<std::path::PathBuf> {
        Ok(super::repo_root())
    }
}

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

pub fn golden_dir() -> PathBuf {
    repo_root().join("fixtures/golden")
}

/// Set to rewrite the files under `fixtures/golden/` from the current output.
pub const BLESS_ENV: &str = "AGENT_FEEDBACK_BLESS";

pub struct Seeded {
    pub workspace: TempDir,
    pub data_dir: TempDir,
    /// Threads an agent may see, in creation order.
    pub visible: Vec<String>,
    pub incoming: Vec<String>,
}

impl Seeded {
    pub fn new() -> Self {
        let workspace = TempDir::new().unwrap();
        let data_dir = TempDir::new().unwrap();
        demo::create(
            &repo_root().join("fixtures/artifacts"),
            workspace.path(),
            data_dir.path(),
        )
        .unwrap();
        let mut all = Self::service_for(workspace.path(), data_dir.path())
            .list_feedback(&ListFeedbackQuery {
                include_incoming: true,
                limit: Some(1000),
                ..ListFeedbackQuery::default()
            })
            .unwrap()
            .items;
        all.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
        let (incoming, visible): (Vec<_>, Vec<_>) = all.into_iter().partition(|s| s.incoming);
        Self {
            visible: visible.into_iter().map(|s| s.id.to_string()).collect(),
            incoming: incoming.into_iter().map(|s| s.id.to_string()).collect(),
            workspace,
            data_dir,
        }
    }

    pub fn service(&self) -> FeedbackService {
        Self::service_for(self.workspace.path(), self.data_dir.path())
    }

    fn service_for(workspace: &Path, data_dir: &Path) -> FeedbackService {
        FeedbackService::open(ServiceConfig::new(workspace).with_data_dir(data_dir)).unwrap()
    }

    /// The `n`th visible thread (1-based) as it appears after normalisation.
    pub fn label(n: usize) -> String {
        format!("{n:08}-0000-4000-8000-{n:012}")
    }

    /// Replaces what legitimately varies between runs: thread and message ids, digests, git
    /// object ids, timestamps and the temporary folders, whose path separators become `/`.
    pub fn normalize(&self, text: &str) -> String {
        let mut out = text.to_string();
        for (dir, placeholder) in [
            (self.workspace.path(), "<workspace>"),
            (self.data_dir.path(), "<data>"),
        ] {
            for variant in path_variants(dir) {
                out = out.replace(&variant.replace('\\', "\\\\"), placeholder);
                out = out.replace(&variant, placeholder);
            }
        }
        let tail = Regex::new(r#"(<workspace>|<data>)([\\/][^"\s`]*)"#).unwrap();
        out = tail
            .replace_all(&out, |c: &Captures| {
                format!("{}{}", &c[1], c[2].replace("\\\\", "/").replace('\\', "/"))
            })
            .into_owned();

        let uuid =
            Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap();
        out = uuid
            .replace_all(&out, |c: &Captures| {
                match self.visible.iter().position(|id| *id == c[0]) {
                    Some(i) => Self::label(i + 1),
                    None if self.incoming.iter().any(|id| *id == c[0]) => "<incoming>".into(),
                    None => "<uuid>".into(),
                }
            })
            .into_owned();
        out = Regex::new(r"\b[0-9a-f]{64}\b")
            .unwrap()
            .replace_all(&out, "<sha256>")
            .into_owned();
        out = Regex::new(r"\b[0-9a-f]{40}\b")
            .unwrap()
            .replace_all(&out, "<oid>")
            .into_owned();
        // The PNG encoder's output size; the tests check crop dimensions instead.
        out = Regex::new(r#""byte_size": \d+"#)
            .unwrap()
            .replace_all(&out, r#""byte_size": "<bytes>""#)
            .into_owned();
        for (i, id) in self.visible.iter().enumerate() {
            out = out.replace(&id[..8], &Self::label(i + 1)[..8]);
        }
        Regex::new(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})")
            .unwrap()
            .replace_all(&out, "<time>")
            .into_owned()
    }
}

fn path_variants(dir: &Path) -> Vec<String> {
    let mut variants = Vec::new();
    for p in [fs::canonicalize(dir).unwrap(), dir.to_path_buf()] {
        let s = p.display().to_string();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            variants.push(s.clone());
            variants.push(stripped.to_string());
        } else {
            variants.push(s);
        }
    }
    // Longest first, so a path is never replaced by a prefix of it.
    variants.sort_by_key(|v| std::cmp::Reverse(v.len()));
    variants.dedup();
    variants
}

/// Asserts `actual` matches `fixtures/golden/<name>`, showing a line diff otherwise; with
/// [`BLESS_ENV`] set, writes it there instead.
pub fn assert_golden(name: &str, actual: &str) {
    let path = golden_dir().join(name);
    if std::env::var_os(BLESS_ENV).is_some() {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, actual).unwrap();
        return;
    }
    let expected = fs::read_to_string(&path)
        .unwrap_or_default()
        .replace("\r\n", "\n");
    pretty_assertions::assert_eq!(
        expected,
        actual,
        "{name} differs from the expectation; if the new output is right, rerun with {BLESS_ENV}=1"
    );
}
