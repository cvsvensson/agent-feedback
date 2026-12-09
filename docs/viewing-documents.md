# Documents: PDF, Markdown and images

Open a `.pdf`, `.png`, `.jpg`, `.webp`, `.gif` or `.svg` file with **Open in Agent Feedback** (editor title bar icon or Explorer context menu); **Open With...** works too. Highlight text, or right-click or drag a box, to attach a comment to that place. The comment also stores a PNG crop of the selected region.

For a PDF compiled from LaTeX or Typst, comments carry the matching source file and line (SyncTeX / Typst), so the agent can find the source of the selected text.

Open a `.md`, `.qmd` or `.mdx` file with **Open in Agent Feedback** to comment on rendered paragraphs, headings, tables, math or code blocks.

## Annotations from other PDF readers

Comments and highlights saved inside a PDF by other readers (Edge, Acrobat, Preview, Okular) are imported as incoming comments, with SyncTeX / Typst source locations where available. Agents do not see them until you keep them.

## Limits

Loading a PDF bounds each compressed stream (`lopdf`) but not their total.
