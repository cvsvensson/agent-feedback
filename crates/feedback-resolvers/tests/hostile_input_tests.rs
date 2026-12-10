use std::fs;
use std::path::Path;

use feedback_domain::{
    AnchorSelector, ArtifactAnchor, ArtifactTarget, Geometry2D, MediaType, SafeRelativePath,
    ViewportInfo,
};
use feedback_resolvers::{
    parse_markdown_blocks, parse_notebook_cells, ArtifactScratch, HeadingPath, SourceResolver, SyncTeXResolver,
};
use tempfile::TempDir;

#[test]
fn heading_path_compares_with_title_lists() {
    let path = HeadingPath::default()
        .child("A".to_string())
        .child("B".to_string());
    assert!(path == ["A".to_string(), "B".to_string()][..]);
    assert!(path != ["B".to_string()][..]);
    assert_eq!(path.to_vec(), ["A", "B"]);
    assert_eq!(path.last().map(String::as_str), Some("B"));
}

#[test]
fn deeply_nested_markdown_lists_only_the_outer_blocks() {
    let blocks = parse_markdown_blocks(&format!("{} x\n", ">".repeat(500)));
    assert!(!blocks.is_empty() && blocks.len() < 100);
    assert!(blocks.iter().all(|b| &*b.plain_text == "x"));
}

#[test]
fn deeply_nested_notebook_json_neither_overflows_the_stack_nor_hides_the_cells() {
    let nested = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
    let in_outputs = format!(r#"{{"cells": [{{"source": "x", "outputs": {nested}}}]}}"#);
    let cells = parse_notebook_cells(&in_outputs).unwrap();
    assert_eq!(cells.len(), 1);
    assert_eq!(cells[0].source, "x");

    let in_source = format!(r#"{{"cells": [{{"source": {nested}}}]}}"#);
    assert!(parse_notebook_cells(&in_source).is_err());
}

#[test]
fn synctex_sidecar_linked_from_outside_the_workspace_is_not_read() {
    let ws = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    fs::write(ws.path().join("doc.pdf"), b"%PDF-1.4\n").unwrap();
    fs::write(ws.path().join("doc.tex"), "x\n").unwrap();
    let synctex = "SyncTeX Version:1\nInput:1:doc.tex\nOutput:pdf\nMagnification:1000\nUnit:1\n\
        X Offset:0\nY Offset:0\nContent:\n{1\nh1,1:0,0:65536000,65536000,0\n}1\nPostamble:\n";
    let anchor = ArtifactAnchor {
        target: ArtifactTarget::WorkspaceFile {
            path: SafeRelativePath::new("doc.pdf").unwrap(),
            media_type: MediaType::Pdf,
            sha256: None,
            git_head_oid: None,
        },
        selector: AnchorSelector::SpatialRegion {
            page: Some(1),
            diff_side: None,
            geometry: Geometry2D::Rect { x: 0.1, y: 0.1, w: 0.01, h: 0.01 },
            viewport: ViewportInfo {
                width: 612.0,
                height: 792.0,
                rotation_deg: 0,
                view_box: None,
            },
            snapshot: None,
            context_snapshot: None,
            nearby_text: None,
            outline_path: Vec::new(),
        },
    };
    let sidecar = ws.path().join("doc.synctex");
    fs::write(&sidecar, synctex).unwrap();
    assert!(!SyncTeXResolver::new()
        .resolve(ws.path(), &anchor, &ArtifactScratch::default())
        .unwrap()
        .is_empty());

    fs::remove_file(&sidecar).unwrap();
    let target = outside.path().join("doc.synctex");
    fs::write(&target, synctex).unwrap();
    if !link_file(&target, &sidecar) {
        return; // Creating symlinks needs a privilege on Windows.
    }
    assert!(SyncTeXResolver::new()
        .resolve(ws.path(), &anchor, &ArtifactScratch::default())
        .unwrap()
        .is_empty());
}

fn link_file(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link).is_ok()
    }
}
