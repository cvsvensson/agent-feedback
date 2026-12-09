use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{bail, Context, Result};
use clap::builder::PossibleValuesParser;
use clap::Args;
use flate2::write::DeflateEncoder;
use flate2::Compression;

use crate::build::{build_ui, npm_binary, workspace_root};
use crate::notices;

const EXTENSION_ID: &str = "agent-feedback-vscode";
const EXTENSION_PUBLISHER: &str = "agent-feedback";
const EXTENSION_DISPLAY_NAME: &str = "Agent Feedback";
const EXTENSION_DESCRIPTION: &str =
    "Frictionless anchored feedback comments for code, Git diffs, Markdown, PDFs, and images.";
const VSCODE_ENGINE_RANGE: &str = "^1.95.0";

/// VS Code target platforms and the Rust triples built for them.
const TARGETS: &[(&str, &str)] = &[
    ("linux-x64", "x86_64-unknown-linux-musl"),
    ("win32-x64", "x86_64-pc-windows-msvc"),
    ("darwin-arm64", "aarch64-apple-darwin"),
    ("darwin-x64", "x86_64-apple-darwin"),
];

#[derive(Debug, Args)]
pub struct DistArgs {
    /// Build a platform-specific `.vsix` and binary named after this VS Code platform.
    #[arg(long, value_parser = PossibleValuesParser::new(TARGETS.iter().map(|(p, _)| *p)))]
    target: Option<String>,
}

pub fn run(args: DistArgs) -> Result<()> {
    let platform = args.target.as_deref();
    let triple = platform.map(|p| TARGETS.iter().find(|(q, _)| *q == p).unwrap().1);
    let root = workspace_root()?;
    let ext_dir = root.join("packages/vscode-extension");
    let ext_version = read_extension_version(&ext_dir)?;
    let crate_version = env!("CARGO_PKG_VERSION");
    if ext_version != crate_version {
        bail!("extension version {ext_version} differs from the workspace version {crate_version}");
    }

    // 1. Build UI and VS Code extension TypeScript bundles.
    build_ui(&root)?;
    build_vscode_extension(&root)?;

    // 2. Copy packages/feedback-ui/dist/app/** -> packages/vscode-extension/media/**
    let ui_dist = root.join("packages/feedback-ui/dist/app");
    let ext_media = ext_dir.join("media");
    copy_dir_clean(&ui_dist, &ext_media)
        .context("failed copying UI dist into packages/vscode-extension/media")?;

    // 3. Build release agent-feedback binaries into target/dist to avoid target/debug file locks.
    // The extension's webviews load `media/`, so its binary leaves out the embedded viewer;
    // the standalone binary serves the viewer over HTTP and keeps it.
    build_release_binary(&root, triple, false)?;

    // 4. Copy release binaries into extension/bin, dist/, and best-effort target/release/.
    let exe = match platform {
        Some(p) if p.starts_with("win32") => ".exe",
        None if cfg!(windows) => ".exe",
        _ => "",
    };
    let bin_name = format!("agent-feedback{exe}");
    let built_bin = root
        .join("target/dist")
        .join(triple.unwrap_or_default())
        .join("release")
        .join(&bin_name);
    if !built_bin.is_file() {
        bail!(
            "expected release binary at `{}` after cargo build",
            built_bin.display()
        );
    }

    // Cleared so a binary left from another build never ends up in the package.
    let ext_bin_dir = ext_dir.join("bin");
    if ext_bin_dir.exists() {
        fs::remove_dir_all(&ext_bin_dir)?;
    }
    fs::create_dir_all(&ext_bin_dir)?;
    let ext_bin = ext_bin_dir.join(&bin_name);
    copy_executable(&built_bin, &ext_bin)?;

    build_release_binary(&root, triple, true)?;

    let dist_dir = root.join("dist");
    fs::create_dir_all(&dist_dir)?;
    let dist_bin = dist_dir.join(match platform {
        Some(p) => format!("agent-feedback-{p}{exe}"),
        None => bin_name.clone(),
    });
    copy_executable(&built_bin, &dist_bin)?;

    let notices = dist_dir.join("THIRD_PARTY_NOTICES");
    let notice_count = notices::write(&root, &notices, triple)?;
    let license = dist_dir.join("LICENSE");
    fs::copy(root.join("LICENSE"), &license)?;
    println!("xtask dist: THIRD_PARTY_NOTICES covers {notice_count} components");

    if platform.is_none() {
        let target_release_bin = root.join("target/release").join(&bin_name);
        if let Some(parent) = target_release_bin.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Err(err) = copy_executable(&built_bin, &target_release_bin) {
            eprintln!(
                "xtask dist: warning: skipped updating `{}` ({err})",
                target_release_bin.display()
            );
        }
    }

    // 5. Package pure-Rust .vsix archive under one fixed name, stamped with this build.
    let vsix_path = dist_dir.join(match platform {
        Some(p) => format!("agent-feedback-{p}.vsix"),
        None => format!("{EXTENSION_ID}.vsix"),
    });
    let stamp = build_stamp(&root)?;
    let manifest = render_vsix_manifest(&ext_version, platform);
    package_vsix(
        &ext_dir,
        &vsix_path,
        &manifest,
        &stamp,
        &[&license, &notices],
    )?;
    println!("xtask dist: build {stamp}");

    let vsix_bytes = fs::metadata(&vsix_path)?.len();
    let bin_bytes = fs::metadata(&dist_bin)?.len();
    println!(
        "xtask dist complete:\n  - {}\n  - {}\n  - {}",
        format_artifact(&dist_bin, bin_bytes),
        format_artifact(&vsix_path, vsix_bytes),
        ext_media.display()
    );

    Ok(())
}

fn format_artifact(path: &Path, bytes: u64) -> String {
    let mb = bytes as f64 / (1024.0 * 1024.0);
    format!("{} ({bytes} bytes / {mb:.2} MiB)", path.display())
}

fn build_vscode_extension(root: &Path) -> Result<()> {
    let npm_bin = npm_binary();
    println!("xtask dist: `{npm_bin} --workspace agent-feedback-vscode run build`");

    // Cleared so the source map that `test:vscode` writes there never ends up in the package.
    let ext_dist = root.join("packages/vscode-extension/dist");
    if ext_dist.exists() {
        fs::remove_dir_all(&ext_dist)?;
    }

    let status = Command::new(npm_bin)
        .args(["--workspace", "agent-feedback-vscode", "run", "build"])
        .current_dir(root)
        .status()
        .with_context(|| format!("failed to spawn `{npm_bin}`"))?;

    if !status.success() {
        bail!("VS Code extension build failed with status {status}");
    }
    Ok(())
}

fn build_release_binary(root: &Path, triple: Option<&str>, embed_ui: bool) -> Result<()> {
    let cargo_bin = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let mut args = vec![
        "build",
        "--release",
        "-p",
        "agent-feedback",
        "--target-dir",
        "target/dist",
    ];
    if embed_ui {
        args.extend(["--features", "feedback-server/embed-ui"]);
    }
    if let Some(triple) = triple {
        args.extend(["--target", triple]);
    }
    println!("xtask dist: `cargo {}`", args.join(" "));

    let status = Command::new(&cargo_bin)
        .args(&args)
        .current_dir(root)
        .status()
        .context("failed to spawn `cargo` for release build")?;

    if !status.success() {
        bail!("release Cargo build failed with status {status}");
    }
    Ok(())
}

fn copy_executable(src: &Path, dst: &Path) -> Result<()> {
    fs::copy(src, dst)
        .with_context(|| format!("copying `{}` -> `{}`", src.display(), dst.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(dst)?.permissions();
        perms.set_mode(0o755);
        fs::set_permissions(dst, perms)?;
    }
    Ok(())
}

fn copy_dir_clean(src: &Path, dst: &Path) -> Result<()> {
    if !src.is_dir() {
        bail!("source directory `{}` does not exist", src.display());
    }
    if dst.exists() {
        fs::remove_dir_all(dst)
            .with_context(|| format!("cleaning directory `{}`", dst.display()))?;
    }
    copy_dir_recursive(src, dst)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst).with_context(|| format!("creating `{}`", dst.display()))?;
    for entry in fs::read_dir(src).with_context(|| format!("reading `{}`", src.display()))? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else if file_type.is_file() {
            fs::copy(&src_path, &dst_path).with_context(|| {
                format!(
                    "copying `{}` -> `{}`",
                    src_path.display(),
                    dst_path.display()
                )
            })?;
        }
    }
    Ok(())
}

fn read_extension_version(ext_dir: &Path) -> Result<String> {
    let pkg_path = ext_dir.join("package.json");
    let raw = fs::read_to_string(&pkg_path)
        .with_context(|| format!("reading `{}`", pkg_path.display()))?;
    let pkg: serde_json::Value =
        serde_json::from_str(&raw).with_context(|| format!("parsing `{}`", pkg_path.display()))?;
    let version = pkg
        .get("version")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .with_context(|| format!("missing string `version` in `{}`", pkg_path.display()))?;
    Ok(version.to_string())
}

/// Build date and short commit, e.g. `2026-12-01 14:32 (9399548)`, plus `modified` when the
/// tree had uncommitted changes.
fn build_stamp(root: &Path) -> Result<String> {
    let git = |args: &[&str]| -> Result<String> {
        let out = Command::new("git")
            .args(args)
            .current_dir(root)
            .output()
            .context("running git")?;
        if !out.status.success() {
            bail!(
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    let commit = git(&["rev-parse", "--short", "HEAD"])?;
    let modified = if git(&["diff", "--name-only", "HEAD"])?.is_empty() {
        ""
    } else {
        ", modified"
    };
    let date = chrono::Local::now().format("%Y-%m-%d %H:%M");
    Ok(format!("{date} ({commit}{modified})"))
}

/// `package.json` with the build stamp the extension shows in its status bar tooltip.
fn stamped_package_json(path: &Path, stamp: &str) -> Result<Vec<u8>> {
    let mut pkg: serde_json::Value = serde_json::from_slice(&fs::read(path)?)
        .with_context(|| format!("parsing `{}`", path.display()))?;
    pkg.as_object_mut()
        .context("package.json is not an object")?
        .insert("agentFeedbackBuild".into(), stamp.into());
    Ok(serde_json::to_vec_pretty(&pkg)?)
}

/// `top_level_files` are packaged next to `package.json` under their own file names.
fn package_vsix(
    ext_dir: &Path,
    vsix_path: &Path,
    manifest: &str,
    stamp: &str,
    top_level_files: &[&Path],
) -> Result<()> {
    let mut entries: Vec<(String, PathBuf)> = Vec::new();

    for required_file in ["package.json", "README.md"] {
        let abs = ext_dir.join(required_file);
        if !abs.is_file() {
            bail!("missing required extension file `{}`", abs.display());
        }
        entries.push((format!("extension/{required_file}"), abs));
    }
    for path in top_level_files {
        let name = path.file_name().context("top-level file has no name")?;
        entries.push((
            format!("extension/{}", name.to_string_lossy()),
            path.to_path_buf(),
        ));
    }

    for required_dir in ["dist", "media", "bin"] {
        let abs_dir = ext_dir.join(required_dir);
        if !abs_dir.is_dir() {
            bail!(
                "missing required extension directory `{}`",
                abs_dir.display()
            );
        }
        collect_zip_files(&abs_dir, &format!("extension/{required_dir}"), &mut entries)?;
    }

    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let content_types = render_content_types_xml(&entries);

    let tmp_path = vsix_path.with_extension("vsix.tmp");
    {
        let file = File::create(&tmp_path)
            .with_context(|| format!("creating `{}`", tmp_path.display()))?;
        let mut zip = ZipWriter::new(file);
        zip.add_entry("[Content_Types].xml", content_types.as_bytes(), false)?;
        zip.add_entry("extension.vsixmanifest", manifest.as_bytes(), false)?;

        for (archive_path, disk_path) in &entries {
            let bytes = if archive_path == "extension/package.json" {
                stamped_package_json(disk_path, stamp)?
            } else {
                fs::read(disk_path)
                    .with_context(|| format!("reading `{}` for VSIX", disk_path.display()))?
            };
            let is_executable = archive_path.starts_with("extension/bin/");
            zip.add_entry(archive_path, &bytes, is_executable)?;
        }
        zip.finish()?;
    }

    if vsix_path.exists() {
        fs::remove_file(vsix_path)?;
    }
    fs::rename(&tmp_path, vsix_path).with_context(|| {
        format!(
            "renaming `{}` -> `{}`",
            tmp_path.display(),
            vsix_path.display()
        )
    })?;
    Ok(())
}

fn collect_zip_files(dir: &Path, prefix: &str, out: &mut Vec<(String, PathBuf)>) -> Result<()> {
    let mut children: Vec<_> = fs::read_dir(dir)
        .with_context(|| format!("reading `{}`", dir.display()))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    children.sort_by_key(|e| e.file_name());

    for entry in children {
        let path = entry.path();
        let name = entry
            .file_name()
            .into_string()
            .map_err(|os| anyhow::anyhow!("non-UTF-8 filename `{}`", os.to_string_lossy()))?;
        if name == ".test" {
            continue;
        }
        let archive_name = format!("{prefix}/{name}");
        let ft = entry.file_type()?;
        if ft.is_dir() {
            collect_zip_files(&path, &archive_name, out)?;
        } else if ft.is_file() {
            out.push((archive_name, path));
        }
    }
    Ok(())
}

fn render_content_types_xml(entries: &[(String, PathBuf)]) -> String {
    let mut overrides = BTreeSet::new();
    for (archive_path, _) in entries {
        let file_name = archive_path.rsplit('/').next().unwrap_or(archive_path);
        if !file_name.contains('.') {
            overrides.insert(format!("/{archive_path}"));
        }
    }

    let mut xml = String::from(
        r#"<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".mjs" ContentType="application/javascript" />
  <Default Extension=".css" ContentType="text/css" />
  <Default Extension=".html" ContentType="text/html" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".txt" ContentType="text/plain" />
  <Default Extension=".exe" ContentType="application/octet-stream" />
"#,
    );
    for part in overrides {
        xml.push_str(&format!(
            "  <Override PartName=\"{part}\" ContentType=\"application/octet-stream\" />\n"
        ));
    }
    xml.push_str("</Types>\n");
    xml
}

/// `platform` marks a platform-specific package, as `vsce package --target` does.
fn render_vsix_manifest(ext_version: &str, platform: Option<&str>) -> String {
    let target_platform = platform.map_or_else(String::new, |p| format!(" TargetPlatform=\"{p}\""));
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{EXTENSION_ID}" Version="{ext_version}" Publisher="{EXTENSION_PUBLISHER}"{target_platform} />
    <DisplayName>{EXTENSION_DISPLAY_NAME}</DisplayName>
    <Description xml:space="preserve">{EXTENSION_DESCRIPTION}</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{VSCODE_ENGINE_RANGE}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" Version="{VSCODE_ENGINE_RANGE}" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />
  </Assets>
</PackageManifest>
"#
    )
}

struct ZipRecord {
    name: Vec<u8>,
    method: u16,
    crc32: u32,
    compressed_size: u32,
    uncompressed_size: u32,
    local_header_offset: u32,
    external_attrs: u32,
}

/// Minimal pure-Rust ZIP archive writer (Store + Deflate via `flate2`) for `.vsix` packaging.
struct ZipWriter<W: Write> {
    inner: W,
    written: u64,
    records: Vec<ZipRecord>,
}

impl<W: Write> ZipWriter<W> {
    const VERSION_MADE_BY_UNIX: u16 = (3 << 8) | 20;
    const VERSION_NEEDED: u16 = 20;
    const FLAG_UTF8: u16 = 0x0800;
    const DOS_TIME: u16 = 0;
    const DOS_DATE: u16 = (46 << 9) | (1 << 5) | 1; // 2026-01-01

    fn new(inner: W) -> Self {
        Self {
            inner,
            written: 0,
            records: Vec::new(),
        }
    }

    fn add_entry(&mut self, name: &str, data: &[u8], executable: bool) -> Result<()> {
        let normalized = name.replace('\\', "/");
        let name_bytes = normalized.as_bytes().to_vec();
        let name_len = u16::try_from(name_bytes.len())
            .with_context(|| format!("ZIP entry name too long: {normalized}"))?;
        let uncompressed_size = u32::try_from(data.len())
            .with_context(|| format!("ZIP entry exceeds 4 GiB limit: {normalized}"))?;
        let local_header_offset =
            u32::try_from(self.written).context("ZIP archive offset exceeds 4 GiB limit")?;

        let crc = crc32_ieee(data);
        let deflated = deflate_raw(data)?;
        let (method, payload): (u16, &[u8]) = if !data.is_empty() && deflated.len() < data.len() {
            (8, &deflated)
        } else {
            (0, data)
        };
        let compressed_size = u32::try_from(payload.len())
            .with_context(|| format!("compressed ZIP entry exceeds 4 GiB limit: {normalized}"))?;

        let mut hdr = Vec::with_capacity(30 + name_bytes.len());
        hdr.extend_from_slice(&0x0403_4b50_u32.to_le_bytes());
        hdr.extend_from_slice(&Self::VERSION_NEEDED.to_le_bytes());
        hdr.extend_from_slice(&Self::FLAG_UTF8.to_le_bytes());
        hdr.extend_from_slice(&method.to_le_bytes());
        hdr.extend_from_slice(&Self::DOS_TIME.to_le_bytes());
        hdr.extend_from_slice(&Self::DOS_DATE.to_le_bytes());
        hdr.extend_from_slice(&crc.to_le_bytes());
        hdr.extend_from_slice(&compressed_size.to_le_bytes());
        hdr.extend_from_slice(&uncompressed_size.to_le_bytes());
        hdr.extend_from_slice(&name_len.to_le_bytes());
        hdr.extend_from_slice(&0_u16.to_le_bytes()); // extra field len
        hdr.extend_from_slice(&name_bytes);

        self.write_all(&hdr)?;
        self.write_all(payload)?;

        let unix_mode: u32 = if executable { 0o100755 } else { 0o100644 };
        self.records.push(ZipRecord {
            name: name_bytes,
            method,
            crc32: crc,
            compressed_size,
            uncompressed_size,
            local_header_offset,
            external_attrs: unix_mode << 16,
        });
        Ok(())
    }

    fn finish(mut self) -> Result<()> {
        let cd_offset = u32::try_from(self.written)
            .context("ZIP central directory offset exceeds 4 GiB limit")?;
        let mut cd_size: u32 = 0;

        let records = std::mem::take(&mut self.records);
        let entry_count = u16::try_from(records.len()).context("ZIP entry count exceeds 65535")?;

        for rec in &records {
            let name_len = rec.name.len() as u16;
            let mut cd = Vec::with_capacity(46 + rec.name.len());
            cd.extend_from_slice(&0x0201_4b50_u32.to_le_bytes());
            cd.extend_from_slice(&Self::VERSION_MADE_BY_UNIX.to_le_bytes());
            cd.extend_from_slice(&Self::VERSION_NEEDED.to_le_bytes());
            cd.extend_from_slice(&Self::FLAG_UTF8.to_le_bytes());
            cd.extend_from_slice(&rec.method.to_le_bytes());
            cd.extend_from_slice(&Self::DOS_TIME.to_le_bytes());
            cd.extend_from_slice(&Self::DOS_DATE.to_le_bytes());
            cd.extend_from_slice(&rec.crc32.to_le_bytes());
            cd.extend_from_slice(&rec.compressed_size.to_le_bytes());
            cd.extend_from_slice(&rec.uncompressed_size.to_le_bytes());
            cd.extend_from_slice(&name_len.to_le_bytes());
            cd.extend_from_slice(&0_u16.to_le_bytes()); // extra len
            cd.extend_from_slice(&0_u16.to_le_bytes()); // comment len
            cd.extend_from_slice(&0_u16.to_le_bytes()); // disk start
            cd.extend_from_slice(&0_u16.to_le_bytes()); // internal attrs
            cd.extend_from_slice(&rec.external_attrs.to_le_bytes());
            cd.extend_from_slice(&rec.local_header_offset.to_le_bytes());
            cd.extend_from_slice(&rec.name);

            cd_size = cd_size
                .checked_add(cd.len() as u32)
                .context("ZIP central directory exceeds 4 GiB")?;
            self.write_all(&cd)?;
        }

        let mut eocd = Vec::with_capacity(22);
        eocd.extend_from_slice(&0x0605_4b50_u32.to_le_bytes());
        eocd.extend_from_slice(&0_u16.to_le_bytes()); // disk number
        eocd.extend_from_slice(&0_u16.to_le_bytes()); // start disk
        eocd.extend_from_slice(&entry_count.to_le_bytes());
        eocd.extend_from_slice(&entry_count.to_le_bytes());
        eocd.extend_from_slice(&cd_size.to_le_bytes());
        eocd.extend_from_slice(&cd_offset.to_le_bytes());
        eocd.extend_from_slice(&0_u16.to_le_bytes()); // comment len

        self.write_all(&eocd)?;
        self.inner.flush()?;
        Ok(())
    }

    fn write_all(&mut self, bytes: &[u8]) -> Result<()> {
        self.inner.write_all(bytes)?;
        self.written += bytes.len() as u64;
        Ok(())
    }
}

fn deflate_raw(data: &[u8]) -> Result<Vec<u8>> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data)?;
    Ok(encoder.finish()?)
}

fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFF_u32;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320_u32 & mask);
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use flate2::read::DeflateDecoder;

    use super::*;

    #[test]
    fn crc32_matches_standard_check_value() {
        assert_eq!(crc32_ieee(b"123456789"), 0xCBF4_3926);
        assert_eq!(crc32_ieee(b""), 0x0000_0000);
    }

    #[test]
    fn zip_writer_creates_valid_deflate_and_stored_entries() {
        let mut buf = Vec::new();
        {
            let mut zip = ZipWriter::new(&mut buf);
            let repeated = b"Agent Feedback VSIX test payload ".repeat(16);
            zip.add_entry("extension/package.json", &repeated, false)
                .unwrap();
            zip.add_entry("extension/bin/agent-feedback", b"elf", true)
                .unwrap();
            zip.finish().unwrap();
        }

        // Verify EOCD at end of archive.
        assert!(buf.len() > 22);
        let eocd_off = buf.len() - 22;
        assert_eq!(&buf[eocd_off..eocd_off + 4], &0x0605_4b50_u32.to_le_bytes());
        assert_eq!(
            u16::from_le_bytes([buf[eocd_off + 10], buf[eocd_off + 11]]),
            2
        );

        // Verify first local file header and deflate payload roundtrip.
        assert_eq!(&buf[0..4], &0x0403_4b50_u32.to_le_bytes());
        let method = u16::from_le_bytes([buf[8], buf[9]]);
        assert_eq!(method, 8);
        let comp_size = u32::from_le_bytes([buf[18], buf[19], buf[20], buf[21]]) as usize;
        let name_len = u16::from_le_bytes([buf[26], buf[27]]) as usize;
        let data_start = 30 + name_len;
        let mut dec = DeflateDecoder::new(&buf[data_start..data_start + comp_size]);
        let mut out = Vec::new();
        dec.read_to_end(&mut out).unwrap();
        assert_eq!(out, b"Agent Feedback VSIX test payload ".repeat(16));
    }
}
