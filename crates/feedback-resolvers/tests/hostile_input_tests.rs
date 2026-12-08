use feedback_resolvers::{parse_markdown_blocks, HeadingPath};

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
