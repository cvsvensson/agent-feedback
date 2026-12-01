# AgentFeedback — Orchestrator Handoff

> **Last Updated:** 2026-12-01  
> **Branch:** `main` (all `v0.3.0` Calm UX code committed cleanly on `main`; only `cargo run --target-dir target/verify -p xtask -- dist` remains to build `dist/agent-feedback-vscode-0.3.0.vsix`)

---

## 1. Orchestrator Role & User Preferences (Read First!)

1. **Delegate Everything:** As Orchestrator, **do not implement code or run heavy tasks yourself**. Delegate coding/architecture to `engineer` subagents (Neon / `pro`) and quick verification/packaging/inspection to `verifier` subagents (Hydrogen / `flash` or `flash_lite`).
2. **Git Hygiene:** Commit in clean, logical chunks with descriptive commit messages once gates pass. Leave the user's untracked `.agent-feedback/` playtest folder untouched unless asked.
3. **Product Philosophy — Radical Minimalism & Calm UX:**
   - **Purpose:** AgentFeedback is **not** a team project-management dashboard or GitHub PR clone. Its sole purpose is making it effortless to drop anchored comments on arbitrary local files (code/text, Git diffs, PDFs, images/SVGs, rendered Markdown) and hand self-contained instructions to an AI agent (**Antigravity** or **Claude Code**).
   - **2-State Lifecycle Only (`open` | `resolved`):** User adds comment (`open`) → Agent fixes the file, posts a short reply, and marks it `resolved` → User reviews **comment-by-comment** with the mouse and only reopens if unhappy.
   - **Ultra-Lean, Zero Framework Lock-In:**
     - **Frontend (`packages/feedback-ui`):** 100% plain TypeScript + native browser DOM (`18.49 KB` gzipped base JS; `pdfjs-dist` isolated in a lazy chunk). Bundled with `esbuild`, tested with Node's built-in `node:test`. **Zero** React, Preact, Vite, Vitest, jsdom, Tailwind, Zustand, Shiki, Mermaid, or unified/remark bloat (`node_modules` has ~5 real packages total).
     - **Backend (`crates/*`):** 100% pure-Rust workspace (zero C/C++ FFI crates like `git2`, `openssl-sys`, `pdfium`, `synctex-sys`). Editor-independent via `--stdio-rpc`, loopback HTTP (`open <file>`), CLI, and stdio MCP (`rmcp`).
   - **Calm Desktop UI Principles (Hard-Won User Feedback):**
     - **User's physical setup:** Crowded split IDE window (~600px code pane next to ~600px PDF/image/Markdown pane), mouse-primary, reviewing comment-by-comment, switching between **Antigravity** and **Claude Code**.
     - **Zero uninvited UI:** Never add selection popups (like Medium's `[+ Comment]` chip when highlighting text to read/`Ctrl+C`), hover-flicker `+` buttons, frosted-glass floating pills (`backdrop-filter`), auto-expanding/collapsing drawers that shift document layout, nested boxes-inside-boxes, or duplicate file/language subbars, and **never change what ordinary left-clicks/drags do**.
     - **UX design discipline:** If further UI design is needed, walk through real usage over time in **plain everyday English** (Designer pass → Skeptic User critic pass; zero HCI textbook name-dropping, zero dogmatic blanket taboos—justify every element purely on real legibility, contrast, and usability).

---

## 2. Critical Windows Sandbox & Build Gotchas

1. **NEVER run `tasklist`:** Inside the Windows sandbox, `tasklist` hangs indefinitely waiting on WMI/RPC.
2. **Sandbox Socket Restriction (`WSAEACCES 10013`):** Standard Sandbox Mode (`BypassSandbox: false`) blocks OS TCP `connect()`. All HTTP, WebSocket, `--stdio-rpc`, and MCP integration tests are already written in-process over `tower::ServiceExt::oneshot` and `tokio::io::duplex` so `cargo test` runs 100% inside the sandbox without `BypassSandbox: true`.
3. **Locked `.exe` Binary (`os error 5`):** When the user has the extension or `agent-feedback` running, `target\debug\agent-feedback.exe` may be locked on Windows. Pass `--target-dir target/verify` to `cargo` commands—and **always delete temporary `target/verify` and `target/dist` folders afterward** so `target/` doesn't accumulate duplicate build dirs.
4. **Zero-Dep `.vsix` Packaging:** Do **not** install `@vscode/vsce` (~150 npm deps). `cargo run --target-dir target/verify -p xtask -- dist` builds the UI, builds the VS Code extension, compiles the release `agent-feedback.exe` with `feedback-server/embed-ui`, stages `dist/agent-feedback.exe`, and packs a spec-compliant `dist/agent-feedback-vscode-<version>.vsix` in pure Rust.

---

## 3. What Is Completed & Committed on `main`

- **`9f7c8df` — Core 2-State Model, Blobs & `--stdio-rpc`:**
  - `crates/feedback-domain` + `xtask codegen` + `packages/feedback-protocol`: Canonical 2-state (`open` | `resolved`) model, `ArtifactAnchor` (`WorkspaceFile`, `GitDiffEntry`, `ExternalArtifact` × `WholeArtifact`, `TextRange`, `DiffRange`, `MarkdownBlock`, `PdfText`, `SpatialRegion`), `SafeRelativePath`, UTF-16 helpers, `ViewerRegistry`, `FeedbackTransport`.
  - `crates/feedback-store`: Per-thread `.agent-feedback/threads/<uuid>.json` (`fd-lock`, `etag` CAS with `serde_json` `float_roundtrip`), content-addressed PNG crops in `.agent-feedback/blobs/<sha256>.png`, and `gc`.
  - `crates/feedback-app` & `crates/feedback-server`: `FeedbackService`, path jailing, `notify` live watcher, `axum` loopback server, and full NDJSON JSON-RPC 2.0 `--stdio-rpc` bridge (`crates/feedback-server/src/stdio_rpc.rs`).
- **`0e8f075` & `50f4cbd` — Git Diffs, Re-Anchoring, Compiler Source Tracing & Native PDF `/Annots`:**
  - `crates/feedback-git`: `CliGitProvider` (`:!.agent-feedback` pathspec exclusion) + live ephemeral re-anchoring across `TextRange`, `MarkdownBlock`, `DiffRange`, and `PdfText`.
  - `crates/feedback-resolvers`: Pure-Rust `SyncTeXResolver` (`.synctex.gz` → `.tex:line`), `TypstResolver` (`typst-syntax` CST → `.typ:line`), `MarkdownQuartoResolver`, `HeuristicTextResolver`, **plus** automatic pure-Rust `lopdf` ingestion (`pdf_annots.rs` + `pdf_sync.rs`) of sticky notes & commented highlights saved in external PDF readers (Edge, Acrobat, Preview, Okular) with deterministic UUIDv5 deduplication!
- **`5535f69` & `cbe12e8` — Stdio MCP Server, CLI, E2E & VSIX Packaging:**
  - `crates/feedback-mcp`: 7 MCP tools (`list_feedback`, `get_feedback` with inline `ImageContent` PNG crops, `resolve_feedback`, `reply_feedback`, `reopen_feedback`, `create_feedback`, `delete_feedback`) + `init-skill`.
  - `crates/agent-feedback`: Unified CLI + cross-stack E2E tests (`56/56` Rust tests passing).
- **`f3e1719`, `110cb51`, `24136a8` — `v0.2.0` UI & VS Code Extension:**
  - Native `vscode.CommentController` (`right-click → Add Feedback Comment` / `Ctrl+Alt+C` across code, text, and Git diffs), Activity Bar **Feedback** sidebar across all file types, opt-in PDF (`agentFeedback.pdfViewer`, `priority: "option"`) & Image (`agentFeedback.imageViewer`) custom editors, and Annotated Markdown Preview.

---

## 4. Latest `v0.3.0` Calm UX Commits (Ready to Package `.vsix`!)

Work was paused right as the `v0.3.0` `.vsix` packaging step began. **100% of the `v0.3.0` implementation is already committed on `main` and verified in unit tests (`29/29` in `@agent-feedback/ui` and `27/27` in `agent-feedback-vscode`)**:

- **Calm Reading Surface (`packages/feedback-ui`):**
  - Removed `.af-floating-pill`, `.af-canvas-controls`, `backdrop-filter`, `.af-gutter-plus` hover flicker, row hover shading, duplicate subbars, and the `76px` Markdown gutter.
  - Single merged `32px` solid `.af-top-strip` hiding `0` counts; PDF defaults to `Fit` width in narrow 600px panes, tracks current page on scroll, preserves relative scroll on zoom, and scrolls directly to exact highlight `y`.
  - Pass-through `.af-spatial-box` (`pointer-events: stroke` + `#N` corner tags) and pass-through PDF text highlights so selecting/copying text inside boxed figures works normally.
  - Right-click `"Comment on Region..."` one-shot crosshair drag (listed first on Images, always shown on PDFs even over selected tick text; ordinary left-drag pan preserved when zoomed and locked/centered when image fits).
- **Movable Cards & Clean Close on Save (`packages/feedback-ui`):**
  - Smart above/below placement measuring real `card.offsetHeight` (`top >= 40px`) + `26px` drag header & non-interactive card padding drag keeping `(dx, dy)` anchor offset across scroll/zoom/typing/updates.
  - `[Cancel]` · `[Save]` · **`[Save & Copy]`** — clicking `Save` or `Save & Copy` closes the box immediately (`selectedThreadId = null`) instead of reopening the thread card.
  - Flat hairline-separated messages, no `140px` crop thumbnail inside popovers (unless drifted), and no `Reply` trap on Resolved cards (`[Reopen]`, `[Reopen & Copy]`, `[🗑]`).
- **Clipboard-First Agent Handoff & Sidebar-Free Stepping (`packages/vscode-extension`):**
  - Single unified untruncated prompt formatter (`packages/vscode-extension/src/prompt-format.ts`) for both Antigravity and Claude Code (includes resolved binary path, workspace, full comments/replies, quote, `source_hints`, `.agent-feedback/blobs/*.png` crop paths, and MCP/CLI `resolve` commands).
  - Status bar `$(clippy) Copy N open`, sidebar/thread `Copy`, and native VS Code inline composer `Save & Copy`.
  - Workspace-wide `‹ 2/4 ›` Prev/Next stepping (`Alt+[` / `Alt+]`) on floating cards and native VS Code comment headers so the 260px sidebar can stay closed during 600px+600px split review; `Resolved (M)` sorted by `updated_at` descending with `"↳ Agent: ..."` up front.

---

## 5. Immediate Next Steps to Resume

1. **Delegate a `verifier` subagent (`flash`) to build `dist/agent-feedback-vscode-0.3.0.vsix` & run final Rust verification gates (`BypassSandbox: false`, no `tasklist`):**
   ```powershell
   cargo run --target-dir target/verify -p xtask -- dist
   cargo run --target-dir target/verify -p xtask -- codegen --check
   cargo test --workspace --features feedback-server/embed-ui --target-dir target/verify
   cargo clippy --workspace --all-targets --features feedback-server/embed-ui --target-dir target/verify -- -D warnings
   Remove-Item -Recurse -Force target/verify, target/dist -ErrorAction SilentlyContinue
   ```
2. **Playtest Handoff to User:**
   Point the user to `dist/agent-feedback-vscode-0.3.0.vsix` (`Extensions: Install from VSIX...` → **Reload Window**) to test the calm UI, draggable cards, `Save & Copy`, and `‹ 2/4 ›` stepping in their real side-by-side workflow, and iterate on any feedback they find.
