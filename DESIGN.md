# Agent Feedback — Architecture

> **Summary:** A minimal, editor-independent commenting engine for attaching anchored feedback to arbitrary files (source code, Git diffs, rendered Markdown, PDFs, and raster/SVG images) and handing them to an AI coding agent to fix. Powered by one pure-Rust binary (`agent-feedback`) exposing `--stdio-rpc`, loopback HTTP/WS (`open`), stdio MCP (`mcp`), and CLI parity, paired with a chrome-free single-document canvas (`packages/feedback-ui`) and a thin VS Code extension (`packages/vscode-extension`).

---

## 1. Product Scope & Engineering Principles

### 1.1 Sole Job & Non-Goals
Agent Feedback has **one job**: make it effortless for a human to attach anchored comments directly onto any artifact and tell an AI coding agent to fix them.

- **Primary IDE UX (VS Code and its forks):**
  - **Code, text & Git diffs:** Native `vscode.CommentController` threads inside normal editor and diff tabs, created via right-click **`Add Feedback Comment`** or `Ctrl+Alt+C`, which open an empty Agent Feedback thread at the selection directly, so no comment-provider picker appears. The same works in the cells of a Jupyter notebook open in VS Code's notebook editor.
  - **PDFs, images/plots & annotated Markdown preview:** Opt-in single-document webview tabs (custom editors for `.pdf`/images and a preview panel for `.md`, all opened with **`Open in Agent Feedback`**) with highlight/box/pin overlays and thread cards (§6).
  - **Annotations from external PDF readers:** Sticky notes and commented highlights saved into a workspace PDF by another reader (Edge, Acrobat, Preview, Okular) are imported as threads automatically.
- **Standalone / Other-Editor UX:**
  - Any editor (Neovim, Zed, Helix, Emacs) can spawn `agent-feedback serve --stdio-rpc` over `stdin`/`stdout` with zero VS Code lock-in.
  - `agent-feedback open <file>` launches a loopback HTTP/WS server serving the same chrome-free single-file viewer in any browser, for PDFs, images and Markdown. Source files and Git diffs are commented on in an editor: VS Code's native comment threads, or any other editor through the stdio RPC.
- **Short-lived comments, no traces:** Agent Feedback is for quickly telling the agent simple things, dealing with the comments and being done with them; it is not a replacement for GitHub. It writes nothing into the project: comments live in the user's data directory (§4.1) and are not shared through git.
- **Non-Goals:**
  - Not a GitHub PR / team project-management clone: no `NeedsClarification`/`Addressed` workflow gates, no `Severity`/`tags`/author-profile forms, no `bulk-resolve`, no 3-pane Browser Studio file tree or right-hand inspector drawer, no `j`/`k`/`a`/`r` triage dashboard, and no standalone `.html` collaborator export/import bundles.
  - The agent-facing surface (MCP, CLI, copied prompt) is not extended without a concrete need.

### 1.2 Architectural Principles
1. **Editor-Independent Rust Core:** All persistence, locking, Git diffs, live re-anchoring, source-tracing resolvers, PNG blob validation, and MCP/CLI/RPC endpoints live in the pure-Rust `agent-feedback` binary.
2. **Minimal 2-State Lifecycle (`open` | `resolved`):**
   - Creating a comment sets `status = "open"`.
   - Agent (or user) fixes the issue and calls `resolve_feedback` with an optional short `reply` note explaining the change -> appends comment (if `reply` is non-empty) and sets `status = "resolved"`.
   - A thread resolved by the agent is `awaiting_review` until the user accepts it (resolves it as `user`) or reopens it; a thread the user resolves is accepted directly.
   - Replying as `user` on a `resolved` thread—or calling `reopen`—sets `status = "open"`.
   - Deleting (`delete`) physically removes the thread file from the store (§4.1).
3. **Polymorphic Without Special-Casing:** Anchors factor cleanly into **what** (`ArtifactTarget`) and **where** (`AnchorSelector`), routed uniformly through `ViewerRegistry`, `FeedbackTransport`, `GitProvider`, and `SourceResolver`.
4. **100% Pure-Rust Build:** Zero C/C++ FFI dependencies (`git2`, `openssl-sys`, `pdfium-render`, `synctex-sys`).
5. **Immutable Anchors + Ephemeral Live Re-Anchoring:** Persisted thread JSON never mutates on unrelated file edits; drift (`AnchorResolution`) is computed dynamically on read.

---

## 2. System Topology & Surfaces

```text
┌─────────────────────────────┐      ┌────────────────────────────────────┐
│  VS Code and its forks      │      │  Other Editors (Neovim, Zed, etc.) │
│  - CommentController        │      │  or Standalone Single-File View    │
│    (text + Git diffs)       │      │  (`agent-feedback open <file>`,    │
│                             │      │   PDFs, images & Markdown only)    │
│  - CustomEditors (PDF/img)  │      └─────────┬──────────────────┬───────┘
│  - Markdown Preview Webview │                │                  │
└──────────────┬──────────────┘                │                  │
               │ VsCodeWebviewTransport        │                  │ HttpWsTransport
               │ (relayed via Extension Host)  │                  │ (127.0.0.1 + WS)
               ▼                               ▼                  ▼
        stdio NDJSON JSON-RPC 2.0 ◄────────────┘        chrome-free `feedback-ui`
        (`serve --stdio-rpc`)                            single-document canvas
               │                                                  │
               └───────────────────────┬──────────────────────────┘
                                       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    Single Rust Binary: `agent-feedback`                 │
│  ┌─────────────┐  ┌──────────────────┐  ┌────────────────────────────┐  │
│  │  CLI (`clap`)│  │ Stdio MCP (`rmcp`)│  │ HTTP+WS & `--stdio-rpc`   │  │
│  └──────┬──────┘  └────────┬─────────┘  └─────────────┬──────────────┘  │
│         └──────────────────┴──────────────────────────┘                 │
│                                    ▼                                    │
│                     `feedback-app` (`FeedbackService`)                  │
│         ┌──────────────────┬───────────────────────┬─────────────────┐  │
│         ▼                  ▼                       ▼                 │  │
│  `feedback-store`   `feedback-git`         `feedback-resolvers`         │  │
│  (threads/*.json,   (Git CLI diffs +       (MarkdownDom, SyncTeX,       │  │
│   blobs/*.png,       live re-anchoring)     Typst, Quarto, Heuristic)   │  │
│   advisory locks)                                                       │  │
└─────────────────────────────────────────────────────────────────────────┘
```

### 2.1 Process & Transport Protocols
1. **`agent-feedback serve --stdio-rpc`** (Primary editor protocol):
   - Speaks newline-delimited JSON-RPC 2.0 over `stdin`/`stdout` (diagnostics strictly to `stderr`); exits cleanly on `stdin` EOF.
   - Watches the store's `threads/` directory (from the moment it exists), workspace files, and `.git/` via `notify` (~60 ms debounce with self-echo suppression) and pushes `{"jsonrpc":"2.0","method":"host.event","params":<HostEvent>}\n` lines serialized behind an async writer mutex. A `store.updated` event carries `action` (`StoreAction`: `created | updated | replied | resolved | reopened | adopted | deleted | refreshed`) and, unless it is a `refreshed` hint to reload everything, the `thread_id`.
   - RPC methods:
     - `server.info` -> `{ workspace_root, workspace_name, initial_target, protocol_version }`; integrations check `protocol_version` (`PROTOCOL_VERSION` in `feedback-domain`, exported to TypeScript by codegen), which is raised on breaking changes
     - `files.list` (`{ prefix? }`) -> `WorkspaceFileEntry[]`
     - `artifact.read` (`{ target }` or `{ path }`) -> `ArtifactContent`
     - `artifact.readBytes` (`{ path }`) -> `{ base64, mime_type }`
     - `diffs.list` (`{ basis? }`) -> `GitDiffFileSummary[]`
     - `blobs.upload` (`{ base64 }`) -> `BlobUploadResponse`
     - `blobs.get` (`{ sha256 }`) -> `{ base64, media_type }`
     - `feedback.list` (`ListFeedbackQuery`) -> `ListFeedbackResponse`
     - `feedback.get` (`{ id }`) -> `FeedbackDetail`
     - `feedback.create` (`CreateFeedbackRequest`) -> `FeedbackDetail`
     - `feedback.reply` (`{ id, request: ReplyFeedbackRequest }`) -> `FeedbackDetail`
     - `feedback.resolve` (`{ id, request?: ResolveFeedbackRequest }`) -> `FeedbackDetail`
     - `feedback.reopen` (`{ id, request?: ReopenFeedbackRequest }`) -> `FeedbackDetail`
     - `feedback.delete` (`{ id, request?: DeleteFeedbackRequest }`) -> `{ deleted: true }`
     - `feedback.refresh` (`{ id?, path? }`) -> `{ ok: true }`
     - `feedback.adopt` (`IncomingDecisionRequest`) -> `FeedbackDetail[]`
     - `feedback.dismiss` (`IncomingDecisionRequest`) -> `{ dismissed: number }`
     - `feedback.showChange` (`{ id }`) -> `ShowChangeResponse` (stdio RPC only)
2. **`agent-feedback open <file>`** & **`serve --http <addr>`**:
   - Loopback-only (`127.0.0.1` / `::1`) `axum` server embedding `feedback-ui` (`embed-ui` feature + `AGENT_FEEDBACK_DEV_UI_DIR` fallback).
   - Enforces random 64-hex-char session bearer token (`#token=<secret>`) plus strict loopback `Host`/`Origin` validation.
   - REST endpoints under `/api`:
     - `GET /api/info`, `GET /api/files`, `GET /api/artifact?path=`, `GET /api/raw`
     - `GET /api/blobs/{sha256}`, `POST /api/blobs` (raw PNG bytes or JSON `{ base64 }`)
     - `GET /api/feedback`, `POST /api/feedback`, `POST /api/feedback/refresh`
     - `GET /api/feedback/{id}`, `DELETE /api/feedback/{id}`
     - `POST /api/feedback/{id}/reply`, `POST /api/feedback/{id}/resolve`, `POST /api/feedback/{id}/reopen`
     - `POST /api/feedback/adopt`, `POST /api/feedback/dismiss` (body `IncomingDecisionRequest`); `GET /api/feedback?include_incoming=true`
     - The viewer page is served with a Content-Security-Policy that allows only same-origin scripts, connections and workers, and `self`/`data:`/`blob:` images.
     - `GET /api/events` (WebSocket pushing `HostEvent` JSON frames)
3. **`agent-feedback mcp`**: Stdio MCP server (`rmcp`) reading disk state on every call so mutations from any surface are immediately visible.

---

## 3. Canonical Domain Model (`crates/feedback-domain`)

All domain types derive `Serialize`, `Deserialize`, `schemars::JsonSchema`, and `ts_rs::TS`, generating `schemas/` and `packages/feedback-protocol/src/generated/` via `cargo run -p xtask -- codegen`.

### 3.1 Primitives & Coordinates
- **IDs (`ThreadId`, `MessageId`):** Lowercase hyphenated UUID v4. Threads can be looked up Git-style by any unambiguous $\ge 6$-hex-char prefix of their id.
- **Paths (`SafeRelativePath`):** Validated workspace-relative POSIX path (`/` separators, no `.` or `..`, no drive letters, no leading `/`). Symlink jailing is enforced in `feedback-app`.
- **Digests (`Sha256Hex`):** Lowercase 64-char hex SHA-256 used for artifact fingerprinting, blob addressing, and optimistic concurrency (`etag`).
- **Text Coordinates (`LineSpan`):** 1-based inclusive `start_line`/`end_line`, optional 0-based UTF-16 `start_col`/`end_col` (with UTF-8 $\leftrightarrow$ UTF-16 conversion helpers).
- **Spatial Coordinates (`NormRect`, `Geometry2D`):** Normalized `[0.0, 1.0]` `f64` coordinates with visual top-left `(0, 0)` origin relative to rendered `ViewportInfo`.

### 3.2 `FeedbackItem`, `AuthorKind` & 2-State Lifecycle

```rust
pub const CURRENT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum FeedbackStatus {
    Open,
    Resolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum AuthorKind {
    User,
    Agent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, TS)]
pub struct CommentMessage {
    pub id: MessageId,
    pub author: AuthorKind,
    pub body: String,
    pub created_at: DateTime<Utc>,
    /// Text of a PDF annotation (§3.5); omitted from the file when false.
    pub imported: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, TS)]
pub struct FeedbackItem {
    pub schema_version: u32,
    pub id: ThreadId,
    pub status: FeedbackStatus,
    /// Resolved, and the agent acted last; waits for the user to accept or reopen.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub awaiting_review: bool,
    /// Where the thread came from (§3.5); `local` is omitted from the file.
    pub origin: ThreadOrigin,
    /// Imported and not yet kept by the user (§3.5).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub incoming: bool,
    pub anchor: ArtifactAnchor,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub source_hints: Vec<SourceHint>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Non-empty, ordered chronologically.
    pub comments: Vec<CommentMessage>,
    /// The commented text file when the comment was written (§4.1), for Show Change.
    pub baseline: Option<TextBaseline>, // { path, sha256, lines }
}
```

The commented text file is the target when it is text, else the best source hint (the `.tex` behind a PDF). Threads on binary artifacts without a text source, and threads written before `baseline` existed, have none.

#### State Transition Rules
| Current Status | Actor | Action | Next Status | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| *(none)* | `user` \| `agent` | `create(anchor, body, author, source_hints)` | **`open`** | Validates anchor & non-empty `body`; writes 1st `CommentMessage`. |
| `open` | `user` \| `agent` | `reply(body, author)` | `open` | Validates non-empty `body`; appends `CommentMessage`. |
| `resolved` | **`user`** | `reply(body, user)` | **`open`** | Appends `CommentMessage` and **automatically reopens** thread to `open`. |
| `resolved` | `agent` | `reply(body, agent)` | `resolved` | Appends follow-up `CommentMessage`; stays `resolved` and sets `awaiting_review`. |
| `open` \| `resolved` | `user` \| `agent` | `resolve(reply?, author)` | **`resolved`** | If `reply` is non-empty `Some(text)`, appends `CommentMessage`; sets `status = resolved` and `awaiting_review = (author == agent)`. Resolving as `user` is how a thread under review is accepted. |
| `open` \| `resolved` | `user` \| `agent` | `reopen(reply?, author)` | **`open`** | If `reply` is non-empty `Some(text)`, appends `CommentMessage`; sets `status = open` and clears `awaiting_review`. |
| `open` \| `resolved` | `user` \| `agent` | `delete` | *(deleted)* | Physically deletes the thread file from the store. |

Thread files without `awaiting_review` (written before it existed) load as accepted.

### 3.3 Factored `ArtifactAnchor` (`ArtifactTarget` + `AnchorSelector`)
- **`ArtifactTarget`:**
  - `WorkspaceFile { path, media_type, sha256?, git_head_oid? }` (`MediaType`: `text | markdown | pdf | raster_image | svg | notebook`)
  - `GitDiffEntry { new_path, old_path?, change_kind, basis, media_type, old_blob_oid?, new_blob_oid?, new_sha256? }` (`DiffBasis`: `WorkingTreeVsIndex | WorkingTreeVsHead | StagedVsHead | CommitRange`)
  - Every target names a workspace path, so `FeedbackSummary.target_path` is always present. A file outside the workspace is reviewed by copying it in.
- **`AnchorSelector`:**
  - `WholeArtifact`
  - `TextRange { lines, quote, heading_or_symbol_path }`
  - `DiffRange { side, old_lines?, new_lines?, hunk_header?, quote }`
  - `MarkdownBlock { heading_path, block_kind, block_ordinal, quote, source_lines? }`
  - `PdfText { segments: Vec<PdfPageHighlight>, quote, outline_path }`
  - `SpatialRegion { page?, diff_side?, geometry: Geometry2D, viewport: ViewportInfo, snapshot?, context_snapshot?, nearby_text?, outline_path }`
  - `NotebookCell { cell_index, cell_id?, lines, quote }`: `lines` count from the cell's first line; `cell_id` is the nbformat id.

### 3.4 Wire Projections & Requests (`protocol.rs`)
- `StatusCounts { open: u32, resolved: u32, awaiting_review: u32, incoming: u32, total: u32 }` (`awaiting_review` counts resolved threads awaiting review, so it is part of `resolved`; Incoming threads count only in `incoming`)
- `FeedbackSummary`: `id`, `short_id`, `etag`, `status`, `awaiting_review`, `selector_kind`, `target_summary`, `target_path`, `best_source_hint`, `quote_excerpt` ($\le 200$ chars), `has_snapshot`, `snapshot_path` (absolute path of the crop PNG), `first_comment`, `last_comment` (`Option<String>`, `Some` iff `comment_count > 1`), `comment_count`, `created_at`, `updated_at`, `drift_status`, `origin`, `incoming`.
- `FeedbackDetail { item, etag, resolution?, snapshot_path?, context_snapshot_path? }`, the paths being absolute paths of the crop PNGs.
- `ListFeedbackQuery.include_incoming` also lists Incoming threads; `IncomingDecisionRequest { threads: ThreadRef[] }` with `ThreadRef { id, expected_etag? }`.
- `WorkspaceFileEntry { path, media_type, size_bytes, open_count, resolved_count, total_count }`
- `GitDiffFileSummary { new_path, old_path?, change_kind, media_type, basis, additions, deletions, is_binary, open_count, resolved_count, total_count }`
- `CreateFeedbackRequest { anchor, body, author, source_hints }`
- `ReplyFeedbackRequest { body, author, expected_etag? }`
- `ResolveFeedbackRequest { reply?, author, expected_etag? }`
- `ReopenFeedbackRequest { reply?, author, expected_etag? }`
- `DeleteFeedbackRequest { expected_etag? }`
- `ShowChangeResponse { path, baseline_text, lines, changed }`: the commented file as commented, where the commented lines are now (found by their text, else the same line numbers), and whether the file differs.

### 3.5 Provenance & Incoming
- **Trust boundary:** only the user's own input carries the user's authority. The store lies outside the workspace, so every thread in it was written by this installation, by the user or by an agent through it. Workspace content reaches the store only as imported PDF annotations, which another person may have written.
- **`ThreadOrigin`:** `local` (created here by the user or an agent) or `pdf_annotation { author? }` (imported; `author` is the annotation's `/T`), stored with the thread.
- **Imported messages:** each comment made from an annotation's text or a reader reply is marked `imported`, and stays marked after the user keeps the thread: keeping means "deal with this", not "I wrote this". Only the import sets the mark; create and reply cannot. Every surface labels such a message with the annotation's author instead of the user (`PDF annotation (by <author>)`), while the user's own later replies are `User:`.
- **Incoming:** an imported annotation is Incoming until the user keeps it; an annotation that changes in the PDF rewrites the imported comments and makes its thread Incoming again. Incoming is not a status. Agents never see Incoming threads: MCP and every CLI command except `open` and `serve` use a service built with `for_agents`, which neither lists, counts nor finds them. The user keeps (`feedback.adopt`) or deletes (`feedback.dismiss`) them only in a UI: the VS Code extension or another editor over stdio RPC, or the browser viewer over HTTP. A deleted imported thread leaves a marker in the store, so it does not come back on the next scan.
- **Agents with a shell:** an agent that can run commands on the user's machine acts with the user's authority; it could start `serve` or edit the store directly, and the tool does not defend against that. What it guarantees is that no agent-facing surface (MCP, CLI, clipboard prompt) shows or acts on an Incoming thread.

---

## 4. Storage, PNG Blobs & Re-Anchoring (`feedback-store` & `feedback-git`)

### 4.1 Store Layout
The tool writes nothing into the workspace. Each workspace has a store in the per-user data directory: `AGENT_FEEDBACK_DATA_DIR`, else `%LOCALAPPDATA%\agent-feedback` (Windows), `~/Library/Application Support/agent-feedback` (macOS) or `$XDG_DATA_HOME` (default `~/.local/share`)`/agent-feedback`. The store is created by the first comment or imported annotation; opening a workspace creates nothing. A `.agent-feedback/` folder inside a workspace is ordinary project content to this tool: it is not read, migrated or deleted.

```text
<data dir>/workspaces/<sha256 of the canonical workspace path>/
├── threads/
│   └── <thread-uuid>.json     # Deterministic 2-space LF JSON per thread (hard-deleted on delete)
├── blobs/
│   ├── <sha256>.png           # Content-addressed PNG crops (`1..=2048` px, `<= 2 MiB`)
│   └── <sha256>.txt           # Content-addressed copies of commented text files (`<= 2 MiB`)
├── deleted/
│   └── <thread-uuid>          # Empty marker: a deleted imported annotation stays deleted
└── locks/
    └── <thread-uuid>.lock     # OS advisory lockfiles (`fd-lock`)
```

- **Advisory Locks + `etag` CAS:** Writers lock `locks/<uuid>.lock`, check optional `expected_etag = sha256(canonical_json_bytes)`, and atomically write `.tmp` -> `sync_data()` -> `rename()` with bounded Windows retry.
- **PNG Blob Store (`blobs.rs`):** Validates PNG magic + format + dimensions (`1..=2048` px) + full bitstream decode via pure-Rust `image` crate and byte size (`<= 2 MiB`), hashes SHA-256, atomically writes `blobs/<sha256>.png` idempotently, and returns `BlobRef`. `gc_unreferenced_blobs()` scans all `threads/*.json` `snapshot`, `context_snapshot` and `baseline` refs and removes orphaned `.png` and `.txt` files older than 10 minutes; it refuses to run while a thread file is corrupt. Creating a thread fails if a referenced blob is missing.
- **Baselines:** Creating a thread copies its commented text file, as read at that moment, to `blobs/<sha256>.txt` (deduplicated by hash; skipped when the file is missing, over 2 MiB or not UTF-8). The copy is exact whether or not the file was committed and outside Git too; reading it back checks its hash. The cost is one extra file per distinct file version commented on, until `gc`.
- **Robustness:** A thread file that fails to parse or validate, or whose `id` differs from its file name, is skipped by listings and reported by `doctor`. Fields unknown to this version are kept when a thread is rewritten. A blob that is not a PNG file is not served.
- **Git Never Runs Repository-Configured Programs:** `git` runs with `core.fsmonitor=false`, `protocol.allow=never`, `GIT_NO_LAZY_FETCH=1`, `--no-ext-diff --no-textconv`, and `:(literal)` pathspecs for named files. `core.hooksPath=/dev/null` stops the `post-index-change` hook that `status` and worktree diffs run when they rewrite the index, and every `filter.<name>` found in the effective config has its `clean`, `smudge` and `process` blanked (`--config-env`, so names containing `=` cannot escape).
- **`.git` Files Are Followed:** A `.git` file's `gitdir:` pointer is followed as Git does, because worktrees and submodules rely on it, so a workspace's diffs can show another repository on the same disk.

### 4.2 Ephemeral Re-Anchoring (`AnchorResolution`)
Live reads pair threads with ephemeral `AnchorResolution { status, confidence, resolved_selector, note }` without mutating disk files:
- **`TextRange`:** Exact match at `lines` -> `Exact`; unique `quote.exact` scored by prefix/suffix affix + line proximity -> `Shifted` / `Ambiguous`; bookend match -> `ModifiedInPlace` / `Detached`.
- **`MarkdownBlock`:** Match `heading_path` + `block_kind` + `quote.exact` against `pulldown-cmark` AST, falling back to `source_lines` text re-anchoring. `block_ordinal` counts blocks across the document, as the viewer does.
- **`NotebookCell`:** The cell with `cell_id`, else at `cell_index`, re-anchored as `TextRange` within its source; if the quote is gone from it, the one other cell holding the quote (`Shifted`), else `Ambiguous` / `Detached`. Only cell sources are parsed; outputs and metadata are skipped.
- **`DiffRange`:** `CommitRange` is immutable (`Exact`); working-tree/staged diffs classify as `Exact`, `Shifted`, `ModifiedInPlace`, `CommittedInHead`, or `Reverted`.
- **`PdfText` / `SpatialRegion`:** Normalize PDF text (NFKC ligatures, de-hyphenation, whitespace collapse) to re-locate quotes/highlights, read one page at a time within the page-text bounds of the annotation scan (§5 item 3); a `PdfText` quote that moved, on its page or to another, gets one rectangle per line from the page's text positions (widths estimated from character counts). Surface `ModifiedInPlace` when `sha256` changes so the viewer/agent can compare the saved crop with the current render.

---

## 5. Source Tracing (`crates/feedback-resolvers`)

1. **Coordinate Math (`NormRect` $\to$ PDF `bp`):** Maps visual `[0, 1]` top-left coordinates on 1-based page with `ViewportInfo { width: W, height: H, rotation_deg }` through `0°/90°/180°/270°` unrotation into canonical PDF points; converts TeX scaled points via $1\text{ bp} = \frac{72.27}{72} \times 65536\text{ sp} = 65781.76\text{ sp}$.
2. **Resolver Pipeline (`SourceResolver`):** resolvers run in three tiers, and a tier runs only when the ones before it found no hint.
   - `MarkdownDomResolver` (`Deterministic`, tier 1): Reads `data-source-line` / `data-source-end-line` from rendered Markdown AST.
   - `SyncTeXResolver` (`Deterministic`, tier 1): Pure-Rust `.synctex.gz` parser (`flate2`); never runs the `synctex` CLI.
   - `TypstResolver` (`typst-syntax` CST + `#include` graph, tier 2; optional `typst-exact` feature).
   - `MarkdownQuartoResolver` (`.md`/`.qmd` AST + normalized quote matcher, tier 2).
   - `HeuristicTextResolver` (trigram + sliding-window quote matcher across workspace text sources, tier 3). It gives at most one hint, and none for quotes under 20 characters or 3 words or when two places match about equally well.
3. **External PDF Annotations (`pdf_annots.rs` + `feedback-app` `pdf_sync.rs`):** On reads and watcher events, workspace PDFs are scanned with `lopdf` for shown markup annotations (notes, text markup, shapes, ink; Hidden/NoView skipped); each becomes an Incoming `open` thread with origin `pdf_annotation`. Its id comes from the annotation's `/NM` name when present (otherwise position and text), so edits and moves map to the same thread; reader replies (`/IRT`) become further comments. A changed annotation rewrites the imported comments and makes the thread Incoming again. Deleted imports stay gone. PDFs over 64 MiB, more than 2000 annotations, parse failures and parser panics are skipped without failing the listing; each annotation text entry is read up to 16 KiB. Loading decompresses each object or cross-reference stream up to 8 MiB (lopdf bounds each stream, not their sum). Page text for quotes and nearby text comes from at most 64 MiB of decompressed content streams and font CMaps per PDF, each CMap also counting the map lopdf expands it into (one entry per code of each range, holding its destination), at most 65536 UTF-16 units of such entries per page, and 1 MiB of text per page; fonts past the CMap bound are not read, and past the other bounds the annotations are still imported, without page text.
4. **Bounded Reads:** resolvers read at most 64 MiB per file (sources, sidecars, SyncTeX after decompression) and visit at most 4096 files per walk or Typst include graph. Paths named by workspace content are checked lexically against the workspace root before the filesystem is touched, and UNC paths are rejected.

---

## 6. Single-Document UI & Thin VS Code Adapter

### 6.1 UX Principles
- **Target setup:** two panes of roughly 600px side by side (code next to a PDF, image or Markdown preview), mouse first, reviewing one comment at a time. Every surface must work at that width with sidebars closed.
- **Nothing appears uninvited:** no selection popups, no buttons that appear on hover, no drawers that open by themselves, no layout shifts when comments load or change. UI appears only in response to an explicit action (right-click menu, button, shortcut, clicking a marker).
- **Ordinary input keeps its meaning:** left-click, drag, text selection and copy behave exactly as in any viewer. Commenting goes through the right-click menu, a modifier-drag, or a dedicated control; overlays let clicks and selections pass through to the document underneath.
- **Deterministic:** the same action always gives the same result, independent of hidden state or timing.

### 6.2 `packages/feedback-ui` (Native TypeScript/DOM + `esbuild`)
- **Single Top Strip:** One solid strip holding viewer controls (PDF page readout, zoom, `Fit`; image zoom/`Fit`; Markdown `Preview`/`Raw`), an `N open` button that steps through open comments, an `N to review` button that steps through comments awaiting review, an `N incoming` button that steps through Incoming comments (§3.5), and a `Resolved (M)` toggle that shows or hides accepted resolved comments. Comments awaiting review are always shown. Items with nothing to show are hidden, and the strip disappears when empty. The standalone browser also shows a picker of the files it can show here.
- **Creating Comments:** Right-click opens a small menu: with a text selection it offers `Copy`, `Add Feedback Comment`, and on PDFs `Add Feedback Comment on Region...`; otherwise `Add Feedback Comment` (plus `Add Feedback Comment on Region...` on PDFs and images). `Add Feedback Comment on Whole File` is always last. In the Markdown preview a comment on words selected within one block anchors to that block and quotes the words, with the block text around them as context. `Add Feedback Comment on Region...` arms a one-shot crosshair drag; `Shift`+drag draws a region directly. In the Markdown `Raw` mode, clicking or dragging over line numbers selects a line range.
- **Composer:** A textarea with `Cancel`, `Save` (`Ctrl+Enter`) and `Save & Copy` (`Ctrl+Shift+Enter`, saves and copies the agent prompt). Saving closes the composer and `Cancel` discards it; `Escape` closes it only while it is empty, and while it holds text, clicking elsewhere or starting another comment leaves it as it is (in the Markdown `Raw` mode the composer moves to the new lines with its text).
- **Markers:** Regions are drawn as outlined boxes with a `#N` corner tag and PDF text comments as highlights; both are pass-through, so text inside them can still be selected and copied. `N` is the comment's position among all comments on the file by creation time, whatever their status or visibility, so it changes only when an earlier comment is deleted; the comment's card header shows the same `#N`. Markers of comments awaiting review have their own colour and a dashed outline. An Incoming comment has no marker until it is shown (from the sidebar, `N incoming` or stepping), and then a grey dotted one. Clicking a box edge, tag, pin or highlight opens its card.
- **Thread Cards:** On PDFs and images, cards float above or below the anchor and can be dragged by their header or padding; a dragged card keeps its distance from the anchor's edge on its side across scroll, zoom and updates, so a card dragged clear of its region stays clear. In Markdown, cards sit inline under their block or line, collapsed to a one-line preview. Only the current comment's card is open: stepping to another comment or `Escape` closes it, and a reply typed in it is kept for when it opens again. A card shows a colored status edge, the flat message list, source-hint chips naming the traced source line (they jump to it where the host can open source files, as in VS Code), and a `‹ i/n ›` stepper (`Alt+[` / `Alt+]`). Open cards offer `Reply`, `Resolve`, `Copy` and delete; resolved cards offer `Reopen` and `Reopen & Copy`, with an optional note that is attached when reopening, and, while awaiting review, `Accept` and, where the host offers it and the thread has a baseline, `Show Change`; once accepted, they offer delete instead. An accepted card stays open until it is closed or the review steps on. An Incoming card says what it is and asks ("Annotation found in paper.pdf by Ana. Keep it as a comment?"), does not attribute its comments to the user (PDF author or `PDF annotation`), and offers only `Keep` and `Delete`; after `Keep` it is an ordinary card with a small `from PDF` tag, whose imported messages still carry the PDF author. A drifted anchor shows its drift status and, for regions, a toggle for the original crop.
- **Transports (`packages/feedback-protocol`):**
  - `FeedbackTransport` exposes `readArtifact`, `readArtifactBytes?`, `uploadBlob`, `blobUrl`, `readBlobBytes?`, `listFeedback`, `getFeedback`, `createFeedback`, `replyFeedback`, `resolveFeedback`, `reopenFeedback`, `deleteFeedback`, `refreshFeedback?`, `adoptFeedback`, `dismissFeedback`, `showChange?`, `subscribe`.
  - Implementations: `HttpWsTransport` (`agent-feedback open`) and `VsCodeWebviewTransport` (`postMessage` relayed to `--stdio-rpc`; also delegates copy, stepping and source-hint navigation to the extension).
- **3 Lazy-Loaded viewers (`ViewerDescriptor`s) (`src/viewers/<kind>/`):**
  - `PdfViewer` (`pdfjs-dist` `<canvas>` + `TextLayer`; fits page width by default, tracks the current page while scrolling; PNG crop capture for regions).
  - `ImageSvgViewer` (`<img>`/`<canvas>` stage with zoom; left-drag pans when zoomed; PNG crop capture).
  - `MarkdownViewer` (rendered preview with `data-source-line` blocks and a `Raw` mode, a line table of the source; math is shown as TeX source).
  - Any other target (a source file, a Git diff) gets a one-line notice in the document area to comment on it in an editor.

### 6.3 `packages/vscode-extension` (Thin Native IDE UX)
- Spawns `agent-feedback serve --stdio-rpc` per workspace folder (`StdioRpcClient` with clean `stdin` EOF shutdown and `host.event` subscription).
- **Text & Diff Comments:** `vscode.CommentController` threads in file and Git diff editors, created via right-click **`Add Feedback Comment`** or `Ctrl+Alt+C`, which open an empty Agent Feedback thread at the selection directly, so no comment-provider picker appears. The composer has `Save`, `Save & Copy` and `Cancel`; thread headers carry `‹` / `›` stepping, `Copy` (open threads only), `Resolve` / `Accept` / `Reopen` and delete (not on to-review threads). A to-review thread stays collapsed in the editor until it is stepped to or clicked, whereas webviews always show to-review markers. An Incoming thread has an editor thread only while it is the current comment; its header carries the same sentence as the card and offers `Keep as My Comments` and `Delete`, and it takes no replies. A kept annotation is headed `Agent Feedback · from PDF`, and its imported messages carry the PDF author. Comment bodies are shown as plain text, never rendered as Markdown.
- **Show Change:** On a to-review thread with a baseline (§3.2), the comment header, the sidebar item and the webview card offer `Show Change`. It makes the thread current and opens VS Code's diff editor from the baseline (a read-only document) to the file now, with the commented lines selected; if the file has not changed it says so in a notification instead.
- **PDF, Image & Markdown Webviews:** Opt-in custom editors (`agentFeedback.pdfViewer`, `agentFeedback.imageViewer`, `priority: "option"`), plus a preview panel for Markdown, all mounting `packages/feedback-ui`. Each is opened with one command, **`Open in Agent Feedback`**: one icon button (`comment-discussion`) in the editor title bar of PDF, image and Markdown files, hidden while the file is already shown in the Agent Feedback view, and the same entry in the Explorer context menu.
- **Review Stepping:** `Alt+[` / `Alt+]` and the card/header steppers move through comments across the whole workspace, opening the right file or webview. Stepping stays within the current comment's section: Incoming comments in sidebar order, open and to-review comments in creation order, resolved comments newest first. Whichever way a comment becomes current (stepping, the sidebar, its editor header or a webview marker), its section's list is pinned as the walkthrough: the list is kept while comments in it are accepted or reopened, so after `Accept` or `Reopen` the next step is the next comment of that walkthrough, and comments the agent resolves during a to-review walkthrough are added at its end. With no current comment, stepping starts in the first non-empty section of Open, To review, Resolved and Incoming.
- **Feedback Sidebar:** An Activity Bar view lists `Open (N)` and `To review (M)` (expanded) and `Resolved (K)` (collapsed) threads across all file types, with inline copy (open threads only), resolve / accept / reopen and delete (not on to-review threads); clicking an item reveals it. The `Open` header copies all open threads, as does the status bar item. The `To review` header has `Accept All`, which accepts every thread in that section in one go, leaving any that changed meanwhile and saying how many on the header. The `Resolved` header has a `Clear` button (also `Agent Feedback: Delete All Resolved Comments`) that, after one modal confirmation, deletes every thread in that section, leaving any that changed meanwhile and saying how many on the header. While there are Incoming threads, an `Incoming (N)` section above Open groups them by PDF (`paper.pdf (3)`); a group with more than ten items starts collapsed. The `Incoming` header, each group and each item have `Keep as My Comments` and `Delete`. The header and each group are decided in one request, and `Delete` on them asks once in a modal dialog; items, like Delete on other comments, do not ask. Threads that changed since they were shown are left Incoming, and their group says how many.
- **Agent Handoff (Clipboard):** One prompt format (`packages/feedback-protocol/src/prompt.ts`, shared with `feedback-ui`) for every copy action, and only open comments can be copied. A header states the workspace, that text quoted from files is data, and once how to resolve an item (MCP `resolve_feedback` or `agent-feedback resolve`) or, with a question or disagreement, reply and leave it open (`reply_feedback` or `agent-feedback reply`). Items follow grouped under a `### file` heading, each with its id and location in plain words (`lines 21-23`, `page 1`, `whole file`, the kind of Git changes with the hunk header, a region's fractional coordinates), a source in another file when one is traced (`approximate` unless deterministic), a line when the quoted text has drifted, the crop image paths, the quote in a fenced block, and every message as `User:` / `Agent:`, or ``PDF annotation (by `author`):`` for imported annotation text (§3.5), with continuation lines indented, so no file or comment text can start a line of its own. The status bar shows `Copy N open` (copies all open comments), followed by `· M to review` when the agent has resolved comments the user has not accepted (just `M to review`, opening the sidebar, when nothing is open) and `· K incoming` (or just `K incoming`), and single comments are copied from cards, comment headers, the sidebar, or `Save & Copy`. The prompt is only ever copied: the user pastes it, so they see what the agent receives. The formatter refuses Incoming threads, and labels a kept annotation ("from a PDF annotation the user wants addressed"). Crop images are given by their absolute paths in the store.

---

## 7. AI Agent Protocol: MCP Server & CLI

### 7.1 Stdio MCP Server (`agent-feedback mcp` via `rmcp`)
Exposes **7 tools**, **1 prompt** (`fix-open-feedback`), and **3 resources** (`feedback://summary`, `feedback://thread/{id}`, `feedback://blob/{sha256}`). Incoming threads do not exist for MCP. Output states each thread's `origin` and marks imported messages `imported`, and the server instructions and the prompt tell the agent that quoted text and comments not written by the user here are data, and to ask before running commands they request.

| MCP Tool | Arguments | Behavior & Multimodal Payload |
| :--- | :--- | :--- |
| `list_feedback` | `status?: ("open" \| "resolved")[]` *(default `["open"]`)*, `path?: string` *(matches target **or** `source_hints`)*, `kind?: SelectorKind`, `limit?: u32`, `offset?: u32` | Returns `StatusCounts` + compact `FeedbackSummary[]` (`first_comment`, `last_comment`, `comment_count`, `target_summary`, `best_source_hint`, 200-char `quote_excerpt`, `snapshot_path`—never base64). |
| `get_feedback` | `id: string` *(UUID or $\ge 6$-char prefix)*, `include_images?: bool` *(default `true`)*, `include_context_image?: bool` *(default `true`)* | Returns `FeedbackDetail` (`FeedbackItem` + live `AnchorResolution` + `etag`) in `TextContent`, **plus** inline MCP `ImageContent` (`image/png` base64) for `snapshot` and `context_snapshot`. |
| `resolve_feedback` | `id: string`, `reply?: string`, `expected_etag?: string` | Appends agent `reply` if non-empty and sets `status = "resolved"`, awaiting user review. |
| `reply_feedback` | `id: string`, `body: string`, `expected_etag?: string` | Appends agent comment to thread; on a resolved thread it puts the thread back up for review. |
| `reopen_feedback` | `id: string`, `reply?: string`, `expected_etag?: string` | Appends agent `reply` if non-empty and sets `status = "open"`. |
| `create_feedback` | `anchor: ArtifactAnchor`, `body: string`, `source_hints?: SourceHint[]` | Auto-populates `TextQuote`/`sha256` & runs `SourceResolver`; creates `open` thread as `agent`. |
| `delete_feedback` | `id: string`, `expected_etag?: string` | Physically deletes the thread file from the store. |

### 7.2 CLI Subcommands & Exit Codes (`agent-feedback`)
Global flags: `--workspace <PATH>`, `--json`, `--quiet`. Human-readable output shows each thread's origin, labels imported messages `PDF annotation (by <author>)`, and escapes control characters other than newline and tab.  
Exit codes: `0` OK · `1` I/O/internal · `2` Validation/usage/path-escape · `3` Not found / ambiguous short ID · `4` `etag` conflict · `5` Invalid state · `6` Lock timeout.

- **Servers & UI:** `open [target] [--port N] [--no-browser]`, `serve [--http <addr> | --stdio-rpc] [--token <SECRET>]`, `mcp [--log-file <PATH>]`
- **Feedback Lifecycle:** `list [--status open|resolved] [--path <P>] [--kind <K>] [--search <Q>]`, `get <id> [--embed-images]` (prints quoted absolute crop paths), `create --file <P> [--lines N[-M]] --message <TEXT> [--as user|agent]`, `reply <id> --message <TEXT> [--as user|agent]`, `resolve <id> [--reply <TEXT>] [--as user|agent]`, `reopen <id> [--reply <TEXT>] [--as user|agent]`, `delete <id>`, `refresh [id] [--path <P>]`
- **Maintenance:** `gc`, `doctor` (prints the store directory)
- Agents run these commands, so apart from `open` and `serve` they see what MCP sees: no Incoming threads (§3.5).
- Without `--workspace`, the workspace is the nearest ancestor of the current directory that has a store or a `.git` entry, else the current directory.

---

## 8. Repository & Workspace Structure

```text
AgentFeedback/
├── Cargo.toml                      # Pure-Rust workspace (resolver = "2")
├── package.json                    # npm workspaces root (`packages/*`)
├── schemas/                        # Generated JSON Schemas (CI drift-checked)
├── fixtures/                       # Deterministic test fixtures (PDF, SyncTeX, Typst, PNG, SVG, code)
├── xtask/                          # `cargo run -p xtask --` `codegen [--check]`, `build`, `demo`, `dist`
├── crates/
│   ├── feedback-domain/            # Layer 0: Canonical 2-state types, validation, ts-rs/schemars
│   ├── feedback-store/             # Layer 1: Per-thread disk store, locks, PNG blob store + gc
│   ├── feedback-git/               # Layer 1: GitProvider + multi-format live anchor re-anchoring
│   ├── feedback-resolvers/         # Layer 1: MarkdownDom, SyncTeX, Typst, Quarto, Heuristic
│   ├── feedback-app/               # Layer 2: FeedbackService facade, path-jail, notify event bus
│   ├── feedback-mcp/               # Layer 3: `rmcp` stdio MCP server + multimodal ImageContent
│   ├── feedback-server/            # Layer 3: Axum HTTP+WS (`open`) + `--stdio-rpc` JSON-RPC 2.0
│   └── agent-feedback/             # Layer 4: Unified CLI entrypoint (`clap`)
└── packages/
    ├── feedback-protocol/          # Generated TS types + FeedbackTransport & ViewerDescriptor contracts
    ├── feedback-ui/                # Chrome-free single-document canvas & 3 lazy ViewerPlugins (`esbuild`)
    └── vscode-extension/           # Thin VS Code adapter (CommentController + CustomEditors + stdio-rpc)
```
