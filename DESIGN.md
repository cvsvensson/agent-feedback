# AgentFeedback — Architecture & Design Specification (v2)

> **Status:** Approved Architecture Specification (v2)  
> **Summary:** An editor-independent, artifact-agnostic review and feedback system for human-in-the-loop and human-to-human collaboration with AI coding agents—supporting workspace code/text files, local Git diffs, Markdown documents, compiled & external PDFs, and visual images/plots/SVGs via a single self-contained Rust binary, a shared TypeScript Web UI, Portable Single-File HTML Review Bundles, MCP + CLI parity, and a thin VS Code adapter.

---

## 1. Product Goals & Engineering Principles

### 1.1 Core Use Cases
1. **Local Human ↔ AI PR-Style Review Rounds:** A developer or researcher leaves a batch of anchored comments across source code, uncommitted/branch Git diffs, Markdown specs, compiled papers (Typst, LaTeX, Quarto/Pandoc PDFs), reference PDFs, and generated plots/screenshots, then instructs an AI agent to address all open feedback.
2. **Two-Step Human Verification:** Agents never silently close comments. Fixing an issue transitions it to **`Addressed`** (recording a summary, touched files, and commit/artifact digest); the human inspects the diff or recompiled document—with side-by-side before/after evidence—and clicks **Approve & Resolve** (or replies to reopen).
3. **Co-Author Collaboration via Git:** Teams working in a shared repository can commit feedback threads directly to Git without merge conflicts and inspect overlaid comments locally in any browser or VS Code.
4. **Zero-Install External Collaborator Review:** Running `agent-feedback export --format html` produces **one self-contained `.html` file** embedding the interactive overlay viewer, artifacts, and threads. External advisors or reviewers open the `.html` file in any browser (`file://` or HTTP), inspect overlaid highlights/boxes, optionally add replies or new comments offline, download a lightweight `.json` delta patch, and send it back for idempotent `agent-feedback import`.

### 1.2 Architectural Principles
1. **Editor Independence First:** Nothing in the core engine, storage, resolvers, agent protocol, or interactive overlay UI requires VS Code. A single self-contained Rust binary (`agent-feedback`) provides the CLI, stdio MCP server, and local Browser Studio (`agent-feedback open`). VS Code is supported via a thin native adapter that reuses the exact same frontend package (`feedback-ui`).
2. **Polymorphic Without Special-Casing Explosion:** Instead of creating ad-hoc code paths for every combination of file type and export target, anchors are factored into **what is being reviewed (`ArtifactTarget`)** and **where inside it (`AnchorSelector`)**, while viewer rendering is delegated to a uniform `ViewerPlugin` interface and sharing reuses the single `feedback-ui` application.
3. **Pure-Rust Native Build (Zero C/C++ Toolchain Pain):** The Rust workspace avoids C/C++ FFI dependencies (`libgit2`, `pdfium`, `libsynctex`):
   - Git operations shell out safely behind a `GitProvider` trait.
   - PDF/SVG visual crops are captured at annotation time on the frontend `<canvas>` and validated/normalized in Rust via the pure-Rust `image` crate (with `resvg` for headless SVG fallback).
   - LaTeX `.synctex.gz` files are parsed directly in pure Rust (`flate2` + SyncTeX line parser), with `synctex edit` CLI as an optional fallback.
4. **Immutable Anchors + Live Ephemeral Re-Anchoring:** Persisted thread files record the immutable original selection and context quote. Line shifts across edits, diff evolution, and PDF recompilation shifts are computed dynamically (and cached locally outside Git) so unrelated edits never dirty version-controlled thread files.

---

## 2. System Topology & Surfaces

```text
                       ┌──────────────────────────────────────────────────┐
                       │     packages/feedback-ui (Shared React SPA)      │
                       │  Code │ GitDiff │ Markdown │ PDF.js │ Image/SVG  │
                       └───────┬─────────────────┬────────────────┬───────┘
                               │                 │                │
                    HttpWsTransport   VsCodeWebviewTransport  BundleOfflineTransport
                               │                 │                │
                               ▼                 ▼                ▼
┌──────────────────┐   ┌───────────────┐  ┌─────────────┐  ┌─────────────────────┐
│ AI Coding Agents │   │ Browser Studio│  │   VS Code   │  │ Standalone .html    │
│ (MCP or CLI+JSON)│   │ (127.0.0.1)   │  │  Extension  │  │ Review Bundle       │
└────┬─────────┬───┘   └───────┬───────┘  └──────┬──────┘  │ (file:// + .json    │
     │         │               │                 │         │  delta export)      │
  stdio MCP   CLI        HTTP REST + WS    stdio JSON-RPC  └──────────┬──────────┘
     │         │               │                 │                    │
     ▼         ▼               ▼                 ▼                    │ import
┌────────────────────────────────────────────────────────┐            │
│       Single Rust Binary: `agent-feedback`             │◄───────────┘
│  ┌──────────────────────────────────────────────────┐  │
│  │        feedback-app (`FeedbackService`)          │  │
│  └──┬──────────────┬───────────────┬─────────────┬──┘  │
│     ▼              ▼               ▼             ▼     │
│ feedback-store  feedback-git  feedback-resolvers │     │
│ (threads/*.json  (safe git     (Typst, SyncTeX,  │     │
│  blobs/*.png,     diff +        Markdown DOM/AST,│     │
│  locks, import)   reanchor)     Heuristic quote) │     │
└────────────────────────────────────────────────────────┘
```

### 2.1 Process & Concurrency Model
All local surfaces coordinate through the **lock-coordinated per-thread disk store** (`.agent-feedback/`) rather than a fragile singleton background daemon:
- **`agent-feedback open [target]`:** Starts an `axum` HTTP + WebSocket server bound to `127.0.0.1:<port>`, embeds `feedback-ui` via `rust-embed`, enforces a random per-session bearer token passed in the URL fragment (`#token=<secret>`) plus strict loopback `Origin`/`Host` validation (preventing DNS rebinding and cross-tab CSRF/CSWSH), and launches the user's browser.
- **`agent-feedback serve --stdio-rpc`:** Long-lived worker spawned per workspace window by the VS Code Extension Host speaking NDJSON JSON-RPC 2.0 over `stdin`/`stdout` (zero port collisions, zero firewall prompts, automatic teardown on `stdin` EOF).
- **`agent-feedback mcp`:** Stdio MCP server spawned by AI coding agents. Checks disk state on every tool call (lock-free atomic reads) so mutations from Browser Studio, CLI, or VS Code are visible immediately. All diagnostics log strictly to `stderr` or `--log-file`.
- **`agent-feedback <subcommand>`:** Fast stateless CLI commands (`list`, `get`, `create`, `reply`, `address`, `resolve`, `bulk-resolve`, `reopen`, `delete`, `refresh`, `export`, `import`, `init-skill`, `doctor`).
- **Live Synchronization:** Long-lived processes (`open`, `serve --stdio-rpc`) watch `.agent-feedback/threads/`, workspace files, and `.git/index` + `HEAD` via `notify` (~50 ms debounce), suppresses self-echoes by comparing thread `etag`s, and broadcasts `store.updated`, `artifact.changed`, and `git.changed` events to connected UIs.

---

## 3. Canonical Domain Model (`crates/feedback-domain`)

All Rust domain types derive `Serialize`, `Deserialize`, `schemars::JsonSchema`, and `ts_rs::TS` so Rust, JSON Schema (`schemas/`), MCP tools, and TypeScript (`packages/feedback-protocol`) share a single source of truth verified in CI.

### 3.1 Identifiers, Primitives & Coordinate Conventions
- **IDs (`ThreadId`, `MessageId`):** Lowercase hyphenated **UUID v4** (`uuid` crate). Uniform randomness allows ergonomic Git-style short IDs (any unambiguous $\ge 6$-character prefix, e.g., `a3f91c`) across CLI and MCP commands without timestamp prefix collisions.
- **Paths (`SafeRelativePath`):** Validated workspace-relative POSIX path (`/` separators, non-empty, no `.` root escape, no `..` traversal, no drive letters or leading `/`). Canonicalized path jailing verifies symlinks never escape `workspace_root`.
- **Digests (`Sha256Hex`):** Lowercase 64-character hex SHA-256 digest. Used both for artifact fingerprinting and thread optimistic concurrency (`etag`).
- **Text Coordinates (`LineSpan`):** **1-based** inclusive `start_line` and `end_line`. Optional `start_col` (inclusive) and `end_col` (exclusive) measured in **0-based UTF-16 code units** (matching DOM/CodeMirror/VS Code APIs directly, with UTF-8 ↔ UTF-16 helpers in `feedback-domain`).
- **Spatial Coordinates (`NormRect`, `Geometry2D`):** Normalized `[0.0, 1.0]` `f64` coordinates with **visual top-left `(0, 0)` origin** relative to the rendered viewport after page rotation (`ViewportInfo`).

### 3.2 `FeedbackItem` & Thread Schema

```rust
pub const CURRENT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct FeedbackItem {
    pub schema_version: u32,
    pub id: ThreadId,
    pub status: FeedbackStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<Severity>, // blocking | major | minor | nit | question
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub tags: BTreeSet<String>,

    pub anchor: ArtifactAnchor,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_hints: Vec<SourceHint>,

    pub created_by: Author,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,

    /// Present iff status == Addressed (full history preserved in `messages`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub addressed: Option<AddressedInfo>,
    /// Present iff status == Resolved (full history preserved in `messages`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved: Option<ResolvedInfo>,
    /// Soft-delete tombstone so offline `import` bundles never resurrect deleted items.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<DateTime<Utc>>,

    /// Non-empty, ordered chronologically by `(created_at, id)`.
    pub messages: Vec<ThreadMessage>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum FeedbackStatus {
    Open,
    NeedsClarification,
    Addressed,
    Resolved,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Author {
    Human {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        email: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<HumanRole>, // author | collaborator
    },
    Agent {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ThreadMessage {
    pub id: MessageId,
    pub author: Author,
    pub created_at: DateTime<Utc>,
    pub kind: MessageKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MessageKind {
    Comment { body: String },
    ClarificationRequested { question: String },
    Addressed { info: AddressedInfo },
    Resolved { info: ResolvedInfo },
    Reopened { #[serde(default, skip_serializing_if = "Option::is_none")] reason: Option<String> },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct AddressedInfo {
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_sha256: Option<Sha256Hex>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files_touched: Vec<SafeRelativePath>,
    pub addressed_by: Author,
    pub addressed_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ResolvedInfo {
    pub disposition: ResolutionDisposition, // fixed | wont_fix | obsolete | duplicate
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub resolved_by: Author,
    pub resolved_at: DateTime<Utc>,
}
```

### 3.3 Factored `ArtifactAnchor` (`ArtifactTarget` + `AnchorSelector`)

```rust
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct ArtifactAnchor {
    pub target: ArtifactTarget,
    pub selector: AnchorSelector,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ArtifactTarget {
    /// Any file inside the workspace (code, text, Markdown, compiled PDF, image, SVG).
    WorkspaceFile {
        path: SafeRelativePath,
        media_type: MediaType, // text | markdown | pdf | raster_image | svg
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sha256: Option<Sha256Hex>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        git_head_oid: Option<String>,
    },
    /// A file entry inside a local Git diff (working tree, staged, or commit range).
    GitDiffEntry {
        new_path: SafeRelativePath,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_path: Option<SafeRelativePath>,
        change_kind: DiffChangeKind, // added | modified | deleted | renamed | copied
        basis: DiffBasis,
        media_type: MediaType,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_blob_oid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_blob_oid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_sha256: Option<Sha256Hex>,
    },
    /// Standalone reference PDF or image outside repository source control.
    ExternalArtifact {
        display_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        original_path_hint: Option<String>,
        media_type: MediaType,
        sha256: Sha256Hex,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DiffBasis {
    WorkingTreeVsIndex,
    WorkingTreeVsHead { head_oid: String },
    StagedVsHead { head_oid: String },
    CommitRange {
        base_oid: String,
        head_oid: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        head_ref: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AnchorSelector {
    /// Whole-file or whole-diff-entry comment.
    WholeArtifact,

    /// Source code, plain text, or raw Markdown line/column span.
    TextRange {
        lines: LineSpan,
        quote: TextQuote, // { exact, prefix (~150 chars), suffix (~150 chars) }
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        heading_or_symbol_path: Vec<String>,
    },

    /// Local Git diff line(s), side-by-side span, or unified hunk range.
    DiffRange {
        side: DiffSide, // old | new | context | hunk
        #[serde(default, skip_serializing_if = "Option::is_none")]
        old_lines: Option<LineSpan>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        new_lines: Option<LineSpan>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hunk_header: Option<String>,
        quote: TextQuote,
    },

    /// Rendered Markdown block/selection synced with raw `.md` lines via AST `data-source-line`.
    MarkdownBlock {
        heading_path: Vec<String>,
        block_kind: MarkdownBlockKind,
        block_ordinal: u32,
        quote: TextQuote,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_lines: Option<LineSpan>,
    },

    /// Single-page or multi-page selectable PDF text highlight.
    PdfText {
        segments: Vec<PdfPageHighlight>, // Vec<{ page: u32 (1-based), viewport: ViewportInfo, rects: Vec<NormRect> }>
        quote: TextQuote,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        outline_path: Vec<String>,
    },

    /// Unified 2D pin or bounding box across PDF pages, raster images, SVGs, and image diffs.
    SpatialRegion {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        page: Option<u32>, // 1-based for PDF; None for images/SVGs
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diff_side: Option<DiffSide>,
        geometry: Geometry2D,       // Point { x, y } | Rect { x, y, w, h } in [0..1]
        viewport: ViewportInfo,     // { width, height (pt for PDF / px for img), rotation_deg, view_box }
        #[serde(default, skip_serializing_if = "Option::is_none")]
        snapshot: Option<BlobRef>,  // Tight crop PNG in .agent-feedback/blobs/<sha256>.png
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context_snapshot: Option<BlobRef>, // Annotated surrounding page/canvas thumbnail
        #[serde(default, skip_serializing_if = "Option::is_none")]
        nearby_text: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        outline_path: Vec<String>,
    },
}
```

`ArtifactAnchor::validate()` enforces structural invariants at boundaries (e.g., `DiffRange` requires `GitDiffEntry`; `PdfText` requires `MediaType::Pdf` and non-empty `segments` with 1-based pages; `SpatialRegion.page` is `Some` iff `MediaType::Pdf`; all `NormRect` values lie within `[0.0, 1.0]`).

### 3.4 Two-Step Verification State Machine

| Current Status | Actor | Action | Next Status | Rules & Side Effects |
| :--- | :--- | :--- | :--- | :--- |
| *(none)* | Human | `Create` | **`Open`** | Initial human review item (`messages[0] = Comment`). |
| *(none)* | Agent | `Create` | **`NeedsClarification`** *(default)* or `Open` | Defaults to `NeedsClarification` so agent self-reviews surface for human triage without self-looping `list_feedback(status=["open"])`. |
| `Open` | Human / Agent | `Reply` (`Comment`) | `Open` | Appends `Comment` without changing status. |
| `Open` | Agent | `RequestClarification` | **`NeedsClarification`** | Appends `ClarificationRequested`. |
| `Open` | Agent | `Address` (`AddressedInfo`) | **`Addressed`** | Sets `addressed = Some(info)`; appends `Addressed`. |
| `NeedsClarification` | **Human** | `Reply` (`Comment`) | **`Open`** | Human answered the agent's question; **automatically re-enters `Open` queue**. |
| `NeedsClarification` | Agent | `Address` (`AddressedInfo`) | **`Addressed`** | Agent resolved after clarification; sets `addressed = Some(info)`. |
| `Addressed` | **Human** | `Resolve` (`ResolvedInfo`) | **`Resolved`** | Human verified the fix (single or `bulk-resolve`); sets `resolved = Some(info)`. |
| `Addressed` | **Human** | `Reply` or `Reopen` | **`Open`** | Fix rejected or incomplete; clears `addressed = None` and returns to `Open`. |
| `Addressed` | Agent | `Address` (`AddressedInfo`) | `Addressed` | Agent updates fix summary/commit prior to human review. |
| `Resolved` | **Human** | `Reopen` or `Reply` | **`Open`** | Reopens thread; clears `resolved = None`, `addressed = None`. |
| **Any** | **Agent** | **`Resolve`** | **REJECTED** | Returns `UnauthorizedActor` unless server was explicitly started with `--allow-agent-resolve`. |
| **`Resolved`** | **Agent** | **Any mutation** | **REJECTED** | Returns `InvalidStateTransition`—agents cannot resurrect closed items. |

---

## 4. Storage, Concurrency, Import Merge & Re-Anchoring (`feedback-store` & `feedback-git`)

### 4.1 Git-Friendly `.agent-feedback/` Layout

```text
.agent-feedback/
├── .gitignore                 # Ignores .cache/, .locks/, *.tmp*
├── .gitattributes             # `threads/*.json text eol=lf`, `blobs/* binary`
├── config.json                # Schema version & workspace preferences
├── threads/
│   └── <thread-uuid>.json     # 1 deterministic 2-space LF JSON file per thread
├── blobs/
│   └── <sha256>.png           # Content-addressed crops & external artifact snapshots
├── .cache/                    # Disposable local caches (never committed)
│   ├── index.json             # Summary projection cache keyed by file mtime/size
│   └── reanchor.json          # Ephemeral live AnchorResolution cache
└── .locks/                    # OS advisory lockfiles (never committed)
    └── threads/<thread-uuid>.lock
```

- **Why Per-Thread Files Replace Monolithic `store.json`:** Co-authors or parallel branches commenting on different items create distinct `<uuid>.json` files with `BTreeSet` deterministic keys and LF line endings—eliminating Git merge conflicts.
- **Git Diff Self-Pollution Guard:** Every `git status` and `git diff` invocation in `feedback-git` appends `-- . ':!.agent-feedback'` so uncommitted feedback threads never pollute code diff reviews. For solo private workflows, `agent-feedback init --private` adds `.agent-feedback/` to `.git/info/exclude`.

### 4.2 Safe Atomic Persistence & Content-Hash CAS (`etag`)
1. **Separate Stable Lockfiles:** Writers acquire an exclusive advisory lock (`fd-lock`) on `.agent-feedback/.locks/threads/<uuid>.lock`—never on `<uuid>.json` itself—avoiding both Windows `SharingViolation` on rename and POSIX `flock` inode detachment. Multi-thread operations (`bulk-resolve`, `import`) lock UUIDs in ascending lexicographical order.
2. **Optimistic Concurrency (`etag`):** Every read computes `etag = sha256(canonical_json_bytes)`. Mutations accept `expected_etag: Option<Sha256Hex>` and fail fast with `CONFLICT` (returning the latest item) if another actor modified the thread concurrently—without polluting JSON files with synthetic integer counters.
3. **Atomic Write-Replace:** Serialize to `.<uuid>.json.<rand>.tmp` in `threads/`, `sync_data()`, and `rename()` onto `<uuid>.json` (with bounded 5–80 ms jittered retry for Windows file-watcher/AV handles). Blobs in `blobs/<sha256>.png` are immutable write-once files with `agent-feedback gc` pruning unreferenced blobs.

### 4.3 Portable Offline Bundle & Idempotent `import` Merge
When an external reviewer downloads comments from a standalone `.html` bundle, the browser emits a `FeedbackPatchBundle` JSON containing `bundle_id`, `exported_at`, `base_thread_tips: BTreeMap<ThreadId, MessageId>`, `new_threads`, `thread_patches` (`appended_messages`, `added_tags`), and `blobs` (base64 PNGs keyed by `Sha256Hex`).

Running `agent-feedback import <patch.json>` is **strictly idempotent**:
1. **Verify & Write Blobs:** Decode each base64 blob, verify `sha256(bytes) == key` and valid PNG bounds (`image` crate, max 2 MiB / 2048 px), and write missing blobs.
2. **Deduplicate by UUID:** Skip tombstoned (`deleted_at.is_some()`) threads. Filter `appended_messages` to `MessageId`s not yet present in `local.messages`. If empty and no new tags, skip as a no-op.
3. **Causal Reconciliation:** Union `tags`, merge unseen messages ordered by `(created_at, id)`, and reconcile status:
   - If `base_tip == local_tip`, replay unseen messages through the canonical state machine.
   - If `local` changed concurrently, any unseen `Human` `Comment` or `Reopened` transitions the thread to `Open` (clearing `addressed`/`resolved` so collaborator feedback is never buried), while stale concurrent `Resolved` events emit a non-destructive `ImportWarning` in the CLI/UI report.

### 4.4 Ephemeral Drift Detection & Re-Anchoring (`AnchorResolution`)
Live reads return `AnchorResolution { status, confidence, resolved_selector }` without mutating `threads/<uuid>.json`:
- **Text & Code (`TextRange`):**
  1. `current_sha256 == orig_sha256` or exact match at `orig_lines` → `Exact`.
  2. Exact occurrences of `quote.exact` scored by prefix/suffix longest-common-affix (`0.45 + 0.45`) + line proximity (`0.10`) → `Shifted` ($\ge 0.70$) or `Ambiguous`.
  3. If `quote.exact` was edited in place, match `quote.prefix` and `quote.suffix` bookends within $\max(4|\text{exact}|, 500)$ chars → `ModifiedInPlace` (or `Detached` if deleted).
- **Markdown (`MarkdownBlock`):** Match `heading_path` + `block_kind` + `quote.exact` against the current `pulldown-cmark` AST (updating both preview block target and `source_lines`), falling back to `TextRange` re-anchoring on `source_lines`.
- **Git Diffs (`DiffRange`):** `CommitRange` diffs are immutable (`Exact`). For working-tree/staged diffs, re-anchor `New`-side lines against the working file and classify as `Exact`, `Shifted`, `ModifiedInPlace`, `CommittedInHead { head_oid }` (if `HEAD` advanced containing the change), or `Reverted`.
- **Recompiled PDFs (`PdfText` & `SpatialRegion`):** Normalize extracted page text and `quote` symmetrically (NFKC ligature expansion `ﬁ→fi`, line-break de-hyphenation, whitespace collapse), optionally narrow candidate pages via forward `SourceHint` lookup, match `quote` + `prefix`/`suffix` + `outline_path`, and reconstruct `Vec<PdfPageHighlight>` rects from character spans. For `SpatialRegion` when `sha256` changes, surface `ModifiedInPlace` with a **Before (saved crop) vs. Current (live page rect)** visual comparison in the UI.

---

## 5. Deterministic & Heuristic Source Tracing (`crates/feedback-resolvers`)

### 5.1 Coordinate Conversion Mathematics (PDF `NormRect` → Compiler Space)
Given `PdfPageHighlight` / `SpatialRegion` on 1-based `page` with visual `ViewportInfo { width: W, height: H, rotation_deg, view_box }` (where `W, H` are in PDF big points `bp` = $1/72\text{ in}$ after rotation) and normalized visual point `(nx, ny)` in `[0, 1]` (top-left origin):
1. **Visual `bp`:** $x_{\text{vis}} = nx \cdot W, \quad y_{\text{vis}} = ny \cdot H$.
2. **Unrotate to canonical top-left page `bp`:**
   - `0°`: $(x_{\text{bp}}, y_{\text{bp}}) = (x_{\text{vis}}, y_{\text{vis}})$
   - `90°`: $(x_{\text{bp}}, y_{\text{bp}}) = (y_{\text{vis}}, W - x_{\text{vis}})$
   - `180°`: $(x_{\text{bp}}, y_{\text{bp}}) = (W - x_{\text{vis}}, H - y_{\text{vis}})$
   - `270°`: $(x_{\text{bp}}, y_{\text{bp}}) = (H - y_{\text{vis}}, x_{\text{vis}})$

### 5.2 Resolver Pipeline & Toolchain Implementations
Resolvers execute in priority order against a shared `ResolveContext` (with LRU caches keyed by `(artifact_sha256, path)` and a 150 ms synchronous creation budget, upgrading cold heavy resolves asynchronously):

1. **`MarkdownDomResolver` (`Deterministic`, Priority 10):**
   - Rendered Markdown previews inject `data-source-line` and `data-source-end-line` from AST `position` nodes. Selections resolve in $O(1)$ directly to `(path, start_line..end_line)`.
2. **`SyncTeXResolver` (`Deterministic`, Priority 10 — LaTeX `.tex` → `.pdf`):**
   - **Primary (Pure Rust, zero TeX install required):** Gunzips `<stem>.synctex.gz` via `flate2` (`miniz_oxide`), parses preamble (`Input` tags, `Unit`, `Magnification`, `X/Y Offset`), and indexes per-page horizontal/math/kern boxes converting TeX scaled points (`sp`) to `bp` via $1\text{ bp} = \frac{72.27}{72} \times 65536\text{ sp} = 65781.76\text{ sp}$. Queries start/end points of `PdfText` (or 5-point sample of `SpatialRegion`) to emit tight `start_line..end_line` spans.
   - **Fallback:** Invokes `synctex edit -o "{page}:{x_bp:.3}:{y_bp:.3}:{rel_pdf}"` with `current_dir = pdf_dir` (avoiding Windows drive-colon splitting) if `synctex` is on `PATH`.
3. **`TypstResolver` (Two-Tier Headless Design — Typst `.typ` → `.pdf`):**
   - *Compiler fact:* `typst compile` embeds no source spans or SyncTeX sidecars in PDFs, and `tinymist` has no stateless inverse-search CLI flag.
   - **Tier 1 (`typst-exact` Cargo feature, `Deterministic`, Priority 10):** Compiles discovered root `.typ` (`typst.toml`, `<stem>.typ`, or un-imported `#include` root) in-memory once per source-tree hash and calls `typst_ide::jump_from_click` at `Point::new(Abs::pt(x_bp), Abs::pt(y_bp))` on `page - 1`. (VS Code can also attach pre-resolved Tinymist LSP hints at creation time.)
   - **Tier 2 (`typst-syntax` CST, always-on pure Rust, `High` / `Heuristic`, Priority 20):** Parses `.typ` CSTs and `#include` graphs in ~1 ms, scopes to `outline_path` headings (`= ...`), strips Typst markup while preserving a `char -> byte_offset -> line:col` map, and matches normalized `quote` + `prefix`/`suffix` (or `nearby_text` against `#figure` captions).
4. **`MarkdownQuartoResolver` (`High` / `Heuristic`, Priority 20 — `.md`/`.qmd` → `.pdf`):**
   - Parses `.md`/`.qmd` AST (stripping YAML frontmatter, Pandoc citations `[@id]`, formatting tokens, and code-cell headers while preserving exact 1-based line maps), scopes to `outline_path`, expands PDF ligatures/soft hyphens, and matches `quote` + context (optionally bridging via intermediate `.synctex.gz` / `.typ` snippets when `keep-tex` / `keep-typ` is enabled).
5. **`HeuristicTextResolver` (`Heuristic`, Priority 30):**
   - Universal trigram + normalized sliding-window quote matcher across workspace text sources when no toolchain-specific resolver matches. External PDFs with zero matching workspace files return `source_hints: []` cleanly—their embedded `quote`, `outline_path`, and `snapshot` PNG remain 100% actionable by humans and multimodal agents.

---

## 6. Shared Frontend (`feedback-ui`), HTML Bundle & Thin VS Code Adapter

### 6.1 Transport-Agnostic `feedback-ui` Architecture
`packages/feedback-ui` uses a **Headless Core + Thin View Skin** architecture (`src/core/` plain zero-dependency TypeScript store, server sync, triage filtering, keyboard navigation, selection math, diff hunk parsing, and offline bundle patching + a thin replaceable React 19 view layer under `src/ui/` subscribing via native `useSyncExternalStore` and styled with native CSS `--af-*` custom properties and Grid/Flexbox—zero Zustand or CSS-framework lock-in). It communicates exclusively through a `FeedbackTransport` interface (`packages/feedback-protocol`) with three host implementations:
1. **`HttpWsTransport` (`agent-feedback open`):** REST `/api/*` + WebSocket `/api/events` with bearer token auth.
2. **`VsCodeWebviewTransport` (`vscode-extension`):** Correlated `postMessage` JSON-RPC relayed by the Extension Host to `agent-feedback serve --stdio-rpc`, mapping `--af-*` CSS tokens automatically to `--vscode-*` theme tokens.
3. **`BundleOfflineTransport` (Single-File `.html` Export):** Hydrates immutable base state + embedded artifacts from DOM `<script type="text/plain">` blocks, persists offline replies/new comments in `SafeStorageAdapter`, and exports a downloadable `FeedbackPatchBundle` `.json` file.

### 6.2 Generic `ViewerPlugin` Registry & Lazy-Loaded Adapters
Core shell UI (sidebar filter tree, PR triage header, keyboard navigation, thread composer) has zero per-format branching and delegates artifact rendering to five `ViewerPlugin`s exposing a framework-agnostic DOM adapter contract (`mount(container, props, callbacks)` or thin wrapper) with lazy `import()` loading per viewer so initial Studio JS stays `< 80 KB` gzipped:
- **`CodeViewer`:** Native HTML/virtualized line table (`@tanstack/react-virtual`) sharing `src/core/` selection primitives + lazy-loaded `shiki/core` JS regex grammars (`createJavaScriptRegexEngine()`, zero WASM overhead; fast gutter `+`, drag multi-line range, inline thread cards).
- **`DiffViewer`:** Native HTML unified & split side-by-side line/hunk tables sharing `src/core/` diff-hunk parsing and selection primitives (no heavy diff widget library; supports working tree, staged, `base..head`, plus one-click **"Diff Since Comment"** on `Addressed` items).
- **`MarkdownViewer`:** Lazy-loaded `unified` + `remark-gfm` + `remark-math` + `rehype-katex` (`.woff2`-only fonts) + `rehype-sanitize` + AST `data-source-line` injector (fenced `mermaid` blocks render cleanly as code without a heavy Mermaid runtime), with instant toggle between **Rendered Preview** and **Raw Markdown**.
- **`PdfViewer`:** Lazy-loaded `pdfjs-dist` adapter in `src/viewers/pdf/` (`<canvas>` + `TextLayer` + SVG highlight/marquee overlay + clickable `SourceHint` badges). Captures HiDPI region crops (`<= 1568px` longest edge + ~6% margin) and annotated page context thumbnails directly via offscreen `<canvas>`.
- **`ImageSvgViewer`:** Zero-dependency native `<img>` / `<svg>` / `<canvas>` pan/zoom stage in `src/viewers/image/` with normalized SVG overlay for pins and boxes; renders `.svg` inside `<img>` to neutralize embedded `<script>` XSS while enabling crisp vector zoom and `<canvas>` crop capture.

### 6.3 PR-Style Verification Triage UX
- **Status Tabs:** `All` · `Open` · `Needs Clarification` · **`Addressed (N)`** · `Resolved`.
- **Keyboard Verification Loop:** `j`/`k` (next/prev item), `a` (**Approve & Resolve** and advance to next `Addressed` item), `r` (reply/reopen), plus **"Resolve All Addressed"** bulk action.
- **Visual Proof on `Addressed` Cards:** Shows agent summary, touched file chips, **"View Diff"** button (for code/Markdown), and an interactive **Before (captured crop) vs. Current (re-rendered PDF/image slice)** comparison when `artifact_sha256` changed.

### 6.4 Single-File `.html` Bundle (`file://` Hardening)
`agent-feedback export --format html` runs **100% in Rust** (no Node.js required at runtime) by injecting workspace payloads into an embedded pre-compiled `bundle-template.html` (`vite-plugin-singlefile`):
- **Zero CORS / Worker Crashes on `file://`:** `PdfViewer` uses a 3-tier worker loader that falls back automatically under `file://` to main-thread `globalThis.pdfjsWorker = PdfWorkerModule` when `new Worker()` is blocked by Safari/Firefox `file://` security rules.
- **Lazy Split Payload:** Metadata and text/diff artifacts are gzip+base64 encoded in `<script type="text/plain" id="af-bundle-payload">` (decoded via native `DecompressionStream('gzip')` with `fflate` fallback), while binary PDFs/images/crops live in separate `<script type="text/plain" class="af-binary-asset">` tags decoded to `Uint8Array` lazily on navigation.
- **Safari `file://` Storage Guard:** `SafeStorageAdapter` wraps `localStorage` in `try/catch`, falling back to in-memory + `window.name` persistence with an explicit export reminder banner and `beforeunload` guard when Safari blocks `file://` `localStorage`.

### 6.5 Thin VS Code Extension (`packages/vscode-extension`)
- Spawns `agent-feedback serve --stdio-rpc` (discovering bundled `bin/agent-feedback`, workspace `PATH`, or `agentFeedback.binaryPath` setting).
- Bridges `TextRange` and `DiffRange` threads into native `vscode.CommentController` inline gutter threads for frictionless in-editor commenting.
- Registers `CustomReadonlyEditorProvider`s (`agentFeedback.pdfViewer`, `agentFeedback.imageViewer`, `agentFeedback.reviewStudio`) mounting `feedback-ui` over `VsCodeWebviewTransport`.

---

## 7. AI Agent Protocol: 1:1 MCP Server, CLI & `SKILL.md`

### 7.1 Stdio MCP Server (`agent-feedback mcp` via `rmcp`)
Exposes **7 tools**, **2 prompts**, and **3 resources** over stdio JSON-RPC 2.0 (`resolve_feedback` is intentionally omitted by default so agents must use `address_feedback`):

| MCP Tool | Arguments | Behavior & Multimodal Payload |
| :--- | :--- | :--- |
| `list_feedback` | `status?: Status[]` *(default `["open"]`)*, `path?: string` *(matches anchor target **or** `source_hints`)*, `kind?: SelectorKind`, `limit?: u32` *(default 50)*, `offset?: u32` | Returns status `counts` + compact `FeedbackSummary[]` (`id`, `short_id`, `etag`, `status`, `severity`, `target_summary`, best `source_hint`, 200-char quote, `has_snapshot`, local blob path—**never base64**). |
| `get_feedback` | `id: string` *(UUID or $\ge 6$-char prefix)*, `include_images?: bool` *(default `true`)*, `include_context_image?: bool` *(default `true`)* | Returns full `FeedbackItem` + live `AnchorResolution` + `etag` in `TextContent` JSON, **plus** inline MCP `ImageContent` (`image/png` base64) for `snapshot` and `context_snapshot` when present. |
| `address_feedback` | `id: string`, `summary: string`, `files_touched?: string[]`, `commit_oid?: string`, `agent_name?: string`, `expected_etag?: string` | Validates `status ∈ {open, needs_clarification}`, verifies `expected_etag`, records `AddressedInfo` + current target `sha256`, transitions to **`addressed`**. |
| `reply_feedback` | `id: string`, `message: string`, `needs_clarification?: bool` *(default `true`)*, `agent_name?: string`, `expected_etag?: string` | Appends `Agent` message; transitions `open → needs_clarification` when `needs_clarification == true`. |
| `reopen_feedback` | `id: string`, `reason?: string`, `agent_name?: string`, `expected_etag?: string` | Transitions `needs_clarification | addressed → open` (cannot reopen `resolved` as agent). |
| `create_feedback` | `anchor: ArtifactAnchorInput`, `message: string`, `initial_status?: "needs_clarification" \| "open"` *(default `"needs_clarification"`)*, `severity?: Severity` | Auto-populates `TextQuote` for `TextRange`/`DiffRange` if omitted, runs `ResolverPipeline`, and creates thread. |
| `refresh_feedback` | `id?: string`, `path?: string` | Re-runs `ResolverPipeline` and refreshes live `AnchorResolution` cache. |

- **MCP Prompts:** `address-open-feedback(path?)` (guided PR-round SOP) and `self-review-diff(basis?)`.
- **MCP Resources:** `feedback://summary`, `feedback://thread/{id}`, `feedback://blob/{sha256}`.

### 7.2 1:1 CLI Subcommands & Exit Codes (`agent-feedback`)
Global flags: `--workspace <PATH>`, `--json` (machine-readable JSON on `stdout`, structured error JSON on `stderr`), `--quiet`.  
Deterministic exit codes: `0` OK · `1` I/O or internal error · `2` Validation/usage error · `3` Not found / ambiguous short ID · `4` `etag` conflict · `5` Invalid state transition / unauthorized actor · `6` Lock timeout.

- **Server & UI:** `open [target] [--port N] [--no-browser]`, `serve [--http <addr> | --stdio-rpc]`, `mcp [--allow-agent-resolve] [--log-file <path>]`
- **Agent & Human Triage:** `list`, `get <id> [--embed-images]`, `create`, `reply <id> [--as human|agent]`, `address <id> --summary <text>`, `resolve <id> [--disposition fixed|wont_fix|obsolete|duplicate]`, `bulk-resolve [--status addressed]`, `reopen <id>`, `delete <id>`, `refresh [id]`
- **Sharing & Maintenance:** `export [--format html|json|markdown] [--out <path>] [--crop-only]`, `import <patch.json>`, `gc`, `init [--private]`, `init-skill [--target antigravity|claude|codex|generic]`, `doctor`

---

## 8. Repository & Workspace Structure

```text
AgentFeedback/
├── Cargo.toml                      # Rust workspace (resolver = "2")
├── package.json                    # npm workspaces root (`npm --workspaces`)
├── schemas/                        # Generated JSON Schemas (CI drift-checked)
├── fixtures/                       # Deterministic test fixtures (PDF, SyncTeX, Typst, PNG, SVG, diffs)
├── xtask/                          # `cargo xtask codegen [--check]` & `cargo xtask dist`
├── crates/
│   ├── feedback-domain/            # Layer 0: Canonical types, state machine, validation, ts-rs/schemars
│   ├── feedback-store/             # Layer 1: Per-thread store, locks, blobs, HTML/JSON export & import
│   ├── feedback-git/               # Layer 1: GitProvider + text/diff/Markdown/PDF re-anchoring engine
│   ├── feedback-resolvers/         # Layer 1: MarkdownDom, SyncTeX, Typst, MarkdownQuarto, Heuristic
│   ├── feedback-app/               # Layer 2: FeedbackService facade, artifacts/path-jail, notify bus
│   ├── feedback-mcp/               # Layer 3: `rmcp` stdio MCP server + multimodal ImageContent
│   ├── feedback-server/            # Layer 3: Axum HTTP+WS Studio (`embed-ui`) + `--stdio-rpc` bridge
│   └── agent-feedback/             # Layer 4: Unified CLI entrypoint (`clap`) + `init-skill` template
└── packages/
    ├── feedback-protocol/          # Generated TS schema types + FeedbackTransport & RPC contracts
    ├── feedback-ui/                # React SPA + ViewerPlugins (`dist/app/` & `dist/bundle-template.html`)
    └── vscode-extension/           # Thin VS Code extension (`CommentController`, TreeView, CustomEditors)
```
