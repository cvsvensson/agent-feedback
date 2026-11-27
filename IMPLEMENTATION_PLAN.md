# AgentFeedback — Prototype-First Subagent Implementation Plan

> **Purpose:** An executable, milestone-gated playbook for an **Orchestrator Agent** coordinating **Subagents** to deliver a **working interactive UI prototype on simple text/code & Markdown files first** (so the human can test and refine the UX early), then incrementally lighting up Git diffs, PDFs/images, MCP, compiler source-tracing, single-file HTML sharing, and the VS Code extension **without throwaway code or merge conflicts**.  
> **Authoritative Spec:** [DESIGN.md](./DESIGN.md)

---

## 1. Rollout Philosophy: Walking Skeleton First, Zero Throwaway Code

Instead of a horizontal waterfall where the UI only becomes runnable at the very end, implementation is organized into **4 Vertical Milestones** with an explicit **Human UX Playtest Checkpoint** right after Milestone 1:

```text
Milestone 1 (Waves 0–1): Runnable Prototype on Text, Code & Markdown
  └─ `agent-feedback open` (Browser Studio) + CLI (`list`/`address`/`resolve`)
  └─ Full Triage Bar, Keyboard Loop (`j`/`k`/`a`/`r`), Live WebSocket Sync
  ★ HUMAN UX CHECKPOINT: User tests interface & workflow on real files ★
        │
        ▼ (incorporate any UI/UX tweaks before scaling out)
Milestone 2 (Wave 2 — Parallel): Git Diffs + PDF/Image Overlays + Stdio MCP
  ├─ 2A: Local Git Diff Viewer + Text/Diff Re-Anchoring Engine
  ├─ 2B: PDF.js + Image/SVG Viewers + `<canvas>` PNG Crops (`blobs/*.png`)
  └─ 2C: Stdio MCP Server (`rmcp` + multimodal `ImageContent`) + `init-skill`
        │
        ▼
Milestone 3 (Wave 3 — Parallel): Source Tracing + Single-File HTML + VS Code
  ├─ 3A: SyncTeX, Typst & Markdown/Quarto Source Resolvers (`→ file:line`)
  ├─ 3B: Standalone `file://` Single-File `.html` Export & Collaborator `import`
  └─ 3C: Thin VS Code Extension (`CommentController`, TreeView, CustomEditors)
        │
        ▼
Milestone 4 (Wave 4): Cross-Stack E2E Hardening, Packaging & Docs
```

**Why nothing in Milestone 1 is throwaway:**
- Wave 0 defines the **complete** `feedback-domain` schema (`DESIGN.md §3`) and `FeedbackTransport` / `ViewerPlugin` interfaces (`DESIGN.md §6.1–6.2`) upfront.
- Milestone 1 simply registers the two simplest `ViewerPlugin`s (`CodeViewer` and `MarkdownViewer`) in the real `ViewerRegistry` over the real per-thread `.agent-feedback/threads/<uuid>.json` store and `axum` HTTP/WebSocket server. Later milestones plug into those exact registries and traits.

---

## 2. Orchestrator Rules & Subagent Discipline

### 2.1 Budget-Aware Model Routing (Zero Carbon Subagent Spend)
- **Neon-Tier (`pro`) Subagents — Architecture, Core UX & Complex Algorithms:**
  - Wave 0 (`feedback-domain` state machine & `feedback-protocol` contracts)
  - Task 1A (Vertical backend slice: per-thread store, locks, `etag` CAS, `axum` HTTP+WS server)
  - Task 1B (Core `feedback-ui` shell, triage UX, `CodeViewer`, `MarkdownViewer`)
  - Tasks 2A (`feedback-git` + `DiffViewer` + re-anchoring), 2B (`PdfViewer` + `ImageSvgViewer` + crops), 2C (`feedback-mcp`)
  - Tasks 3A (`feedback-resolvers`), 3B (`file://` single-file HTML bundle & `import` merge), 3C (`vscode-extension`)
  - Wave 4 (Cross-stack E2E suite)
- **Hydrogen-Tier (`flash`) Subagents — Mechanical Scaffolding, CLI Plumbing & Docs:**
  - Task 0A (Workspace manifests & deterministic test fixtures)
  - Task 1C (Thin `clap` CLI subcommands over `FeedbackService` + `xtask build` wiring)
  - Task 4B (`README.md`, `xtask dist`, release scripts)

### 2.2 Anti-Conflict Rules for Parallel Subagents (MANDATORY)
1. **Root Manifests Locked in Wave 0:** Root `Cargo.toml` (`[workspace.dependencies]` + all 8 crate stubs + `xtask`), root `package.json` (`npm` workspaces: `["packages/*"]`), and `tsconfig.base.json` are created in Wave 0. Parallel subagents **must only modify files inside their assigned directory**.
2. **Use `npm` Workspaces & Pure-Rust Crates:**
   - Standardize frontend scripts on `npm --workspace <pkg> run ...` (works out-of-the-box with local Node/npm; no `pnpm` required).
   - Never add C/C++ FFI crates (`git2`, `openssl-sys`, `pdfium-render`, `synctex-sys`).
   - Gate `rust-embed` behind `feedback-server`'s `embed-ui` Cargo feature (falling back to `AGENT_FEEDBACK_DEV_UI_DIR` or a minimal dev stub when disabled) so `cargo test --workspace` works before frontend assets are compiled.
3. **Deterministic Gate Checks:** Every wave ends with exact shell commands that must exit `0` before the Orchestrator advances.

---

## 3. Directory Ownership Matrix Across Waves

| Path | Milestone 1 (Prototype) | Milestone 2 (Artifacts & MCP) | Milestone 3 (Sharing, Tracing & IDE) |
| :--- | :--- | :--- | :--- |
| Root `Cargo.toml`, `package.json`, `fixtures/**` | **Wave 0** | Frozen | Frozen |
| `crates/feedback-domain/**`, `schemas/**`, `packages/feedback-protocol/**` | **Wave 0** | Frozen | Frozen |
| `crates/feedback-store/**` | **Task 1A** (threads, locks, `etag`) | **Task 2B** (adds PNG blob store) | **Task 3B** (adds HTML/MD export & `import`) |
| `crates/feedback-app/**`, `crates/feedback-server/**` | **Task 1A** (files, HTTP+WS, watchers) | **Task 2A** (wires git diffs & reanchor) | **Task 3C** (adds `--stdio-rpc` loop) |
| `crates/agent-feedback/**`, `xtask/**` | **Task 1C** (CLI core + `open` + `xtask build`) | **Task 2C** (wires `mcp` & `init-skill`) | **Task 3B** (wires `export` & `import` flags) |
| `packages/feedback-ui/src/{core,ui,transports,viewers/code,viewers/markdown}/**` | **Task 1B** (Headless Core + UI + Code/MD) | UX polish only | **Task 3B** (adds `BundleOfflineTransport` + `build:bundle`) |
| `crates/feedback-git/**`, `packages/feedback-ui/src/viewers/diff/**` | Stub only | **Task 2A** (Diffs + Re-anchoring) | Frozen |
| `packages/feedback-ui/src/viewers/{pdf,image}/**` | Stub only | **Task 2B** (PDF.js + Image/SVG + `<canvas>` crops) | Frozen |
| `crates/feedback-mcp/**` | Stub only | **Task 2C** (`rmcp` stdio server) | Frozen |
| `crates/feedback-resolvers/**` | Stub only | Stub (`MarkdownDom` only) | **Task 3A** (SyncTeX, Typst, Quarto, Heuristic) |
| `packages/vscode-extension/**` | Stub only | Stub only | **Task 3C** (Thin VS Code Adapter) |

*(Notice that within **every** parallel wave—Wave 1 `[1A, 1B]`, Wave 2 `[2A, 2B, 2C]`, and Wave 3 `[3A, 3B, 3C]`—concurrent subagents own **100% disjoint file paths**.)*

---

## 4. Detailed Wave-by-Wave Execution Plan

---

## MILESTONE 1: Working Interactive Prototype (Text, Code & Markdown)

> **Target Outcome:** Within two fast waves, the user can run `agent-feedback open` in any project folder, browse workspace files in the Browser Studio, highlight lines in code files or blocks in rendered Markdown, leave comments, run CLI/agent commands (`list`, `reply`, `address`), see real-time WebSocket updates in the browser, and test the two-step `Addressed` → `Approve & Resolve` (`j`/`k`/`a`/`r`) triage interface!

### Wave 0 — Workspace Scaffolding, Canonical Domain & Shared Contracts
- **Sequential Steps (or 0A → 0B):**
  1. **Task 0A — *Workspace & Fixture Bootstrap* (Hydrogen/`flash`):**
     - Create Cargo workspace (`Cargo.toml`, `resolver = "2"`) with all 8 crates (`feedback-domain`, `feedback-store`, `feedback-git`, `feedback-resolvers`, `feedback-app`, `feedback-mcp`, `feedback-server`, `agent-feedback`) + `xtask`, declaring all `[workspace.dependencies]`.
     - Create npm workspace (`package.json`, `tsconfig.base.json`) with `@agent-feedback/protocol`, `@agent-feedback/ui`, and `agent-feedback-vscode`, installing React 19, Vite, Vitest, `shiki`, `@tanstack/react-virtual`, `unified`/`remark-parse`/`remark-gfm`/`remark-math`/`remark-rehype`/`rehype-katex`/`rehype-sanitize`, `pdfjs-dist`, `vite-plugin-singlefile`, `fflate`, and `lucide-react` (zero Zustand, Tailwind CSS, Mermaid, or heavy diff widget dependencies).
     - Generate deterministic fixtures in `fixtures/artifacts/` (`sample.rs`, `sample.py`, `sample.md`, `sample.typ`, `sample.tex`, `sample.pdf`, `sample.synctex.gz`, `sample.png`, `sample.svg`).
  2. **Task 0B — *Domain Model, State Machine & Protocol Codegen* (Neon/`pro`):**
     - Implement `crates/feedback-domain` (`DESIGN.md §3`): `FeedbackItem`, all `ArtifactTarget` & `AnchorSelector` variants, `SafeRelativePath`, UUIDv4 `short_id` prefix helper, UTF-8 ↔ UTF-16 `LineSpan` helpers, and the author-aware 4-state `FeedbackStatus` state machine (`Open`, `NeedsClarification`, `Addressed`, `Resolved`).
     - Implement `cargo xtask codegen [--check]` exporting JSON Schemas (`schemas/`) and TypeScript types (`packages/feedback-protocol/src/generated/`), plus `FeedbackTransport`, `ViewerPlugin`, and `HostEvent` contracts in `packages/feedback-protocol`.
     - Exhaustive domain state-transition and validation unit tests.
- **Wave 0 Gate:**
  ```powershell
  cargo test -p feedback-domain ; cargo run -p xtask -- codegen --check ; npm --workspace @agent-feedback/protocol run typecheck
  ```

---

### Wave 1 — Parallel Prototype Build (Backend Slice + UI Studio Slice)

#### Wave 1a (2 Parallel Subagents):

1. **Task 1A — *Prototype Backend: Per-Thread Store, App Service & HTTP/WS Server* (Neon/`pro`)**
   - **Owned Paths:** `crates/feedback-store/**`, `crates/feedback-app/**`, `crates/feedback-server/**`
   - **Deliverables:**
     - `DiskFeedbackStore` (`crates/feedback-store`): `.agent-feedback/threads/<uuid>.json` deterministic 2-space LF JSON, `.locks/threads/<uuid>.lock` (`fd-lock`), content-hash `etag` CAS (`Conflict` on mismatch), atomic temp-file write + rename with Windows retry, `.gitignore`/`.gitattributes` creation, and `short_id` lookup.
     - `FeedbackService` (`crates/feedback-app`): Workspace text/code/Markdown file discovery (respecting `.gitignore`, excluding `.git`/`node_modules`/`target`/`.agent-feedback`, strict path jailing), auto-populating `TextQuote` (`exact`, `prefix`, `suffix`) when creating `TextRange` comments, exact/simple quote shift status check, and `notify` watcher broadcasting `store.updated` & `artifact.changed` events.
     - `feedback-server` (`crates/feedback-server`): `axum` loopback HTTP REST + `/api/events` WebSocket server (`127.0.0.1`), random session `#token=<secret>` bearer auth + strict loopback `Origin`/`Host` check, and `rust-embed` static serving (`embed-ui` feature + `AGENT_FEEDBACK_DEV_UI_DIR` dev fallback).
     - Integration tests verifying concurrent store writes, HTTP auth protection, path-traversal `403`, and live WebSocket `store.updated` broadcast when a thread changes on disk.

2. **Task 1B — *Prototype Frontend: Headless Core, Thin Studio Skin, Code & Markdown Viewers* (Neon/`pro`)**
   - **Owned Paths:** `packages/feedback-ui/**`
   - **Deliverables:**
     - **Headless Core (`src/core/`):** Zero-dependency TypeScript store, server sync, triage filtering, keyboard navigation (`j`/`k`/`a`/`r`), line-selection math, and diff hunk parser (zero React or UI-framework imports).
     - **Thin Studio Skin (`src/ui/`):** Clean, responsive dark/light React 19 view layer subscribing to `src/core/` via native `useSyncExternalStore` and styled with native CSS (`--af-*` custom properties, Grid/Flexbox; initial Studio JS `< 80 KB` gzipped):
       - **Left Sidebar:** Switchable **Files** tree (with open-comment count pills) and **Threads** list (grouped by file or status).
       - **Top PR Triage Bar:** Live count tabs (`All`, `Open`, `Needs Clarification`, **`Addressed (N)`**, `Resolved`), keyboard navigation (`j`/`k` next/prev thread, `a` **Approve & Resolve** and advance, `r` focus reply/reopen), and bulk **"Resolve All Addressed"** button.
       - **Inline & Drawer Threads:** Crisp thread cards showing status pill, severity tag, author (`Human` vs `Agent`), `AddressedInfo` summary card, reply composer, and **Approve & Resolve** / **Reopen** actions.
     - **Transports:** `HttpWsTransport` (reads `#token=` from URL hash, REST calls + live WS event subscription) and `MockMemoryTransport` (seeded with `fixtures/` for instant UI component tests).
     - **`CodeViewer` Plugin (`src/viewers/code/`):** Framework-agnostic DOM adapter / wrapper using virtualized native HTML line table (`@tanstack/react-virtual`) + lazy-loaded `shiki/core` JS regex highlighter (`rs`, `ts`, `tsx`, `js`, `py`, `json`, `toml`, `typ`, `tex`, `md`, `sh`), hover gutter `+` button, click/shift-click or drag multi-line range selection, floating comment composer, and inline thread card expansion right beneath anchored lines.
     - **`MarkdownViewer` Plugin (`src/viewers/markdown/`):** Lazy-loaded `unified` + `remark-gfm` + `remark-math` + `rehype-katex` (`.woff2`-only fonts) + `rehype-sanitize` + AST `data-source-line` injector (fenced `mermaid` blocks rendered cleanly as code). Supports **Rendered Preview ↔ Raw Source** toggle; selecting text or clicking a paragraph/heading/table block's gutter `+` in Rendered Preview anchors a `MarkdownBlock` synced directly to raw `.md` line numbers!
     - Vitest tests for `src/core/` state/triage/selection, `ViewerRegistry`, `CodeViewer` line selection, and `MarkdownViewer` `data-source-line` anchoring + XSS sanitization.

#### Wave 1b (Sequential Join — 1 Fast Subagent):

3. **Task 1C — *CLI Entrypoint (`open` + Triage Commands) & Embedded Prototype Build* (Hydrogen/`flash` or Neon/`pro`)**
   - **Owned Paths:** `crates/agent-feedback/**`, `xtask/**`
   - **Deliverables:**
     - Wire `agent-feedback` CLI (`clap`) over `FeedbackService`: `open [path] [--port N] [--no-browser]`, `serve --http <addr>`, `list`, `get <id>`, `create`, `reply <id>`, `address <id> --summary ...`, `resolve <id>`, `bulk-resolve`, `reopen <id>`, `delete <id>`, `init [--private]`, `doctor` (all supporting `--json` and exit codes `0..6`).
     - Wire `cargo xtask build` to run `npm --workspace @agent-feedback/ui run build:app` and `cargo build -p agent-feedback --features feedback-server/embed-ui`.
     - Smoke E2E test (`assert_cmd` + HTTP probe): start `agent-feedback serve --http 127.0.0.1:0` in a single test, verify `/` serves the embedded Studio HTML, create a comment on `sample.md` and `sample.rs`, run `agent-feedback address <short_id> --summary "Fixed typo" --json`, verify status is `addressed`, and run `agent-feedback resolve <short_id> --json`.

- **Wave 1 Gate (End of Milestone 1):**
  ```powershell
  cargo run -p xtask -- build ; cargo test --workspace --features feedback-server/embed-ui ; npm --workspace @agent-feedback/ui run test
  ```

> ### ★ HUMAN UX PLAYTEST CHECKPOINT (Pause Here!)
> Once Wave 1 passes its gate, the Orchestrator **starts `agent-feedback open` (outside sandbox so the user's browser can reach `localhost`)** or instructs the user to run `.\target\debug\agent-feedback.exe open`, and asks the user to test:
> 1. Browsing & commenting on code files (`sample.rs`, `DESIGN.md`) and rendered Markdown.
> 2. Simulating an agent round (having the agent address open comments via CLI while the user watches them flip to **`Addressed`** live in the browser!).
> 3. Stepping through `Addressed` comments with `j`/`k`/`a` to approve or reopen them.
>
> **Incorporate any UI/UX layout or workflow feedback from the user here before fanning out Milestone 2!**

---

## MILESTONE 2: Rich Artifacts (Git Diffs, PDFs, Images) & MCP Agent Server

> **Target Outcome:** Expand the validated Studio interface in **3 parallel tracks** so users can review local Git diffs (like a local PR), highlight and draw boxes on PDFs and plots/images (with automatic PNG crops), and connect any MCP-capable coding agent (`agent-feedback mcp` + `SKILL.md`).

### Wave 2 — 3 Parallel Subagents (100% Disjoint Paths)

#### Task 2A — Local Git Diff Review & Multi-Format Re-Anchoring Engine (Neon/`pro`)
- **Owned Paths:** `crates/feedback-git/**`, `packages/feedback-ui/src/viewers/diff/**` *(plus minimal wiring in `crates/feedback-app` / `ViewerRegistry` at Wave 2 join)*
- **Deliverables:**
  1. `CliGitProvider` (`crates/feedback-git`): Safe `git status`/`git diff` execution (`GIT_TERMINAL_PROMPT=0`, `--no-ext-diff`, `:!.agent-feedback` path exclusion) across `WorkingTreeVsIndex`, `WorkingTreeVsHead`, `StagedVsHead`, and `CommitRange` (`base..head`).
  2. Full Re-Anchoring Engine (`DESIGN.md §4.4`): Prefix/suffix bookend + proximity line-drift matcher for `TextRange`, AST heading+block re-anchoring for `MarkdownBlock`, working-tree hunk evolution tracking for `DiffRange` (`Exact`, `Shifted`, `ModifiedInPlace`, `CommittedInHead`, `Reverted`), and NFKC/de-hyphenated quote re-anchoring for `PdfText`.
  3. `DiffViewer` Plugin (`src/viewers/diff/`): Native HTML unified & split side-by-side line/hunk tables sharing `src/core/` diff-hunk parsing and selection primitives (zero external diff widget library), commenting on deleted (`old`), added (`new`), or `context` lines, diff-basis switcher in sidebar (`Uncommitted`, `Staged`, `Branch vs main`), and one-click **"View Diff Since Comment"** inside `Addressed` cards.

#### Task 2B — PDF.js & Image/SVG Viewers + `<canvas>` PNG Crop Pipeline (Neon/`pro`)
- **Owned Paths:** `packages/feedback-ui/src/viewers/{pdf,image}/**`, `crates/feedback-store/src/blobs.rs`
- **Deliverables:**
  1. Content-addressed blob store (`crates/feedback-store/src/blobs.rs`): `.agent-feedback/blobs/<sha256>.png` atomic writer, pure-Rust `image` PNG bounds/size validator (`<= 1568px`, `<= 2 MiB`), unreferenced blob `gc`, and REST `/api/blobs/:sha256` binary upload/serving.
  2. `PdfViewer` Plugin (`pdfjs-dist`): HiDPI `<canvas>` + selectable `TextLayer` (capturing `PdfPageHighlight` normalized rects + `ViewportInfo` in `bp` + `quote` + nearest outline heading) + marquee `SpatialRegion` box tool + offscreen `<canvas>` PNG crop & annotated page context thumbnail capture + **Before (saved crop) vs. Current (re-rendered PDF slice)** toggle on `Addressed` items.
  3. `ImageSvgViewer` Plugin: Smooth cursor-centered zoom/pan stage + normalized SVG pin (`Geometry2D::Point`) and box (`Geometry2D::Rect`) overlays + `<img>`-isolated `.svg` rendering + `<canvas>` crop capture.

#### Task 2C — Stdio MCP Server (`rmcp`) & `SKILL.md` Generator (Neon/`pro`)
- **Owned Paths:** `crates/feedback-mcp/**`, `crates/agent-feedback/src/skill.rs`
- **Deliverables:**
  1. `rmcp` stdio server (`agent-feedback mcp`) implementing all 7 tools (`list_feedback`, `get_feedback`, `address_feedback`, `reply_feedback`, `reopen_feedback`, `create_feedback`, `refresh_feedback`), 2 prompts (`address-open-feedback`, `self-review-diff`), and 3 resources (`DESIGN.md §7.1`).
  2. Multimodal `ImageContent` (`image/png` base64) delivery on `get_feedback` for `snapshot` and `context_snapshot` (while keeping `list_feedback` strictly base64-free).
  3. `agent-feedback init-skill [--target antigravity|claude|codex|generic]` emitting a ready-to-use `SKILL.md`.
  4. Piped stdio JSON-RPC integration tests verifying multimodal `ImageContent`, short-ID resolution, `etag` conflict detection, and rejection of agent `resolve`.

- **Wave 2 Gate:**
  ```powershell
  cargo run -p xtask -- build ; cargo test --workspace --features feedback-server/embed-ui ; npm --workspace @agent-feedback/ui run test
  ```

---

## MILESTONE 3: Source Tracing, Single-File HTML Sharing & VS Code Extension

> **Target Outcome:** Add deterministic compiler inverse-search (`→ file:line` badges on PDFs), portable zero-install `.html` bundles with offline advisor `.json` round-trips, and the thin native VS Code extension in **3 parallel tracks**.

### Wave 3 — 3 Parallel Subagents (100% Disjoint Paths)

#### Task 3A — Compiler Source-Tracing Engine (`crates/feedback-resolvers/**`, Neon/`pro`)
- **Deliverables:**
  1. Coordinate conversion math (`NormRect` + `0°/90°/180°/270°` `ViewportInfo` → unrotated `bp`, TeX `65781.76 sp/bp`) + `ResolverPipeline` with `artifact_sha256` LRU caching (`DESIGN.md §5`).
  2. `SyncTeXResolver` (pure-Rust `.synctex.gz` parser via `flate2` + `synctex edit` CLI fallback, Windows path-colon safe).
  3. `TypstResolver` (`typst-syntax` CST + `#include` root discovery + heading-scoped normalized quote/figure-caption matcher, plus feature-gated `typst-exact` `typst_ide::jump_from_click` hook).
  4. `MarkdownQuartoResolver` (`.md`/`.qmd` AST frontmatter/citation/macro stripper with exact `char -> line` map + PDF ligature/hyphenation normalizer) and `HeuristicTextResolver`.
  5. Wire clickable `SourceHint` jump badges in `PdfViewer` so clicking `→ sample.tex:14` opens `CodeViewer` (or VS Code editor) scrolled directly to line 14.

#### Task 3B — Single-File `.html` Bundle & Idempotent Collaborator `import` (Neon/`pro`)
- **Owned Paths:** `crates/feedback-store/src/{export,import}.rs`, `packages/feedback-ui/src/transports/bundle.ts`, Vite single-file config
- **Deliverables:**
  1. `vite.bundle.config.ts` (`vite-plugin-singlefile`) compiling `dist/bundle-template.html` with 3-tier `file://`-safe PDF.js worker fallback (`globalThis.pdfjsWorker = PdfWorkerModule` under `file://`), `.woff2`-only KaTeX fonts, and `SafeStorageAdapter` (graceful Safari `file://` `SecurityError` fallback + warning banner + `beforeunload` guard).
  2. Pure-Rust `agent-feedback export --format html|markdown|json [--crop-only]` injecting `#af-bundle-payload` (`gzip+base64`) and lazy `.af-binary-asset` blocks into the embedded template (`DESIGN.md §6.4`).
  3. Offline reviewer comment/reply authoring inside exported `.html` + `<a download>` `FeedbackPatchBundle` `.json` export + idempotent `agent-feedback import <patch.json>` with UUID deduplication, tombstone safety, PNG verification, and causal status reconciliation (`DESIGN.md §4.3`).

#### Task 3C — Thin VS Code Extension Adapter (`packages/vscode-extension/**`, Neon/`pro`)
- **Owned Paths:** `packages/vscode-extension/**`, `crates/feedback-server/src/stdio_rpc.rs`
- **Deliverables:**
  1. `agent-feedback serve --stdio-rpc` NDJSON JSON-RPC 2.0 transport in `feedback-server` + `StdioRpcClient` in the extension host (auto-restart, clean stdin EOF shutdown).
  2. Native `vscode.CommentController` inline gutter threads for workspace files and Git diffs (`Open`, `Needs Clarification`, `Addressed`, `Resolved`).
  3. Unified Sidebar `TreeDataProvider` + commands (`Open Review Studio`, `Export HTML Bundle`, `Import Collaborator Patch`, `Resolve All Addressed`, `Copy Open Feedback as Prompt`) + `CustomReadonlyEditorProvider`s mounting `feedback-ui` via `VsCodeWebviewTransport` for `.pdf` and image files.

- **Wave 3 Gate:**
  ```powershell
  cargo run -p xtask -- build ; cargo test --workspace --features feedback-server/embed-ui ; npm run --workspaces --if-present typecheck ; npm run --workspaces --if-present test
  ```

---

## MILESTONE 4: End-to-End Verification, Packaging & Polish

### Wave 4 — Cross-Stack E2E & Release Packaging
- **Task 4A — *Cross-Stack & Headless Browser E2E Suite* (`tests/e2e/**`, Neon/`pro`):**
  1. **Full Review Loop E2E:** Temp Git repo with `.rs`, `.md`, `.pdf` + `.synctex.gz`, and `.png` → create comments across all 5 viewers → run `agent-feedback mcp` batch round (`list_feedback` → `get_feedback` asserting valid `ImageContent` PNG + SyncTeX `sample.tex` hint → `reply_feedback` → human reply auto-reopening → `address_feedback`) → human `bulk-resolve`.
  2. **`file://` Bundle Round-Trip E2E:** Export `review.html` → open `file:///.../review.html` in headless Chromium/Playwright → assert zero console/CORS/worker errors, all overlays visible, author offline collaborator comment + reply → download `.json` patch → run `agent-feedback import` twice and assert idempotent merge (`0` duplicates).
- **Task 4B — *Packaging & User Documentation* (`README.md`, `xtask/src/dist.rs`, Hydrogen/`flash`):**
  1. `cargo xtask dist` building release `agent-feedback` binary + staging `packages/vscode-extension/bin/` for `.vsix` packaging.
  2. Comprehensive `README.md` with quickstart, Browser Studio shortcuts, HTML sharing guide, MCP JSON snippets (Antigravity, Claude Code, Cursor, VS Code), and `init-skill` usage.

- **Final Release Gate:**
  ```powershell
  cargo run -p xtask -- codegen --check ; cargo run -p xtask -- build ; cargo test --workspace --features feedback-server/embed-ui ; cargo clippy --workspace --all-targets -- -D warnings ; npm run --workspaces --if-present typecheck ; npm run --workspaces --if-present test
  ```
