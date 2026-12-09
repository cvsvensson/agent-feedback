use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::Path;
use std::process::Command;

use anyhow::{bail, Context, Result};
use serde_json::Value;

/// Upstream notices for shipped crates that publish no license file.
const OVERRIDES: &[(&str, &str)] = &[
    ("alloc-stdlib", include_str!("../notices/alloc-stdlib.txt")),
    ("objc2-core-foundation", include_str!("../notices/objc2.txt")),
    ("objc2-core-services", include_str!("../notices/objc2.txt")),
    ("ts-rs", include_str!("../notices/ts-rs.txt")),
    ("ts-rs-macros", include_str!("../notices/ts-rs.txt")),
    ("typst-syntax", include_str!("../notices/typst.txt")),
    ("typst-timing", include_str!("../notices/typst.txt")),
    ("typst-utils", include_str!("../notices/typst.txt")),
];

const APACHE_MARKER: &str = "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION";
const APACHE_END: &str = "END OF TERMS AND CONDITIONS";
const RULE: &str =
    "================================================================================";

/// Writes the license notices of every third-party component in the release binary (for
/// `triple`, or the host) and of the bundled pdf.js, and returns how many components it covers.
pub(crate) fn write(root: &Path, out: &Path, triple: Option<&str>) -> Result<usize> {
    let mut notices = Notices::default();

    for pkg in shipped_crates(root, triple)? {
        let name = str_field(&pkg, "name")?;
        let version = str_field(&pkg, "version")?;
        let license = pkg["license"].as_str().unwrap_or("see license files");
        let label = format!("{name} {version} ({license})");
        let dir = Path::new(str_field(&pkg, "manifest_path")?)
            .parent()
            .context("manifest path has no parent")?;

        let texts = license_files(dir)?;
        if texts.is_empty() {
            let (_, text) = OVERRIDES
                .iter()
                .find(|(n, _)| *n == name)
                .with_context(|| {
                    format!("crate `{name}` ships no license file and has no override")
                })?;
            notices.add_literal(text, &label);
        }
        for text in &texts {
            notices.add(text, &label);
        }
        if license.contains("MPL") {
            let source = pkg["repository"].as_str().map_or_else(
                || format!("https://crates.io/crates/{name}/{version}"),
                String::from,
            );
            notices.add_literal(
                &format!("The source code of {name} {version} is available at {source}"),
                &label,
            );
        }
        notices.components += 1;
    }

    // esbuild drops pdf.js's license header from the viewer bundle.
    let pdfjs = root.join("node_modules/pdfjs-dist");
    let pdfjs_pkg: Value = serde_json::from_slice(&fs::read(pdfjs.join("package.json"))?)?;
    let label = format!(
        "pdfjs-dist {} (Apache-2.0)",
        str_field(&pdfjs_pkg, "version")?
    );
    notices.add(&fs::read_to_string(pdfjs.join("LICENSE"))?, &label);
    notices.components += 1;

    fs::write(out, notices.render()).with_context(|| format!("writing `{}`", out.display()))?;
    Ok(notices.components)
}

/// Registry packages of the `cargo tree` of the release binary, as `cargo metadata` entries.
/// Dependencies of proc macros are included too, which errs towards listing more.
fn shipped_crates(root: &Path, triple: Option<&str>) -> Result<Vec<Value>> {
    const FEATURES: &str = "feedback-server/embed-ui";
    let mut tree_args = vec![
        "tree",
        "-p",
        "agent-feedback",
        "--features",
        FEATURES,
        "-e",
        "normal",
        "--prefix",
        "none",
        "--format",
        "{p}",
    ];
    if let Some(triple) = triple {
        tree_args.extend(["--target", triple]);
    }
    let tree = cargo(root, &tree_args)?;
    let mut wanted: BTreeSet<(String, String)> = BTreeSet::new();
    for line in tree.lines().filter(|l| !l.trim().is_empty()) {
        let mut parts = line.split_whitespace();
        match (parts.next(), parts.next().and_then(|v| v.strip_prefix('v'))) {
            (Some(name), Some(version)) => wanted.insert((name.into(), version.into())),
            _ => bail!("unexpected `cargo tree` line `{line}`"),
        };
    }

    let metadata: Value = serde_json::from_str(&cargo(
        root,
        &["metadata", "--format-version", "1", "--features", FEATURES],
    )?)?;
    let mut found = Vec::new();
    for pkg in metadata["packages"]
        .as_array()
        .context("metadata has no packages")?
    {
        let key = (
            str_field(pkg, "name")?.to_string(),
            str_field(pkg, "version")?.to_string(),
        );
        if wanted.remove(&key) && !pkg["source"].is_null() {
            found.push(pkg.clone());
        }
    }
    if let Some((name, version)) = wanted.first() {
        bail!("`cargo metadata` does not list {name} {version}");
    }
    found.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(found)
}

fn cargo(root: &Path, args: &[&str]) -> Result<String> {
    let cargo_bin = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let out = Command::new(cargo_bin)
        .args(args)
        .current_dir(root)
        .output()
        .with_context(|| format!("running cargo {args:?}"))?;
    if !out.status.success() {
        bail!(
            "cargo {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    Ok(String::from_utf8(out.stdout)?)
}

fn license_files(dir: &Path) -> Result<Vec<String>> {
    let mut paths: Vec<_> = fs::read_dir(dir)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            let name = p
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_uppercase();
            p.is_file()
                && ["LICENSE", "LICENCE", "COPYING", "NOTICE"]
                    .iter()
                    .any(|prefix| name.starts_with(prefix))
        })
        .collect();
    paths.sort();
    paths
        .iter()
        .map(|p| fs::read_to_string(p).with_context(|| format!("reading `{}`", p.display())))
        .collect()
}

fn str_field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().with_context(|| format!("missing `{key}`"))
}

/// License texts with the components they apply to; identical texts are printed once.
#[derive(Default)]
struct Notices {
    components: usize,
    apache: Option<String>,
    apache_labels: Vec<String>,
    texts: Vec<(String, Vec<String>)>,
    index: HashMap<String, usize>,
}

impl Notices {
    /// Apache-2.0 terms are printed once; a filled-in copyright line from the appendix is kept.
    fn add(&mut self, text: &str, label: &str) {
        let text = text.replace("\r\n", "\n");
        let Some(end) = text
            .find(APACHE_END)
            .filter(|_| text.contains(APACHE_MARKER))
        else {
            return self.add_literal(&text, label);
        };
        let (terms, appendix) = text.split_at(end + APACHE_END.len());
        self.apache.get_or_insert_with(|| terms.trim().to_string());
        if !self.apache_labels.iter().any(|l| l == label) {
            self.apache_labels.push(label.to_string());
        }
        let copyright: Vec<&str> = appendix
            .lines()
            .map(str::trim)
            .filter(|l| l.starts_with("Copyright") && !l.contains('[') && !l.contains('{'))
            .collect();
        if !copyright.is_empty() {
            self.add_literal(&copyright.join("\n"), label);
        }
    }

    fn add_literal(&mut self, text: &str, label: &str) {
        let text = text.replace("\r\n", "\n").trim().to_string();
        let i = *self.index.entry(text.clone()).or_insert_with(|| {
            self.texts.push((text, Vec::new()));
            self.texts.len() - 1
        });
        let labels = &mut self.texts[i].1;
        if !labels.iter().any(|l| l == label) {
            labels.push(label.to_string());
        }
    }

    fn render(&self) -> String {
        let mut out = String::from(
            "Agent Feedback includes the third-party software listed below. Each section names\n\
             the components and the license text or notice that applies to them.\n",
        );
        let apache = self
            .apache
            .as_ref()
            .map(|terms| (terms.clone(), self.apache_labels.clone()));
        for (text, labels) in apache.iter().chain(&self.texts) {
            out.push_str(&format!(
                "\n{RULE}\n{}\n{RULE}\n\n{text}\n",
                labels.join("\n")
            ));
        }
        out
    }
}
