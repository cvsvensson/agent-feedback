//! Portable review bundle export (`--format html|markdown|json`), scheduled for Task 3B.

use feedback_domain::FeedbackItem;

/// Options controlling offline review bundle generation (expanded in Task 3B).
#[derive(Debug, Clone, Default)]
pub struct ExportOptions {
    pub crop_only: bool,
}

/// Hook type allowing Task 3B's bundle exporter to integrate directly over `FeedbackStore`.
pub trait BundleExporter: Send + Sync {
    fn export_json_snapshot(&self, items: &[FeedbackItem]) -> Result<String, serde_json::Error> {
        serde_json::to_string_pretty(items)
    }
}
