# AgentFeedback Engineering Rules

These rules apply to all agents modifying `AgentFeedback`:

1. **Layer Boundaries (Rust):**
   - `feedback-domain`: Pure types, validation, coordinate conversions, and state transitions only. No `std::fs`, `std::net`, `tokio`, or `std::process`.
   - `feedback-store`, `feedback-git`, `feedback-resolvers`: Trait-abstracted infrastructure (`FeedbackStore`, `GitProvider`, `SourceResolver`). No transport/HTTP/MCP logic.
   - `feedback-app`: `FeedbackService` orchestration, path jailing, and event broadcasting.
   - `feedback-server`, `feedback-mcp`, `agent-feedback`, `vscode-extension`: Thin adapters with zero duplicated business rules.

2. **Frontend Framework Independence & Bundle Budget:**
   - `packages/feedback-protocol`: Framework-free TypeScript only.
   - `packages/feedback-ui/src/core/`: Zero-dependency TypeScript for store, sync, triage, keyboard loop (`j`/`k`/`a`/`r`), diff hunk parsing, selection math, and bundle patching. Zero React or UI imports.
   - `packages/feedback-ui/src/ui/`: Thin React view skin subscribing via `useSyncExternalStore`, styled with native CSS (`--af-*` custom properties, Grid/Flexbox).
   - `packages/feedback-ui/src/viewers/<kind>/`: Single-purpose lazy-loaded (`import()`) adapter modules isolating `pdfjs-dist`, `katex`, and syntax grammars so initial Studio bundle stays `< 80 KB` gzipped.
   - Do not introduce Monaco, CodeMirror, MUI, Tailwind CSS, Zustand, Mermaid, or heavy diff widget dependencies.

3. **Polymorphism & Canonical Schema:**
   - Extend via `ArtifactTarget` + `AnchorSelector`, `ViewerRegistry`, `FeedbackTransport`, and `ResolverPipeline` rather than ad-hoc branching.
   - Generate `schemas/` and `packages/feedback-protocol/src/generated/` solely via `cargo run -p xtask -- codegen`. Never hand-edit generated outputs.
   - Never introduce C/C++ FFI Rust dependencies (`git2`, `openssl-sys`, `pdfium-render`, `synctex-sys`).
   - Keep `.agent-feedback/threads/<uuid>.json` anchors immutable; compute re-anchoring ephemerally.

4. **Verification Before Handoff:**
   - Verify `cargo test --workspace`, `cargo run -p xtask -- codegen --check`, `npm run typecheck`, and `npm --workspace @agent-feedback/ui run test` as applicable to your task.
