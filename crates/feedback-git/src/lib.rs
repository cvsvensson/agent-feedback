//! Safe pure-Rust Git CLI provider and multi-format live anchor re-anchoring engine.

pub mod error;
pub mod git;
pub mod reanchor;

pub use error::GitError;
pub use git::CliGitProvider;
pub use reanchor::{
    normalize_pdf_text, reanchor, relocate_lines, CachedArtifactBytes,
};
