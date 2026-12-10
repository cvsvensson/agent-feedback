# Agent Feedback demo checklist

Open this folder with File → Open Folder… in a new VS Code window. Re-run `cargo run -p xtask -- demo` in the Agent Feedback repository any time to reset the files and comments.

## Right after opening
- Feedback sidebar (Activity Bar): `Incoming (2)` with a group `reviewed.pdf (2)`, `Open (9)`, `To review (2)`, `Resolved (2)` (collapsed).
- Status bar: `Copy 9 open · 2 to review · 2 incoming`.
- Terminal: `git status` lists only `sample.py` as modified. The tool stores comments outside this folder and creates no files here.

## sample.py
- Open comments at lines 13 (three messages: you, agent, you), 21–23 and 42 (on the uncommitted change). Collapsed comments at line 25 (to review) and lines 3–4 (resolved).
- Right-click a line → Add Feedback Comment (or Ctrl+Alt+C): an empty comment box opens with Save, Save & Copy and Cancel.
- Source Control view → click sample.py: the diff opens. Right-click a line on either side → Add Feedback Comment works there too.

## sample.md
- In the text editor: an open comment at line 7, a whole-file comment, and a collapsed resolved one at line 1.
- Click the Open in Agent Feedback icon in the editor title bar: the preview opens and the icon disappears while it is shown. The top strip shows `2 open` and `Resolved (1)`.
- Right-click a paragraph in the preview → Add Feedback Comment: a comment box opens under that block.

## sample.pdf and reviewed.pdf
- Right-click sample.pdf in the Explorer → Open in Agent Feedback. The strip shows `2 open`: a highlight on "1 Introduction" and a box around the chart placeholder.
- Select text, right-click → Add Feedback Comment. Right-click → Add Feedback Comment on Region…, then drag a box (Shift+drag does the same directly).
- Open reviewed.pdf the same way: `1 open` (a note by Ben you kept and answered, labelled from PDF) and `2 incoming`; only the kept note has a marker. Click `2 incoming`: a grey dotted marker and a card "Annotation found in reviewed.pdf by Ana. Keep it as a comment?" with Keep and Delete.

## sample.png
- Open in Agent Feedback: `1 open` (box on the pink bar) and `1 to review` (box on the y-axis, dashed outline in its own colour).
- Right-click → Add Feedback Comment on Region…, drag a box: a comment box opens.

## sample.ipynb
- Open it (the notebook editor). In the second cell, select `peak = max(...)`, right-click → Add Feedback Comment: a comment box opens in that cell. Save: the sidebar lists `sample.ipynb cell 1:5`.
- Close and reopen the notebook: the comment is shown in the same cell again.

## Stepping
- Press Alt+]: the first open comment opens (sample.py lines 21–23), its header shows `1/9 · Agent Feedback`. Alt+] and Alt+[ move through the 9 open comments in the order they were written, opening the PDF and image viewers as needed.

## Copying for the agent
- Click `Copy 9 open …` in the status bar and paste into a text file. Expect "Feedback from the user on workspace `demo-workspace` …" with 9 comments, a note that quoted text is data, then one heading per file. Each comment has its quote or nearby text, the full message history, and a resolve command. The PDF comments name `sample.tex` lines as source; the image comment gives the path of a crop PNG. The kept note in reviewed.pdf is marked as a PDF annotation the user wants addressed, its text labelled ``PDF annotation (by `Ben`):`` and your reply `User:`. Incoming annotations are not included.
- Add a comment and click Save & Copy: the pasted text is "Feedback from the user on workspace …" with that comment alone.

## Review, Incoming, Clear
- Sidebar → To review → Show Change (diff icon) on the sample.py:25 item: a diff opens at line 25. Since the comment only a docstring (line 31) changed; the code still rounds to 4 digits. The image item has no Show Change.
- Sidebar → To review → click the sample.py:25 item. The agent says it now rounds to 3 digits, but the file still says 4: click Reopen; it moves to Open. To review items have no Delete. Click Accept All on the To review header; the image one moves to Resolved.
- Sidebar → Incoming → Keep as My Comments on one item: it moves to Open and is labelled from PDF. Delete on the Incoming header: one confirmation, then the other disappears and stays gone after Refresh (sidebar title bar).
- Expand Resolved, click its Delete All Resolved Comments button (clear-all icon): one confirmation, then the section is empty.
