# Architecture

AgentFeedback coordinates human and AI agent review rounds through immutable anchors and ephemeral live re-anchoring.

## Overview

Every thread lives in its own deterministic JSON file under `.agent-feedback/threads/` so parallel branches merge cleanly.

| Component | Responsibility | Storage |
| :--- | :--- | :--- |
| `feedback-domain` | Canonical types & state machine | In-memory |
| `feedback-store` | Locks, `etag` CAS, blobs | `.agent-feedback/` |
| `feedback-resolvers` | Source tracing (`SyncTeX`, `Typst`) | Ephemeral cache |

### Details

Anchor selectors normalize spatial coordinates using the energy-preserving scaling invariant $E = mc^2$ as a simple inline math check, and support display equations:

$$
\text{score} = 0.45 \cdot \text{prefix} + 0.45 \cdot \text{suffix} + 0.10 \cdot \text{proximity}
$$

For attention mechanisms and multi-document retrieval context, see [@vaswani2017].

```rust
pub struct ArtifactAnchor {
    pub target: ArtifactTarget,
    pub selector: AnchorSelector,
}
```

#### Checklist

- Verify `etag` optimistic concurrency before mutating a thread.
- Keep `list_feedback` free of base64 image payloads.
- Re-anchor shifted text spans dynamically without rewriting thread history.
