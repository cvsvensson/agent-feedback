use std::collections::{BTreeMap, BTreeSet};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::primitives::{Sha256Hex, ThreadId};

/// Where a thread came from, as far as this installation can vouch for it (`DESIGN.md §3.5`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ThreadOrigin {
    /// Created here, by the user or by an agent through this installation.
    Local,
    /// Imported from an annotation in a workspace PDF; `author` is the annotation's `/T` entry.
    PdfAnnotation {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        author: Option<String>,
    },
    /// A thread file this installation did not write, such as one that arrived with the repository.
    Repository,
}

impl ThreadOrigin {
    pub const fn is_local(&self) -> bool {
        matches!(self, Self::Local)
    }

    pub const fn label(&self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::PdfAnnotation { .. } => "pdf_annotation",
            Self::Repository => "repository",
        }
    }
}

/// A thread's origin and whether it still waits for the user to adopt or dismiss it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Provenance {
    pub origin: ThreadOrigin,
    pub incoming: bool,
}

/// Per-workspace trust anchor kept outside the workspace: the thread contents this installation
/// wrote or the user adopted, and the threads that were dismissed or deleted.
///
/// A thread is trusted only while its current `etag` equals the recorded one, so a thread file
/// changed by anything other than this installation becomes Incoming again.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustRecord {
    #[serde(default)]
    pub threads: BTreeMap<ThreadId, TrustEntry>,
    #[serde(default)]
    pub dismissed: BTreeSet<ThreadId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustEntry {
    pub origin: ThreadOrigin,
    pub etag: Sha256Hex,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub adopted: bool,
}

impl TrustRecord {
    /// A thread is Incoming unless the record vouches for its current content and it is local
    /// or adopted; content the record does not vouch for counts as arriving with the repository.
    pub fn provenance(&self, id: ThreadId, etag: &Sha256Hex) -> Provenance {
        match self.threads.get(&id) {
            Some(entry) if &entry.etag == etag => Provenance {
                incoming: !entry.origin.is_local() && !entry.adopted,
                origin: entry.origin.clone(),
            },
            _ => Provenance {
                origin: ThreadOrigin::Repository,
                incoming: true,
            },
        }
    }

    pub fn is_dismissed(&self, id: ThreadId) -> bool {
        self.dismissed.contains(&id)
    }

    /// Records content this installation wrote; non-local origins start out Incoming.
    pub fn vouch(&mut self, id: ThreadId, origin: ThreadOrigin, etag: Sha256Hex) {
        self.threads.insert(
            id,
            TrustEntry {
                origin,
                etag,
                adopted: false,
            },
        );
    }

    /// Marks the thread content `etag` as accepted by the user.
    pub fn adopt(&mut self, id: ThreadId, etag: Sha256Hex) {
        let origin = self.provenance(id, &etag).origin;
        self.threads.insert(
            id,
            TrustEntry {
                origin,
                etag,
                adopted: true,
            },
        );
    }

    /// Follows a write by this installation from `before` to `after`, keeping the trust the
    /// thread had; a thread whose `before` content the record did not vouch for stays unvouched.
    pub fn advance(&mut self, id: ThreadId, before: &Sha256Hex, after: Sha256Hex) {
        if let Some(entry) = self.threads.get_mut(&id) {
            if &entry.etag == before {
                entry.etag = after;
            }
        }
    }

    /// Forgets the thread and keeps it from coming back.
    pub fn dismiss(&mut self, id: ThreadId) {
        self.threads.remove(&id);
        self.dismissed.insert(id);
    }
}
