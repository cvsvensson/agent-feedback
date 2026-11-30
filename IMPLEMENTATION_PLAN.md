# AgentFeedback — v3 Subagent Implementation Plan

> **Purpose:** Execute the v3 simplification—centered on a **2-state (`open` | `resolved`) lifecycle**, an **editor-independent Rust core (`--stdio-rpc`, `open`, `mcp`, CLI)**, a **chrome-free single-document viewer (`packages/feedback-ui`)**, and a **native VS Code / Antigravity inline commenting extension (`packages/vscode-extension`)**—with zero throwaway code and conflict-free parallel tracks.  
> **Authoritative Spec:** [DESIGN.md](./DESIGN.md)

---

## 1. Architecture & Rollout Phases

```text
Wave R0 (Completed Core Simplification & `--stdio-rpc`):
  └─ Minimal v3 specs (`DESIGN.md`, `IMPLEMENTATION_PLAN.md`, `AGENTS.md`, `engineering.md`)
  └─ 2-state `FeedbackDomain` (`open | resolved`, `AuthorKind`, physical delete) + codegen
  └─ `feedback-store` (hard delete + real PNG `blobs.rs` + `gc_unreferenced_blobs`)
  └─ `feedback-app` + `feedback-server` (HTTP `/api/blobs` + full `--stdio-rpc` NDJSON loop)
  └─ `agent-feedback` streamlined CLI + `gc` + `serve --stdio-rpc`
        │
        ▼
Wave R1 (5 Parallel Subagent Tracks — 100% Disjoint Paths):
  ├─ R1-Git:       `crates/feedback-git/**` (GitProvider diffs + multi-format live re-anchoring)
  ├─ R1-Resolvers: `crates/feedback-resolvers/**` (SyncTeX, Typst, Quarto, MarkdownDom, Heuristic)
  ├─ R1-MCP:       `crates/feedback-mcp/**`, `crates/agent-feedback/src/skill.rs` (`rmcp` + `init-skill`)
  ├─ R1-UI:        `packages/feedback-ui/**` (Chrome-free single-doc canvas + 5 viewers + crops)
  └─ R1-VSCode:    `packages/vscode-extension/**` (`CommentController` + CustomEditors + `StdioRpcClient`)
        │
        ▼
Wave R2 (Integration Join, Embedded Build, Cross-Stack E2E & Packaging):
  └─ Wire `feedback-git` & `feedback-resolvers` into `FeedbackService`, `feedback-mcp` into CLI
  └─ `cargo xtask build` (`embed-ui`), cross-stack E2E suite, `xtask dist`, `README.md`
```

---

## 2. Subagent Rules & Anti-Conflict Discipline

1. **Strict Directory Ownership:** Each parallel subagent in Wave R1 modifies **only** its assigned directory paths (`§3`).
2. **Pure-Rust Build:** Never introduce C/C++ FFI crates (`git2`, `openssl-sys`, `pdfium-render`, `synctex-sys`).
3. **Single Source of Truth:** Rust types in `feedback-domain` drive `schemas/` and `packages/feedback-protocol/src/generated/` via `cargo run -p xtask -- codegen [--check]`. Wave R1 tracks treat `feedback-domain`, `feedback-protocol`, `feedback-store`, and `feedback-server` as **frozen**.
4. **Native Frontend Stack:** `packages/feedback-ui` uses plain TypeScript/DOM + `--af-*` CSS variables + `esbuild` + `node:test` (`pdfjs-dist` isolated behind dynamic `import()` in `src/viewers/pdf/`). No React, Tailwind, Monaco, CodeMirror, or Mermaid.
5. **Deterministic Gate Checks:** Every wave ends with exact commands exiting `0`.

---

## 3. Directory Ownership Matrix Across Waves

| Path | Wave R0 (Core Simplification) | Wave R1 (Parallel Tracks) | Wave R2 (Join & Release) |
| :--- | :--- | :--- | :--- |
| `DESIGN.md`, `IMPLEMENTATION_PLAN.md`, `AGENTS.md`, `.agent/rules/engineering.md` | **Wave R0** | Frozen | `README.md` only |
| `crates/feedback-domain/**`, `schemas/**`, `packages/feedback-protocol/**` | **Wave R0** | Frozen | Frozen |
| `crates/feedback-store/**` | **Wave R0** (2-state + `blobs.rs`) | Frozen | Frozen |
| `crates/feedback-app/**`, `crates/feedback-server/**` | **Wave R0** (2-state + `--stdio-rpc` + `/api/blobs`) | Frozen *(trait hooks ready)* | **Wave R2** (5-line provider wiring) |
| `crates/agent-feedback/**` *(excl. `src/skill.rs`)* | **Wave R0** (2-state CLI + `gc` + `--stdio-rpc`) | Frozen | **Wave R2** (wire `mcp`/`init-skill`) |
| `crates/feedback-git/**` | Stub only | **Task R1-Git** | Frozen |
| `crates/feedback-resolvers/**` | Stub only | **Task R1-Resolvers** | Frozen |
| `crates/feedback-mcp/**`, `crates/agent-feedback/src/skill.rs` | Stub only | **Task R1-MCP** | Frozen |
| `packages/feedback-ui/**` | Untouched | **Task R1-UI** | Frozen |
| `packages/vscode-extension/**` | Untouched | **Task R1-VSCode** | Frozen |
| `xtask/**`, `README.md`, `tests/e2e/**` | `xtask/src/codegen.rs` | Frozen | **Wave R2** (`dist`, E2E, docs) |

---

## 4. Detailed Wave Specifications

### Wave R0 — Minimal v3 Spec Rewrite & Core 2-State Simplification *(Completed)*
- **Delivered:**
  1. Rewrote `DESIGN.md`, `IMPLEMENTATION_PLAN.md`, `AGENTS.md`, and `.agent/rules/engineering.md` to v3.
  2. Simplified `feedback-domain` to `FeedbackStatus { Open, Resolved }`, `AuthorKind { User, Agent }`, `CommentMessage`, `StatusCounts`, `FeedbackSummary`, and streamlined request payloads (`ResolveFeedbackRequest { reply?, author, expected_etag? }`, `ReopenFeedbackRequest { reply?, author, expected_etag? }`); regenerated `schemas/` and `packages/feedback-protocol/src/generated/`, and updated `transport.ts` / `viewer.ts`.
  3. Updated `feedback-store` with physical thread deletion on `delete` and real pure-Rust `image` PNG validation, atomic write, `get_blob`, and `gc_unreferenced_blobs` in `blobs.rs`; removed `export.rs` and `import.rs`.
  4. Updated `feedback-app` (with pluggable `GitProvider`, `SourceResolver`, and `AnchorReconciler` hooks) and `feedback-server` (`/api/blobs` routes + full NDJSON `stdio_rpc.rs` server with live `host.event` push and `tokio::io::duplex` tests).
  5. Updated `agent-feedback` CLI (`open`, `serve [--http|--stdio-rpc]`, `list`, `get`, `create`, `reply`, `resolve`, `reopen`, `delete`, `refresh`, `gc`, `init`, `doctor`) and `cli_smoke.rs`.
- **Wave R0 Gate:**
  ```powershell
  cargo run -p xtask -- codegen --check ; cargo test --workspace ; cargo clippy --workspace --all-targets -- -D warnings ; npm --workspace @agent-feedback/protocol run typecheck
  ```

---

### Wave R1 — 5 Parallel Implementation Tracks

#### Task R1-Git — Local Git Diffs & Multi-Format Live Re-Anchoring (`crates/feedback-git/**`)
- Implement `feedback_app::GitProvider` via safe `git status`/`git diff` CLI calls (`GIT_TERMINAL_PROMPT=0`, `--no-ext-diff`, `-- . ':!.agent-feedback'`) across `WorkingTreeVsIndex`, `WorkingTreeVsHead`, `StagedVsHead`, and `CommitRange`, parsing unified patches into `DiffHunk`/`DiffLine` and returning `ArtifactContent::Diff`.
- Implement `feedback_app::AnchorReconciler` covering `TextRange` (prefix/suffix bookends + proximity line drift), `MarkdownBlock` (`pulldown-cmark` heading/block matching), `DiffRange` (`Exact`, `Shifted`, `ModifiedInPlace`, `CommittedInHead`, `Reverted`), and `PdfText` (`lopdf` normalized text extraction + ligature/hyphenation normalization).

#### Task R1-Resolvers — Deterministic & Heuristic Source Tracing (`crates/feedback-resolvers/**`)
- Implement coordinate conversion (`NormRect` + `0°/90°/180°/270°` `ViewportInfo` $\to$ unrotated PDF `bp`, TeX `65781.76 sp/bp`).
- Implement `feedback_app::SourceResolver` pipeline combining `SyncTeXResolver` (pure-Rust `.synctex.gz` via `flate2` + `synctex edit` CLI fallback), `TypstResolver` (`typst-syntax` CST + `#include` graph + heading-scoped quote/figure matcher), `MarkdownQuartoResolver` (`.md`/`.qmd` AST mapper), and `HeuristicTextResolver` (trigram + sliding-window quote matcher) with `(artifact_sha256, path)` LRU caching.

#### Task R1-MCP — Stdio MCP Server & `SKILL.md` (`crates/feedback-mcp/**`, `crates/agent-feedback/src/skill.rs`)
- Implement `rmcp` stdio MCP server exposing `list_feedback`, `get_feedback` (with inline PNG `ImageContent` for `snapshot` and `context_snapshot`), `resolve_feedback`, `reply_feedback`, `reopen_feedback`, `create_feedback`, `delete_feedback`, prompt `address-open-feedback`, and resources `feedback://summary`, `feedback://thread/{id}`, `feedback://blob/{sha256}`.
- Implement `agent-feedback init-skill [--target antigravity|claude|codex|generic]`.
- Piped stdio JSON-RPC integration tests verifying multimodal `ImageContent`, short-ID lookup, `etag` conflict detection, and 2-state lifecycle.

#### Task R1-UI — Chrome-Free Single-Document Viewer (`packages/feedback-ui/**`)
- Replace the Milestone 1 3-pane Studio UI with a **chrome-free single-document canvas**:
  - Zero file tree, zero right-hand inspector drawer, zero 5-tab triage bar, zero `j`/`k`/`a`/`r` dashboard, zero `.html` bundle exporter.
  - Lightweight floating popover thread cards (`open | resolved` badge, chronological comments, reply input, **Resolve**, **Reopen**, **Delete**) anchored directly to inline highlights/pins.
  - Complete all 5 lazy-loaded `ViewerPlugin`s: `PdfViewer` (`pdfjs-dist` `<canvas>` + `TextLayer` + SVG marquee/pin overlay + PNG crop capture + `SourceHint` click navigation), `ImageSvgViewer` (zoom/pan + SVG pin/rect overlay + `<img>`-isolated SVG + `<canvas>` crop), `MarkdownViewer` (rendered preview with `data-source-line` + Raw toggle), `CodeViewer` (gutter `+` + line-range selection), and `DiffViewer` (unified/split diff hunk tables).
  - Update `HttpWsTransport`, `VsCodeWebviewTransport`, and `MockMemoryTransport` to the v3 `FeedbackTransport` contract (`readArtifactBytes`, `uploadBlob`, `readBlobBytes`, 2-state actions).

#### Task R1-VSCode — Thin Native VS Code / Antigravity Extension (`packages/vscode-extension/**`)
- Implement `StdioRpcClient` spawning `agent-feedback serve --stdio-rpc` per workspace (clean `stdin` EOF teardown, `host.event` subscription).
- Implement native `vscode.CommentController` for workspace text/code files and Git diff tabs (`gutter +`, `editor/context` right-click **`Add Comment`**, inline Reply / Resolve / Reopen / Delete).
- Register `CustomReadonlyEditorProvider`s for `.pdf` and raster/SVG images + **`Open Annotated Preview`** for `.md` files mounting `packages/feedback-ui` over `VsCodeWebviewTransport` (loading binary artifacts via `artifact.readBytes` and uploading PNG crops via `blobs.upload`).
- Add status bar open comment counter + **`AgentFeedback: Copy Open Feedback for Agent`** command.

- **Wave R1 Gate:**
  ```powershell
  cargo test --workspace ; cargo clippy --workspace --all-targets -- -D warnings ; npm run typecheck ; npm --workspace @agent-feedback/ui run test
  ```

---

### Wave R2 — Integration Join, Embedded Build, Cross-Stack E2E & Packaging
1. Wire `feedback-git` (`CliGitProvider`, `GitAnchorReconciler`) and `feedback-resolvers` (`PipelineSourceResolver`) into `FeedbackService` (`feedback-app`), and wire `feedback-mcp` into `agent-feedback` (`mcp` + `init-skill`).
2. Build embedded UI assets + VS Code extension (`cargo run -p xtask -- build`) and verify `cargo test --workspace --features feedback-server/embed-ui`.
3. Add cross-stack E2E suite (`tests/e2e/`): CLI + `--stdio-rpc` + `mcp` multimodal `ImageContent` + SyncTeX/Typst source hints + HTTP/WS `open <file>`.
4. Implement `cargo xtask dist` and write `README.md` with quickstart, VS Code usage, MCP config snippets, and Neovim/Zed `--stdio-rpc` notes.

- **Final Release Gate:**
  ```powershell
  cargo run -p xtask -- codegen --check ; cargo run -p xtask -- build ; cargo test --workspace --features feedback-server/embed-ui ; cargo clippy --workspace --all-targets -- -D warnings ; npm run typecheck ; npm --workspace @agent-feedback/ui run test
  ```
