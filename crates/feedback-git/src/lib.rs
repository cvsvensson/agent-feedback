#![forbid(unsafe_code)]
//! Safe pure-Rust Git CLI provider and multi-format live anchor re-anchoring engine.

pub mod error;
pub mod git;
pub mod reanchor;

pub use error::GitError;
pub use git::CliGitProvider;
pub use reanchor::{
    reanchor, relocate_lines, CachedArtifactBytes,
};
