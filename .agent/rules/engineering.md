# AgentFeedback Engineering Rules

These rules apply to all agents modifying `AgentFeedback`:

1. **Layer Boundaries (Rust):**
   - `feedback-domain`: Pure types, validation, coordinate conversions, and 2-state (`open | resolved`) transitions only. No `std::fs`, `std::net`, `tokio`, or `std::process`.
   - `feedback-store`, `feedback-git`, `feedback-resolvers`: Trait-abstracted infrastructure (`FeedbackStore`, `BlobStore`, `GitProvider`, `AnchorReconciler`, `SourceResolver`). No HTTP/MCP/RPC/UI logic.
   - `feedback-app`: `FeedbackService` orchestration, path jailing, and event broadcasting.
   - `feedback-server`, `feedback-mcp`, `agent-feedback`, `vscode-extension`: Thin adapters with zero duplicated business rules.

2. **Frontend Framework Independence & Bundle Budget:**
   - `packages/feedback-protocol`: Framework-free TypeScript only.
   - `packages/feedback-ui/src/core/`: Zero-dependency TypeScript for single-document state, sync, diff hunk parsing, and selection math. Zero UI-framework imports.
   - `packages/feedback-ui/src/ui/`: Chrome-free single-document canvas and inline/popover thread cards using native TypeScript/DOM (`HTMLElement` + `--af-*` custom properties, Grid/Flexbox). No 3-pane file tree, no inspector drawer, no triage dashboard.
   - `packages/feedback-ui/src/viewers/<kind>/`: Single-purpose lazy-loaded (`import()`) adapter modules isolating `pdfjs-dist` and optional parsers so initial bundle stays `< 80 KB` gzipped. Built with `esbuild`, tested with `node:test`.
   - Do not introduce React, Monaco, CodeMirror, MUI, Tailwind CSS, Zustand, Mermaid, or heavy diff widget dependencies.

3. **Polymorphism & Canonical Schema:**
   - Extend via `ArtifactTarget` + `AnchorSelector`, `ViewerRegistry`, `FeedbackTransport`, and `ResolverPipeline` rather than ad-hoc branching.
   - Generate `schemas/` and `packages/feedback-protocol/src/generated/` solely via `cargo run -p xtask -- codegen`. Never hand-edit generated outputs.
   - Never introduce C/C++ FFI Rust dependencies (`git2`, `openssl-sys`, `pdfium-render`, `synctex-sys`).
   - Keep `.agent-feedback/threads/<uuid>.json` anchors immutable; compute re-anchoring ephemerally; physically delete `<uuid>.json` on `delete`.

4. **Verification Before Handoff:**
   - Verify `cargo test --workspace`, `cargo run -p xtask -- codegen --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `npm run typecheck`, and `npm --workspace @agent-feedback/ui run test` as applicable to your task.
