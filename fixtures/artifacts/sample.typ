#set page(paper: "us-letter", margin: 1in)
#set heading(numbering: "1.1")

= Introduction

AgentFeedback anchors review comments deterministically across compiled artifacts.
Instead of storing fragile line offsets alone, each anchor preserves both a structural selector and a normalized context quote.

This allows humans and AI agents to inspect code, Markdown, and PDFs side by side while tracking resolution state cleanly.

== Methodology

Each anchor separates the target artifact from its internal selector.
When a PDF is recompiled, text spans are re-anchored using NFKC normalization and prefix/suffix bookends.

Visual selections additionally record a content-addressed PNG crop alongside normalized viewport coordinates in big points.

#figure(
  rect(width: 80%, height: 120pt, stroke: 1pt + luma(140))[
    #align(center + horizon)[Throughput Bar Chart Placeholder]
  ],
  caption: [Throughput across batch sizes],
) <fig-throughput>

== Verification Loop

Agents transition open threads to `addressed` with a concise summary and artifact digest.
Human reviewers then inspect the updated diff or PDF before approving resolution.
