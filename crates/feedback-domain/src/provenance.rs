use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Where a thread came from (`DESIGN.md §3.5`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ThreadOrigin {
    /// Created here, by the user or by an agent.
    #[default]
    Local,
    /// Imported from an annotation in a workspace PDF; `author` is the annotation's `/T` entry.
    PdfAnnotation {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        author: Option<String>,
    },
}

impl ThreadOrigin {
    pub const fn is_local(&self) -> bool {
        matches!(self, Self::Local)
    }

    pub const fn label(&self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::PdfAnnotation { .. } => "pdf_annotation",
        }
    }
}
