//! Safe pure-Rust Git CLI provider and multi-format live anchor re-anchoring engine.

pub mod error;
pub mod git;
pub mod reanchor;

pub use error::GitError;
pub use git::{classify_diff_media_type, parse_unified_diff, CliGitProvider};
pub use reanchor::{
    normalize_pdf_text, reanchor_item, reanchor_item_with_cache, relocate_lines,
    CachedArtifactBytes, GitAnchorReconciler,
};

pub const CRATE_NAME: &str = "feedback-git";
