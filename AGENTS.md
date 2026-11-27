# AgentFeedback — Repository Engineering Rules

> **Authoritative Specs:** [DESIGN.md](./DESIGN.md) · [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) · [.agent/rules/engineering.md](./.agent/rules/engineering.md)

## 1. Strict Separation of Concerns & Layering
- **`crates/feedback-domain` (Layer 0):** Pure domain types, structural validation (`ArtifactAnchor::validate`), coordinate helpers, and the author-aware 4-state `FeedbackStatus` state machine. **Zero** filesystem, network, or process I/O.
- **`crates/feedback-store`, `feedback-git`, `feedback-resolvers` (Layer 1):** Focused infrastructure behind explicit traits (`FeedbackStore`, `GitProvider`, `SourceResolver`). Keep per-thread JSON persistence, advisory locks, Git CLI wrappers, and source-tracing resolvers isolated from HTTP/MCP/UI concerns.
- **`crates/feedback-app` (Layer 2):** Application orchestration (`FeedbackService`), workspace artifact discovery, strict path jailing (`SafeRelativePath`), and the live `notify` event bus.
- **`crates/feedback-server`, `feedback-mcp`, `crates/agent-feedback`, `packages/vscode-extension` (Layers 3–4):** Thin transport, CLI, and IDE adapters delegating all business rules to `FeedbackService`. Never duplicate state-machine or validation logic in adapters.

## 2. Framework Independence & Frontend Leanness
- **`packages/feedback-protocol`:** 100% framework-free TypeScript (generated domain types, `FeedbackTransport`, and framework-agnostic `ViewerPlugin` / DOM adapter contracts).
- **`packages/feedback-ui/src/core/`:** All state management, server sync, triage filtering, keyboard navigation (`j`/`k`/`a`/`r`), diff hunk parsing, line-selection math, and offline bundle patching **must** live in plain, zero-dependency TypeScript with zero React or UI-framework imports.
- **`packages/feedback-ui/src/ui/`:** Thin, replaceable rendering skin subscribing to `src/core/` via native `useSyncExternalStore` and styled with standard modern CSS (`--af-*` custom properties, Grid/Flexbox—zero CSS DSL lock-in).
- **Native Primitives First:** Prefer HTML tables, DOM Selection API, `<img>`, `<svg>`, and `<canvas>` over heavy widget frameworks. Never add Monaco, CodeMirror, MUI, Tailwind, Mermaid, or heavy diff widget packages.
- **Lazy-Loaded Viewer Adapters (`src/viewers/<kind>/`):** Isolate unavoidable third-party parsers (`pdfjs-dist`, `katex`, syntax highlight grammars) behind dynamic `import()` adapter modules so initial Studio load stays `< 80 KB` gzipped and any parser can be swapped in one folder.

## 3. Polymorphism Over Special-Casing
- Route artifact and host variations strictly through factored `ArtifactTarget` + `AnchorSelector`, `ViewerRegistry`, `FeedbackTransport`, and `ResolverPipeline`—never scatter format-specific or host-specific `if/else` or `match` chains across shell UI or core services.

## 4. Single Source of Truth, Pure-Rust Build & Immutability
- Rust domain types in `feedback-domain` generate JSON Schemas (`schemas/`) and TypeScript bindings (`packages/feedback-protocol/src/generated/`) via `cargo run -p xtask -- codegen [--check]`. Never hand-edit generated files.
- Keep the Rust workspace **100% pure-Rust** (never add C/C++ FFI crates such as `git2`, `openssl-sys`, `pdfium-render`, or `synctex-sys`).
- Persist immutable anchors in `.agent-feedback/threads/<uuid>.json`; keep live drift detection and re-anchoring strictly ephemeral.

## 5. Verification & Subagent Hygiene
- Respect wave directory ownership (`IMPLEMENTATION_PLAN.md §3`).
- Before finishing any task, run the relevant gates (`cargo test`, `cargo run -p xtask -- codegen --check`, `npm run typecheck`, `npm test`) and report exact exit codes.
