// Renders docs/images/overview.png, the README figure: the demo PDF with the card of its text
// comment open, beside the demo image with the card of the comment the agent answered.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Browser } from "./viewer-test/browser.mjs";
import { PAGE_INIT_SCRIPT } from "./viewer-test/checks.mjs";
import { agentFeedbackBinary, buildViewer, seed, startServer, stop } from "./viewer-test/demo-server.mjs";

const out = path.resolve(process.cwd(), "../../docs/images/overview.png");
const VIEW = { width: 640, height: 820 };
const PDF_CLIP = { x: 0, y: 0, width: 628, height: 640 };
const IMAGE_CLIP = { x: 0, y: 200, width: 640, height: 580 };
const HEIGHT = 640;
const GAP = 16;

buildViewer();
const binary = agentFeedbackBinary();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-feedback-figure-"));
const workspace = path.join(tmp, "demo-workspace");
const dataDir = path.join(tmp, "data");
let server;
let browser;
try {
  seed(workspace, dataDir);
  server = await startServer(binary, workspace, dataDir);
  browser = await Browser.launch(VIEW);
  const page = await browser.newPage({ ...VIEW, initScript: PAGE_INIT_SCRIPT });

  const open = async (file, ready) => {
    await page.goto(`${server.baseUrl}/?file=${encodeURIComponent(file)}#token=${server.token}&target=${encodeURIComponent(file)}`);
    await page.waitFor(`${file} to render`, ready);
    await new Promise((r) => setTimeout(r, 800));
  };
  const openCard = async (marker, message) => {
    const r = await page.eval((sel) => __t.rect(__t.shown(sel)[0]), marker);
    if (!r) throw new Error(`no ${marker}`);
    await page.click(r.left + r.width / 2, r.top + r.height / 2);
    await page.waitFor(`the card "${message}"`, (m) => __t.card()?.textContent.includes(m), message);
    await new Promise((r) => setTimeout(r, 400));
  };

  await open("sample.pdf", () => document.querySelector(".af-pdf-page[data-page='1'] .af-pdf-text-layer span"));
  await openCard(".af-pdf-text-highlight:not(.af-spatial-draft)", "Call this section 'Motivation'.");
  const pdf = await page.screenshot(null, PDF_CLIP);

  await open("sample.png", () => {
    const img = document.querySelector(".af-image-el");
    return img && img.complete && img.naturalWidth > 0;
  });
  await openCard(".af-spatial-tag.af-spatial-review", "The y-axis has no labels.");
  const image = await page.screenshot(null, IMAGE_CLIP);

  const panels = [
    { png: pdf, width: Math.round((PDF_CLIP.width * HEIGHT) / PDF_CLIP.height) },
    { png: image, width: Math.round((IMAGE_CLIP.width * HEIGHT) / IMAGE_CLIP.height) },
  ];
  const width = panels[0].width + GAP + panels[1].width;
  const sheet = await browser.newPage({ width, height: HEIGHT });
  await sheet.goto("about:blank");
  await sheet.eval(
    (srcs, widths, h, gap) => {
      Object.assign(document.body.style, { margin: "0", display: "flex", gap: `${gap}px`, background: "#181a1f" });
      srcs.forEach((src, i) => {
        const img = document.createElement("img");
        Object.assign(img, { src });
        Object.assign(img.style, { width: `${widths[i]}px`, height: `${h}px` });
        document.body.append(img);
      });
    },
    panels.map((p) => `data:image/png;base64,${p.png.toString("base64")}`),
    panels.map((p) => p.width),
    HEIGHT,
    GAP
  );
  await sheet.waitFor("the panels to load", () => [...document.images].every((i) => i.complete && i.naturalWidth > 0));
  await sheet.screenshot(out);
  console.log(`Wrote ${out}`);
} finally {
  await browser?.close();
  await stop(server?.proc);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
