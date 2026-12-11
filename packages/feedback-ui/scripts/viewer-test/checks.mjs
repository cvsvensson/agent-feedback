// Behavioural checks of the viewer at the owner's pane width, each tied to a line of the demo
// checklist (xtask/src/demo_checklist.md) or a DESIGN.md §6 rule. They run in order on one
// seeded workspace, so later checks see what earlier ones created.
import fs from "node:fs";
import path from "node:path";

export const VIEWPORT = { width: 600, height: 900 };

/** Runs before the viewer's own scripts: records clipboard writes and CSP violations. */
export const PAGE_INIT_SCRIPT = `
window.__copied = [];
window.__csp = [];
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: { writeText: async (t) => { window.__copied.push(String(t)); } },
});
document.addEventListener("securitypolicyviolation", (e) => {
  window.__csp.push(e.violatedDirective + " blocked " + (e.blockedURI || "inline"));
});
window.__t = {
  rect(el) {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
  },
  shown(sel, root) {
    return [...(root || document).querySelectorAll(sel)].filter(
      (e) => !e.closest(".hidden") && e.getClientRects().length > 0
    );
  },
  strip() {
    return __t.shown(".af-top-strip-right button").map((b) => b.textContent.trim());
  },
  menu() {
    return __t.shown(".af-context-menu-item").map((b) => b.textContent.trim());
  },
  card() {
    return document.querySelector(".af-popover-card");
  },
  buttonIn(root, label) {
    return __t.shown("button", root).find((b) => b.textContent.trim() === label) || null;
  },
};
function expandedMarkdownCards() {
  return __t.shown(".af-inline-thread-card")
    .filter((c) => c.querySelector(".af-inline-thread-body"))
    .map((c) => c.dataset.threadId);
}
`;

const MENU_ADD = "Add Feedback Comment";
const MENU_REGION = "Add Feedback Comment on Region...";
const MENU_WHOLE = "Add Feedback Comment on Whole File";
const CTRL = 2;
const SHIFT = 8;

class CheckError extends Error {}

function expect(cond, message) {
  if (!cond) throw new CheckError(message);
}

function same(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  expect(a === e, `${what}: expected ${e}, got ${a}`);
}

const center = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Server access, for ground truth the checks compare the page with.

async function api(ctx, method, route, body) {
  const res = await fetch(`${ctx.server.baseUrl}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${ctx.server.token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${route}: HTTP ${res.status}`);
  return route.startsWith("/api/blobs/") ? Buffer.from(await res.arrayBuffer()) : res.json();
}

async function threads(ctx, file) {
  const list = await api(ctx, "GET", "/api/feedback?include_incoming=true&limit=500");
  const details = [];
  for (const item of list.items) {
    if (file && item.target_path !== file) continue;
    details.push(await api(ctx, "GET", `/api/feedback/${item.id}`));
  }
  return details;
}

function pngSize(bytes) {
  expect(bytes.subarray(1, 4).toString() === "PNG", "crop is not a PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// ---------------------------------------------------------------------------------------------
// Page helpers.

const READY = {
  pdf: () =>
    document.querySelector(".af-pdf-page[data-page='1'] .af-pdf-text-layer span") &&
    document.querySelector(".af-pdf-canvas"),
  png: () => {
    const img = document.querySelector(".af-image-el");
    return img && img.complete && img.naturalWidth > 0 && img.getBoundingClientRect().width > 0;
  },
  md: () => document.querySelector(".af-md-preview .af-md-block"),
  py: () => document.querySelector(".af-stage-empty"),
};

let navigations = 0;

async function open(ctx, file) {
  const { page, server } = ctx;
  page.takeProblems();
  // A distinct query makes every visit a real page load, not a same-document hash change.
  navigations += 1;
  await page.goto(
    `${server.baseUrl}/?visit=${navigations}#token=${server.token}&target=${encodeURIComponent(file)}`
  );
  await page.waitFor(`${file} to render`, READY[path.extname(file).slice(1)]);
  // Let async rendering (pdf.js text layer, markers, counts) finish.
  await sleep(400);
}

async function shot(ctx, name) {
  await ctx.page.screenshot(path.join(ctx.outDir, `${name}.png`));
}

async function stripIs(ctx, expected) {
  const want =
    expected.some((label) => /^\d+ open$/.test(label)) && !expected.includes("Copy file")
      ? ["Copy file", ...expected]
      : expected;
  try {
    await ctx.page.waitFor(`strip ${JSON.stringify(want)}`, (target) =>
      JSON.stringify(__t.strip()) === target,
      JSON.stringify(want)
    );
  } catch {
    same(await ctx.page.eval(() => __t.strip()), want, "top strip");
  }
}

async function rectOf(ctx, selector) {
  const r = await ctx.page.eval((sel) => __t.rect(__t.shown(sel)[0]), selector);
  expect(r, `nothing visible matches ${selector}`);
  return r;
}

async function clickAt(ctx, selector, opts) {
  const p = center(await rectOf(ctx, selector));
  await ctx.page.click(p.x, p.y, opts);
}

async function clickButton(ctx, rootSelector, label) {
  const r = await ctx.page.eval(
    (root, lbl) => __t.rect(__t.buttonIn(document.querySelector(root), lbl)),
    rootSelector,
    label
  );
  expect(r, `no visible "${label}" button in ${rootSelector}`);
  const p = center(r);
  await ctx.page.click(p.x, p.y);
}

async function cardText(ctx) {
  return ctx.page.waitFor("a card", () => __t.card()?.textContent ?? "");
}

async function closeCard(ctx) {
  await ctx.page.key("Escape", "Escape", 27);
  await ctx.page.waitFor("the card to close", () => !__t.card());
}

async function rightClickMenu(ctx, x, y) {
  await ctx.page.click(x, y, { button: "right" });
  return ctx.page.waitFor("the context menu", () => (__t.menu().length ? __t.menu() : null));
}

async function chooseMenu(ctx, label) {
  await clickButton(ctx, ".af-context-menu", label);
  await ctx.page.waitFor("the menu to close", () => !document.querySelector(".af-context-menu"));
}

/** Client coordinates of the point at fractions (fx, fy) of PDF page 1 or the image. */
async function docPoint(ctx, selector, fx, fy) {
  const r = await rectOf(ctx, selector);
  return { x: r.left + fx * r.width, y: r.top + fy * r.height, rect: r };
}

async function typeAndSave(ctx, text, button = "Save") {
  await ctx.page.waitFor("the composer", () =>
    document.activeElement?.classList.contains("af-inline-textarea")
  );
  await ctx.page.type(text);
  await clickButton(ctx, ".af-inline-composer", button);
  await ctx.page.waitFor("the composer to close", () => !document.querySelector(".af-inline-composer"));
}

async function newThread(ctx, before, file) {
  const ids = new Set(before.map((d) => d.item.id));
  for (let i = 0; i < 40; i++) {
    const added = (await threads(ctx, file)).filter((d) => !ids.has(d.item.id));
    if (added.length) {
      expect(added.length === 1, `expected one new comment, got ${added.length}`);
      return added[0];
    }
    await sleep(100);
  }
  throw new CheckError("no comment was created");
}

/** Nothing new appeared: no card, menu or composer, and no comment was created. */
async function nothingAppeared(ctx, file, before) {
  const shown = await ctx.page.eval(() =>
    __t.shown(".af-popover-card, .af-context-menu, .af-inline-composer, .af-spatial-draft").map(
      (e) => e.className.baseVal ?? e.className
    )
  );
  same(shown, [], "elements that appeared");
  same((await threads(ctx, file)).length, before.length, "number of comments");
}

/** Region comment via `draw` (a drag); checks geometry and the crop against the drag. */
async function regionComment(ctx, file, surface, want, draw, body) {
  const before = await threads(ctx, file);
  const a = await docPoint(ctx, surface, want.x, want.y);
  const b = await docPoint(ctx, surface, want.x + want.w, want.y + want.h);
  await draw(a, b);
  await typeAndSave(ctx, body);
  const created = await newThread(ctx, before, file);
  const sel = created.item.anchor.selector;
  same(sel.kind, "spatial_region", "anchor kind");
  const g = sel.geometry;
  for (const k of ["x", "y", "w", "h"]) {
    expect(Math.abs(g[k] - want[k]) < 0.01, `region ${k}=${g[k].toFixed(3)}, dragged ${want[k]}`);
  }
  expect(sel.snapshot?.sha256, "the region has no crop image");
  const crop = pngSize(await api(ctx, "GET", `/api/blobs/${sel.snapshot.sha256}`));
  // The crop is the region plus a small margin, in the pixels of the rendered page or the image.
  const px = await ctx.page.eval((s) => {
    const el = document.querySelector(s);
    const source = el.tagName === "IMG" ? el : el.querySelector("canvas");
    return { w: source.naturalWidth ?? source.width, h: source.naturalHeight ?? source.height };
  }, surface);
  const regionW = want.w * px.w;
  const regionH = want.h * px.h;
  const fits = (got, region, full) => got >= region - 2 && got <= Math.min(full, region * 1.2 + 50);
  expect(
    fits(crop.width, regionW, px.w) && fits(crop.height, regionH, px.h),
    `crop ${crop.width}x${crop.height} px for a ${Math.round(regionW)}x${Math.round(regionH)} px region`
  );
  await ctx.page.waitFor("the new region's marker", (id) => {
    const tags = __t.shown(".af-spatial-tag");
    return tags.length > 0 && id;
  }, created.item.id);
  return created;
}

const PDF_PAGE = ".af-pdf-page[data-page='1']";
const IMAGE = ".af-image-el";
const PDF_SHORTCUT_REGION = { x: 0.1, y: 0.62, w: 0.2, h: 0.06 };
const IMAGE_SHORTCUT_REGION = { x: 0.55, y: 0.1, w: 0.2, h: 0.12 };

/** Rectangles of the "1 Introduction" text in the text layer and of the comment's highlight. */
async function introAndHighlight(ctx) {
  return ctx.page.eval(() => {
    const span = [...document.querySelectorAll(".af-pdf-page[data-page='1'] .af-pdf-text-layer span")].find(
      (s) => s.textContent.includes("Introduction")
    );
    const hl = __t.shown(".af-pdf-text-highlight:not(.af-spatial-draft)");
    return { text: __t.rect(span), highlights: hl.map((h) => __t.rect(h)) };
  });
}

function highlightCovers(text, hl) {
  const overlapX = Math.min(text.right, hl.right) - Math.max(text.left, hl.left);
  const cy = (r) => r.top + r.height / 2;
  return overlapX >= 0.9 * text.width && Math.abs(cy(text) - cy(hl)) <= text.height / 2;
}

async function expectHighlightOnIntro(ctx) {
  const { text, highlights } = await introAndHighlight(ctx);
  expect(text, 'no "1 Introduction" in the text layer');
  expect(highlights.length > 0, "no text highlight drawn");
  const hit = highlights.some((h) => highlightCovers(text, h));
  const fmt = (r) => `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`;
  expect(hit, `highlight at ${highlights.map(fmt).join("; ")}, text at ${fmt(text)}`);
}

/** Page layout that a card must not change: scroll extents and the document's position. */
async function layout(ctx, docSelector) {
  return ctx.page.eval((sel) => {
    const scroller = document.querySelector(".af-pdf-scroll, .af-image-stage, .af-md-stage");
    return {
      docHeight: document.documentElement.scrollHeight,
      docWidth: document.documentElement.scrollWidth,
      scrollHeight: scroller?.scrollHeight,
      doc: __t.rect(document.querySelector(sel)),
    };
  }, docSelector);
}

async function expectCardInsideViewport(ctx) {
  const r = await ctx.page.eval(() => __t.rect(__t.card()));
  const { width, height } = VIEWPORT;
  expect(
    r.left >= 0 && r.top >= 0 && r.right <= width && r.bottom <= height,
    `card at x ${Math.round(r.left)}..${Math.round(r.right)}, y ${Math.round(r.top)}..${Math.round(r.bottom)} in a ${width}x${height} view`
  );
}

async function openCardByMarker(ctx, markerSelector, docSelector, message) {
  const before = await layout(ctx, docSelector);
  await clickAt(ctx, markerSelector);
  const text = await cardText(ctx);
  expect(text.includes(message), `card shows "${text.slice(0, 120)}"`);
  await expectCardInsideViewport(ctx);
  same(await layout(ctx, docSelector), before, "layout after opening the card");
}

/** Clicks a top-strip control by its accessible name or text (Zoom in, Zoom out, Fit). */
async function stripControl(ctx, label) {
  const r = await ctx.page.eval(
    (l) =>
      __t.rect(
        __t.shown(".af-top-strip button").find(
          (b) => b.getAttribute("aria-label") === l || b.textContent.trim() === l
        )
      ),
    label
  );
  expect(r, `no "${label}" control in the top strip`);
  const p = center(r);
  await ctx.page.click(p.x, p.y);
}

/** The document's size, its zoom readout, and the first region box as fractions of the document. */
async function zoomState(ctx, surface) {
  return ctx.page.eval((s) => {
    const d = __t.rect(document.querySelector(s));
    const b = __t.rect(__t.shown(".af-spatial-box")[0]);
    return {
      width: d.width,
      percent: parseFloat(__t.shown(".af-strip-zoom")[0].textContent),
      box: [(b.left - d.left) / d.width, (b.top - d.top) / d.height, b.width / d.width, b.height / d.height],
    };
  }, surface);
}

/** Runs `act` and waits until the document's width is no longer `width` and has come to rest. */
async function resized(ctx, surface, width, act) {
  await act();
  await ctx.page.waitFor(
    "the document to change size",
    (s, w) => Math.abs(document.querySelector(s).getBoundingClientRect().width - w) > 1,
    surface,
    width
  );
  await steady(ctx, "the document", () => zoomState(ctx, surface));
  return zoomState(ctx, surface);
}

/**
 * Zoom in, Fit, Zoom out, Fit: the document grows and shrinks as the readout says, Fit restores
 * the fitted size, and the region box keeps its place on the document.
 */
async function zoomControls(ctx, surface) {
  const fit = await zoomState(ctx, surface);
  let now = fit;
  for (const [control, bigger] of [["Zoom in", true], ["Fit", null], ["Zoom out", false], ["Fit", null]]) {
    now = await resized(ctx, surface, now.width, () => stripControl(ctx, control));
    if (bigger === null) {
      expect(Math.abs(now.width - fit.width) <= 1, `after Fit the width is ${now.width.toFixed(1)}, fitted ${fit.width.toFixed(1)}`);
    } else {
      expect(now.width > fit.width === bigger, `after ${control} the width is ${now.width.toFixed(1)}, fitted ${fit.width.toFixed(1)}`);
    }
    const ratio = now.width / fit.width / (now.percent / fit.percent);
    expect(Math.abs(ratio - 1) < 0.02, `after ${control} the readout says ${now.percent}% (fitted ${fit.percent}%) but the width is ${now.width.toFixed(1)} (fitted ${fit.width.toFixed(1)})`);
    boxUnmoved(fit.box, now.box, `after ${control}`);
  }
}

/** Zooms in until `surface` is wider than the pane, runs `check`, and fits again. */
async function zoomedWiderReaches(ctx, surface, check) {
  let now = await zoomState(ctx, surface);
  for (let i = 0; i < 5 && now.width <= VIEWPORT.width; i++) {
    now = await resized(ctx, surface, now.width, () => stripControl(ctx, "Zoom in"));
  }
  expect(now.width > VIEWPORT.width, `zoomed in, the document is ${Math.round(now.width)} px wide`);
  await check();
  await resized(ctx, surface, now.width, () => stripControl(ctx, "Fit"));
}

function boxUnmoved(before, after, when) {
  expect(
    before.every((v, i) => Math.abs(v - after[i]) < 0.003),
    `${when} the region box is at ${after.map((v) => v.toFixed(3))} of the document, before at ${before.map((v) => v.toFixed(3))}`
  );
}

/**
 * Where the open card sits relative to its selected marker: its left edge from the marker's right
 * edge if it lies wholly right of it, else from its left edge; its top edge from the marker's top
 * if it lies wholly above it, else from its bottom.
 */
async function cardFromMarker(ctx) {
  const o = await ctx.page.eval(() => {
    const card = __t.rect(__t.card());
    const marker = __t.rect(__t.shown(".af-spatial-box.is-selected")[0]);
    return card && marker && {
      dx: card.left - (card.left >= marker.right ? marker.right : marker.left),
      dy: card.top - (card.bottom <= marker.top ? marker.top : marker.bottom),
    };
  });
  expect(o, "no open card with a selected marker");
  return o;
}

/** Waits until `probe()` has returned the same value for 300 ms. */
async function steady(ctx, what, probe) {
  let last;
  let since = Date.now();
  const deadline = since + 8000;
  while (Date.now() < deadline) {
    const now = JSON.stringify(await probe());
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= 300) {
      return;
    }
    await sleep(50);
  }
  throw new CheckError(`${what} did not come to rest`);
}

/** Opens the y-axis comment on sample.png: its box, at the image's left edge, leaves the card room below it. */
async function clickLeftmostOpenTag(ctx) {
  const tag = await ctx.page.eval(() =>
    __t.rect(__t.shown(".af-spatial-tag.af-spatial-open").sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0])
  );
  await ctx.page.click(tag.left + tag.width / 2, tag.top + tag.height / 2);
}

/** Drags the open card by its grip and checks that it moved by the drag. */
async function dragCard(ctx, dx, dy) {
  const before = await rectOf(ctx, ".af-popover-card");
  const grip = center(await rectOf(ctx, ".af-popover-card .af-drag-grip"));
  await ctx.page.drag(grip.x, grip.y, grip.x + dx, grip.y + dy);
  const after = await rectOf(ctx, ".af-popover-card");
  same(
    [Math.round(after.left - before.left), Math.round(after.top - before.top)],
    [dx, dy],
    "card movement for the drag"
  );
}

/** Runs `act`, which moves the document, and checks the card keeps `offset` from its marker. */
async function cardFollows(ctx, offset, what, act) {
  const marker = await rectOf(ctx, ".af-spatial-box.is-selected");
  await act();
  await ctx.page.waitFor(
    `the marker to move (${what})`,
    (m) => {
      const r = __t.shown(".af-spatial-box.is-selected")[0]?.getBoundingClientRect();
      return r && (Math.abs(r.left - m.left) > 1 || Math.abs(r.top - m.top) > 1);
    },
    marker
  );
  await steady(ctx, "the card", () => cardFromMarker(ctx));
  const now = await cardFromMarker(ctx);
  expect(
    Math.abs(now.dx - offset.dx) <= 1 && Math.abs(now.dy - offset.dy) <= 1,
    `after ${what} the card is ${JSON.stringify(now)} from its marker, after the drag ${JSON.stringify(offset)}`
  );
}

/** Draws a region with Shift+drag and waits for its composer. */
async function shiftDragRegion(ctx, surface, r) {
  const a = await docPoint(ctx, surface, r.x, r.y);
  const b = await docPoint(ctx, surface, r.x + r.w, r.y + r.h);
  await ctx.page.drag(a.x, a.y, b.x, b.y, { modifiers: SHIFT });
  await ctx.page.waitFor("the composer", () =>
    document.activeElement?.classList.contains("af-inline-textarea")
  );
}

/** Saves a region comment with a composer shortcut and returns the created thread. */
async function regionByShortcut(ctx, file, surface, r, body, modifiers) {
  const before = await threads(ctx, file);
  await shiftDragRegion(ctx, surface, r);
  await ctx.page.type(body);
  await ctx.page.key("Enter", "Enter", 13, modifiers);
  await ctx.page.waitFor("the composer to close", () => !document.querySelector(".af-inline-composer"));
  const created = await newThread(ctx, before, file);
  same(created.item.comments.map((c) => c.body), [body], "messages of the new comment");
  same(created.item.anchor.selector.kind, "spatial_region", "anchor kind");
  return created;
}

async function escapeCancels(ctx, file, surface, r) {
  const before = await threads(ctx, file);
  await shiftDragRegion(ctx, surface, r);
  await ctx.page.key("Escape", "Escape", 27);
  await ctx.page.waitFor("the composer to close", () => !document.querySelector(".af-inline-composer"));
  await nothingAppeared(ctx, file, before);
}

/**
 * Types into the composer `startFirst` opens; Escape (in the composer and elsewhere) and
 * `startSecond` keep it and its text where it was, and Cancel then discards it.
 */
async function composerKeepsText(ctx, file, startFirst, startSecond) {
  const before = await threads(ctx, file);
  const body = "Viewer test: half-written comment.";
  await startFirst();
  await ctx.page.waitFor("the composer", () =>
    document.activeElement?.classList.contains("af-inline-textarea")
  );
  await ctx.page.type(body);
  const composer = () =>
    ctx.page.eval(() => {
      const c = __t.shown(".af-inline-composer");
      const r = __t.rect(c[0]);
      return c.length === 1 && { text: c[0].querySelector("textarea").value, left: r.left, top: r.top };
    });
  const first = await composer();
  await ctx.page.key("Escape", "Escape", 27);
  same(await composer(), first, "composer after Escape");
  await startSecond();
  await ctx.page.key("Escape", "Escape", 27);
  same(await composer(), first, "composer after starting another comment and Escape");
  await clickButton(ctx, ".af-inline-composer", "Cancel");
  await ctx.page.waitFor("the composer to close", () => !document.querySelector(".af-inline-composer"));
  await nothingAppeared(ctx, file, before);
}

/** Right-clicks at (fx, fy) of `surface` and chooses `label`. */
async function menuAt(ctx, surface, fx, fy, label) {
  const p = await docPoint(ctx, surface, fx, fy);
  await rightClickMenu(ctx, p.x, p.y);
  await chooseMenu(ctx, label);
}

/** A region's tag sits within this many px of the region's top-left corner. */
const TAG_REACH = 30;

/** The tag nearest the point (fx, fy) of the document: its rectangle, text, and distance in px. */
async function nearestTag(ctx, surface, fx, fy) {
  const p = await docPoint(ctx, surface, fx, fy);
  return ctx.page.eval(
    (x, y) => {
      const near = __t.shown(".af-spatial-tag").map((t) => {
        const r = t.getBoundingClientRect();
        return { rect: __t.rect(t), text: t.textContent, distance: Math.hypot(r.left - x, r.top - y) };
      });
      return near.sort((a, b) => a.distance - b.distance)[0] ?? null;
    },
    p.x,
    p.y
  );
}

/** Opens the card of the region whose top-left corner is at (fx, fy) of the document by its tag. */
async function openRegionCard(ctx, surface, fx, fy) {
  const tag = (await nearestTag(ctx, surface, fx, fy))?.rect;
  expect(tag, "no region tag");
  await ctx.page.click(tag.left + tag.width / 2, tag.top + tag.height / 2);
  await cardText(ctx);
}

async function replyOnCard(ctx, file, body) {
  const id = await ctx.page.eval(() => __t.card().dataset.threadId);
  await clickAt(ctx, ".af-popover-card .af-inline-reply-input");
  await ctx.page.type(body);
  await clickButton(ctx, ".af-popover-card", "Reply");
  await ctx.page.waitFor("the reply in the card", (b) => __t.card()?.textContent.includes(b), body);
  const detail = (await threads(ctx, file)).find((d) => d.item.id === id);
  same([detail.item.status, detail.item.comments.at(-1).body], ["open", body], "status and last message");
  same(await ctx.page.eval(() => __t.card()?.querySelector(".af-inline-reply-input")?.value), "", "reply box after Reply");
}

async function resolveOnCard(ctx, file, note, strip) {
  const id = await ctx.page.eval(() => __t.card().dataset.threadId);
  await clickAt(ctx, ".af-popover-card .af-inline-reply-input");
  await ctx.page.type(note);
  await clickButton(ctx, ".af-popover-card", "Resolve");
  await stripIs(ctx, strip);
  const detail = (await threads(ctx, file)).find((d) => d.item.id === id);
  same([detail.item.status, detail.item.comments.at(-1).body], ["resolved", note], "status and last message");
}

// ---------------------------------------------------------------------------------------------

const doc = (file, name, ref, run, extra = {}) => ({ name: `${file}: ${name}`, ref, run, ...extra });

export const checks = [
  {
    name: "the viewer page is served with a Content-Security-Policy",
    ref: "DESIGN §2.1",
    async run(ctx) {
      const res = await fetch(`${ctx.server.baseUrl}/`);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp.includes("script-src 'self'"), `CSP header: "${csp}"`);
    },
  },
  ...["sample.pdf", "sample.png", "sample.md", "sample.py", "reviewed.pdf"].map((file) =>
    doc(file, "loads under its CSP with no console errors or blocked loads", "Plan Phase 2; DESIGN §2.1", async (ctx) => {
      await open(ctx, file);
      await shot(ctx, file.replace(".", "-"));
      const csp = await ctx.page.eval(() => window.__csp);
      const problems = [...csp.map((c) => `CSP: ${c}`), ...ctx.page.takeProblems()];
      same(problems, [], "problems");
    })
  ),
  ...[
    ["sample.pdf", ["2 open"]],
    ["sample.png", ["1 open", "1 to review"]],
    ["sample.md", ["2 open", "Resolved (1)"]],
    // The comment on the uncommitted change belongs to the diff, not to the file.
    ["sample.py", ["2 open", "1 to review", "Resolved (1)"]],
    ["reviewed.pdf", ["1 open", "2 incoming"]],
  ].map(([file, labels]) =>
    doc(file, `top strip shows ${labels.join(", ")} and hides zero counts`, "checklist: strip; DESIGN §6.2 Single Top Strip", async (ctx) => {
      await open(ctx, file);
      await stripIs(ctx, labels);
    })
  ),

  doc("sample.py", "the document area says to comment on the file in an editor", "DESIGN §2 Topology", async (ctx) => {
    await open(ctx, "sample.py");
    const text = await ctx.page.eval(() => document.querySelector(".af-viewer-stage").textContent.trim());
    same(text, "Agent Feedback shows PDFs, images and Markdown here; comment on this file in your editor.", "notice");
  }),

  // ------------------------------------------------------------------ sample.pdf
  doc("sample.pdf", 'the text highlight sits on "1 Introduction"', "checklist: sample.pdf", async (ctx) => {
    await open(ctx, "sample.pdf");
    await expectHighlightOnIntro(ctx);
  }),
  doc("sample.pdf", "only the PDF scrolls, not the page around it", "DESIGN §6.1 Target setup", async (ctx) => {
    const page = await ctx.page.eval(() => {
      const d = document.documentElement;
      return { overflowX: d.scrollWidth - innerWidth, overflowY: d.scrollHeight - innerHeight };
    });
    same(page, { overflowX: 0, overflowY: 0 }, "page overflow (px)");
  }),
  doc("sample.pdf", "the region box is where the comment put it", "checklist: sample.pdf", async (ctx) => {
    const page = await rectOf(ctx, PDF_PAGE);
    const box = await rectOf(ctx, ".af-spatial-box.af-spatial-open");
    // Seeded in PDF points (origin bottom left): [160, 372, 360, 432] on a 612x792 page.
    const want = {
      left: page.left + (160 / 612) * page.width,
      top: page.top + ((792 - 432) / 792) * page.height,
      width: (200 / 612) * page.width,
      height: (60 / 792) * page.height,
    };
    for (const k of Object.keys(want)) {
      expect(Math.abs(box[k] - want[k]) <= 1.5, `box ${k} ${box[k].toFixed(1)}, expected ${want[k].toFixed(1)}`);
    }
  }),
  doc("sample.pdf", "clicking the region tag opens its card inside the view without moving the page", "DESIGN §6.1 nothing shifts; §6.2 Markers", async (ctx) => {
    await openCardByMarker(ctx, ".af-spatial-tag", PDF_PAGE, "Replace this placeholder with the chart");
    await shot(ctx, "sample-pdf-card");
    await closeCard(ctx);
  }),
  doc("sample.pdf", "clicking the highlight opens its card inside the view without moving the page", "DESIGN §6.2 Markers", async (ctx) => {
    await openCardByMarker(ctx, ".af-pdf-text-highlight", PDF_PAGE, "Call this section 'Motivation'.");
  }),
  doc("sample.pdf", "Copy on a card copies the prompt for that comment alone", "checklist: Copying; DESIGN §6.3 Agent Handoff", async (ctx) => {
    await ctx.page.eval(() => (window.__copied = []));
    await clickButton(ctx, ".af-popover-card", "Copy");
    const copied = await ctx.page.waitFor("a clipboard write", () => window.__copied[0]);
    expect(copied.startsWith("Feedback from the user on workspace"), `copied "${copied.slice(0, 80)}"`);
    expect(copied.includes("Call this section 'Motivation'."), "the prompt lacks the comment");
    expect(!copied.includes("Replace this placeholder"), "the prompt includes another comment");
    await closeCard(ctx);
  }),
  doc("sample.pdf", "a card names its source line as a plain label, not a link", "DESIGN §6.2 Thread Cards", async (ctx) => {
    await clickAt(ctx, ".af-pdf-text-highlight");
    await cardText(ctx);
    const chips = await ctx.page.eval(() =>
      [...__t.card().querySelectorAll(".af-source-hint-chip")].map((c) => ({
        tag: c.tagName,
        text: c.textContent,
        cursor: getComputedStyle(c).cursor,
      }))
    );
    expect(chips.length > 0, "the card shows no source line");
    for (const c of chips) {
      expect(c.text.startsWith("sample.tex:"), `chip "${c.text}"`);
      expect(c.tag !== "BUTTON" && c.cursor !== "pointer", `chip "${c.text}" is clickable`);
    }
    await closeCard(ctx);
  }),
  doc("sample.pdf", "the 2 open button and the card stepper go through the comments in creation order", "DESIGN §6.2 Single Top Strip, Thread Cards", async (ctx) => {
    const seen = [];
    const current = async () => {
      const text = await cardText(ctx);
      const step = await ctx.page.eval(() => __t.card().querySelector(".af-stepper-count")?.textContent);
      return `${step} ${text.includes("Motivation") ? "highlight" : text.includes("placeholder") ? "region" : "?"}`;
    };
    const stepTo = async (move) => {
      const before = await ctx.page.eval(() => __t.card()?.querySelector(".af-stepper-count")?.textContent);
      await move();
      await ctx.page.waitFor(
        "the card stepper to move",
        (b) => {
          const step = __t.card()?.querySelector(".af-stepper-count")?.textContent;
          return step && step !== b;
        },
        before
      );
      seen.push(await current());
    };
    await clickButton(ctx, ".af-top-strip-right", "2 open");
    seen.push(await current());
    await stepTo(() => clickButton(ctx, ".af-popover-card", "›"));
    await stepTo(() => clickButton(ctx, ".af-popover-card", "›"));
    await stepTo(() => ctx.page.key("[", "BracketLeft", 219, 1));
    same(seen, ["1/2 highlight", "2/2 region", "1/2 highlight", "2/2 region"], "cards stepped through (› › Alt+[)");
    await closeCard(ctx);
  }),
  doc("sample.pdf", "Zoom in, Zoom out and Fit resize the page as the readout says; the region box stays on its place", "DESIGN §6.2 Single Top Strip", async (ctx) => {
    await zoomControls(ctx, PDF_PAGE);
  }),
  doc("sample.pdf", "a page zoomed wider than the pane scrolls to both of its edges", "DESIGN §6.2 Single Top Strip", async (ctx) => {
    await zoomedWiderReaches(ctx, PDF_PAGE, async () => {
      const edges = await ctx.page.eval((sel) => {
        const scroller = document.querySelector(".af-pdf-scroll");
        const page = () => document.querySelector(sel).getBoundingClientRect();
        const view = scroller.getBoundingClientRect();
        scroller.scrollLeft = 0;
        const left = page().left - view.left;
        scroller.scrollLeft = scroller.scrollWidth;
        const right = view.left + scroller.clientWidth - page().right;
        scroller.scrollLeft = 0;
        return { left, right };
      }, PDF_PAGE);
      expect(edges.left >= 0 && edges.right >= 0, `at the scroll limits the page's edges are ${Math.round(edges.left)} and ${Math.round(edges.right)} px inside the pane`);
    });
  }),
  doc("sample.pdf", "a dragged card keeps its place next to its marker when the page zooms and scrolls", "DESIGN §6.2 Thread Cards", async (ctx) => {
    await clickAt(ctx, ".af-spatial-tag");
    await cardText(ctx);
    await dragCard(ctx, -40, -20);
    const offset = await cardFromMarker(ctx);
    await cardFollows(ctx, offset, "Zoom in", () => stripControl(ctx, "Zoom in"));
    await cardFollows(ctx, offset, "scrolling", async () => {
      const p = await docPoint(ctx, PDF_PAGE, 0.5, 0.1);
      await ctx.page.wheel(p.x, p.y, 100);
    });
    await cardFollows(ctx, offset, "Fit", () => stripControl(ctx, "Fit"));
  }),
  doc("sample.pdf", "Reply on a card adds the note to the comment, which stays open", "DESIGN §6.2 Thread Cards", async (ctx) => {
    await replyOnCard(ctx, "sample.pdf", "Viewer test: a reply on the PDF card.");
    await stripIs(ctx, ["2 open"]);
    await open(ctx, "sample.pdf");
  }),
  doc("sample.pdf", "right-click offers exactly the documented entries", "DESIGN §6.2 Creating Comments", async (ctx) => {
    const p = await docPoint(ctx, PDF_PAGE, 0.5, 0.97);
    same(await rightClickMenu(ctx, p.x, p.y), [MENU_ADD, MENU_REGION, MENU_WHOLE], "menu entries");
    await ctx.page.key("Escape", "Escape", 27);
  }),
  doc("sample.pdf", "a drag released just past the end of a line selects that line only", "DESIGN §6.1 Ordinary input", async (ctx) => {
    const line = await ctx.page.eval(() => {
      const span = [...document.querySelectorAll(".af-pdf-text-layer span")].find((s) => s.textContent.startsWith("AgentFeedback anchors"));
      return { ...__t.rect(span), text: span.textContent };
    });
    const y = line.top + line.height / 2;
    await ctx.page.drag(line.left + 1, y, line.right + 8, y);
    const selected = await ctx.page.eval(() => window.getSelection().toString());
    await ctx.page.eval(() => window.getSelection().removeAllRanges());
    same(selected.trim(), line.text.trim(), "selected text");
  }),
  doc("sample.pdf", "selecting text by dragging creates nothing and shows no popup", "DESIGN §6.1 Ordinary input", async (ctx) => {
    const before = await threads(ctx, "sample.pdf");
    const line = await ctx.page.eval(() =>
      __t.rect([...document.querySelectorAll(".af-pdf-text-layer span")].find((s) => s.textContent.startsWith("AgentFeedback anchors")))
    );
    await ctx.page.drag(line.left + 2, line.top + line.height / 2, line.left + line.width * 0.6, line.top + line.height / 2);
    await sleep(300);
    const selected = await ctx.page.eval(() => window.getSelection().toString());
    expect(selected.includes("anchors review"), `selection is "${selected}"`);
    await nothingAppeared(ctx, "sample.pdf", before);
  }),
  doc("sample.pdf", "right-click on selected text offers Copy first, then the menu opens a composer; Save creates the comment and closes it", "checklist: sample.pdf; DESIGN §6.2 Creating Comments, Composer", async (ctx) => {
    const before = await threads(ctx, "sample.pdf");
    const sel = await ctx.page.eval(() => __t.rect(window.getSelection().getRangeAt(0)));
    const menu = await rightClickMenu(ctx, sel.left + sel.width / 2, sel.top + sel.height / 2);
    same(menu, ["Copy", MENU_ADD, MENU_REGION, MENU_WHOLE], "menu entries with a selection");
    await chooseMenu(ctx, MENU_ADD);
    await expectCardInsideViewport(ctx);
    await typeAndSave(ctx, "Viewer test: text comment.");
    const created = await newThread(ctx, before, "sample.pdf");
    same(created.item.anchor.selector.kind, "pdf_text", "anchor kind");
    expect(created.item.anchor.selector.quote.exact.includes("anchors review"), "quote does not hold the selection");
    await stripIs(ctx, ["3 open"]);
  }),
  doc("sample.pdf", "Cancel in the composer leaves nothing behind", "DESIGN §6.2 Composer", async (ctx) => {
    const before = await threads(ctx, "sample.pdf");
    const p = await docPoint(ctx, PDF_PAGE, 0.5, 0.97);
    await rightClickMenu(ctx, p.x, p.y);
    await chooseMenu(ctx, MENU_ADD);
    await ctx.page.waitFor("the composer", () => document.querySelector(".af-inline-composer"));
    await ctx.page.type("never saved");
    await clickButton(ctx, ".af-inline-composer", "Cancel");
    await sleep(200);
    await nothingAppeared(ctx, "sample.pdf", before);
  }),
  doc("sample.pdf", "a plain left-drag on the page creates nothing and shows no popup", "DESIGN §6.1 Ordinary input", async (ctx) => {
    const before = await threads(ctx, "sample.pdf");
    const a = await docPoint(ctx, PDF_PAGE, 0.2, 0.86);
    const b = await docPoint(ctx, PDF_PAGE, 0.45, 0.94);
    await ctx.page.drag(a.x, a.y, b.x, b.y);
    await sleep(300);
    await nothingAppeared(ctx, "sample.pdf", before);
  }),
  doc("sample.pdf", "hovering markers and text shows nothing new", "DESIGN §6.1 Nothing appears uninvited", async (ctx) => {
    const count = () => ctx.page.eval(() => document.querySelectorAll("body *").length);
    const before = await count();
    for (const sel of [".af-pdf-text-highlight", ".af-spatial-tag", ".af-spatial-box", ".af-pdf-text-layer span"]) {
      const p = center(await rectOf(ctx, sel));
      await ctx.page.move(p.x, p.y);
      await sleep(150);
    }
    await nothingAppeared(ctx, "sample.pdf", await threads(ctx, "sample.pdf"));
    same(await count(), before, "number of elements on the page");
  }),
  doc("sample.pdf", "Add Feedback Comment on Region... then a drag creates a region comment with a crop", "checklist: sample.pdf; DESIGN §6.2 Creating Comments", async (ctx) => {
    await regionComment(ctx, "sample.pdf", PDF_PAGE, { x: 0.2, y: 0.86, w: 0.25, h: 0.08 }, async (a, b) => {
      const p = await docPoint(ctx, PDF_PAGE, 0.5, 0.97);
      await rightClickMenu(ctx, p.x, p.y);
      await chooseMenu(ctx, MENU_REGION);
      await ctx.page.drag(a.x, a.y, b.x, b.y);
    }, "Viewer test: region via the menu.");
  }),
  doc("sample.pdf", "Shift+drag creates a region comment with a crop", "checklist: sample.pdf; DESIGN §6.2 Creating Comments", async (ctx) => {
    await open(ctx, "sample.pdf");
    await regionComment(ctx, "sample.pdf", PDF_PAGE, { x: 0.55, y: 0.86, w: 0.3, h: 0.06 }, (a, b) => ctx.page.drag(a.x, a.y, b.x, b.y, { modifiers: SHIFT }), "Viewer test: region via Shift+drag.");
  }),
  doc("sample.pdf", "Ctrl+Enter in the composer saves the region comment and closes it", "DESIGN §6.2 Composer", async (ctx) => {
    await regionByShortcut(ctx, "sample.pdf", PDF_PAGE, PDF_SHORTCUT_REGION, "Viewer test: saved with Ctrl+Enter.", CTRL);
  }),
  doc("sample.pdf", "Escape and starting another comment keep a half-written comment; Cancel discards it", "DESIGN §6.2 Composer", async (ctx) => {
    await composerKeepsText(ctx, "sample.pdf",
      () => shiftDragRegion(ctx, PDF_PAGE, { x: 0.6, y: 0.62, w: 0.2, h: 0.05 }),
      () => menuAt(ctx, PDF_PAGE, 0.5, 0.97, MENU_WHOLE));
  }),
  doc("sample.pdf", "Escape in an empty composer closes it and leaves nothing behind", "DESIGN §6.2 Composer", async (ctx) => {
    await escapeCancels(ctx, "sample.pdf", PDF_PAGE, { x: 0.6, y: 0.62, w: 0.2, h: 0.05 });
  }),
  doc("sample.pdf", "Resolve with a note on a card resolves the comment with that note", "DESIGN §6.2 Thread Cards", async (ctx) => {
    await openRegionCard(ctx, PDF_PAGE, PDF_SHORTCUT_REGION.x, PDF_SHORTCUT_REGION.y);
    await resolveOnCard(ctx, "sample.pdf", "Viewer test: resolved from the PDF card.", ["5 open", "Resolved (1)"]);
  }),
  doc("sample.pdf", "the region composer takes keys as soon as the drag ends; saving at once keeps the crops", "DESIGN §6.1 Deterministic; §6.2 Composer", async (ctx) => {
    const before = await threads(ctx, "sample.pdf");
    const body = "Viewer test: typed right after the drag.";
    const a = await docPoint(ctx, PDF_PAGE, 0.1, 0.3);
    const b = await docPoint(ctx, PDF_PAGE, 0.4, 0.38);
    await ctx.page.drag(a.x, a.y, b.x, b.y, { modifiers: SHIFT });
    const released = Date.now();
    while (!(await ctx.page.eval(() => document.activeElement?.classList.contains("af-inline-textarea")))) {
      expect(Date.now() - released < 250, "no focused composer 250 ms after the drag ended");
    }
    await ctx.page.type(body);
    same(await ctx.page.eval(() => document.activeElement.value), body, "composer text");
    await ctx.page.key("Enter", "Enter", 13, CTRL);
    await ctx.page.waitFor("the composer to close", () => !document.querySelector(".af-inline-composer"));
    const sel = (await newThread(ctx, before, "sample.pdf")).item.anchor.selector;
    expect(sel.snapshot?.sha256 && sel.context_snapshot?.sha256, "the region was saved without its crops");
  }),
  doc("sample.pdf", "a region keeps its #N when an earlier one is resolved and hidden, and its card shows the same #N", "DESIGN §6.2 Markers, Thread Cards", async (ctx) => {
    const first = { x: 0.55, y: 0.3, w: 0.3, h: 0.06 };
    const second = { x: 0.55, y: 0.74, w: 0.3, h: 0.06 };
    const body = "Viewer test: the second numbered region.";
    for (const [r, text] of [[first, "Viewer test: the first numbered region."], [second, body]]) {
      await shiftDragRegion(ctx, PDF_PAGE, r);
      await ctx.page.type(text);
      await ctx.page.key("Enter", "Enter", 13, CTRL);
      await ctx.page.waitFor("the composer to close", () => !document.querySelector(".af-inline-composer"));
    }
    const all = (await threads(ctx, "sample.pdf")).sort(
      (a, b) => a.item.created_at.localeCompare(b.item.created_at) || a.item.id.localeCompare(b.item.id)
    );
    const want = `#${all.findIndex((d) => d.item.comments[0].body === body) + 1}`;
    const tagOn = async (r) => {
      for (let i = 0; i < 80; i++) {
        const tag = await nearestTag(ctx, PDF_PAGE, r.x, r.y);
        if (tag && tag.distance < TAG_REACH) return tag.text;
        await sleep(100);
      }
      return null;
    };
    same(await tagOn(second), want, "the second region's tag before resolving the first");
    await openRegionCard(ctx, PDF_PAGE, first.x, first.y);
    await resolveOnCard(ctx, "sample.pdf", "Viewer test: resolved to hide it.", ["7 open", "Resolved (2)"]);
    await closeCard(ctx);
    expect((await nearestTag(ctx, PDF_PAGE, first.x, first.y)).distance >= TAG_REACH, "the resolved region's tag is still shown");
    same(await tagOn(second), want, "the second region's tag after resolving the first");
    await openRegionCard(ctx, PDF_PAGE, second.x, second.y);
    same(await ctx.page.eval(() => __t.card().querySelector(".af-thread-number")?.textContent), want, "the card's number");
    await shot(ctx, "sample-pdf-numbered-card");
    await closeCard(ctx);
  }),
  doc("two-pages.pdf", "a text comment across a page break highlights the selected lines only", "DESIGN §6.2 Creating Comments", async (ctx) => {
    const file = "two-pages.pdf";
    fs.copyFileSync(new URL(`../../../../fixtures/artifacts/${file}`, import.meta.url), path.join(ctx.workspace, file));
    await open(ctx, file);
    await ctx.page.waitFor("page 2's text", () => document.querySelector(".af-pdf-page[data-page='2'] .af-pdf-text-layer span"));
    const before = await threads(ctx, file);
    // The selection runs from the last line of page 1 to the first line of page 2; `lines` are
    // those lines' boxes as fractions of their page.
    const { lines, at } = await ctx.page.eval(() => {
      const line = (page, text) =>
        [...document.querySelectorAll(`.af-pdf-page[data-page='${page}'] .af-pdf-text-layer span`)].find((s) => s.textContent === text);
      const first = line(1, "Page 1 last line");
      const last = line(2, "Page 2 first line");
      first.scrollIntoView({ block: "center" });
      window.getSelection().setBaseAndExtent(first.firstChild, 0, last.firstChild, last.firstChild.length);
      const box = (span, page) => {
        const p = span.closest(".af-pdf-page").getBoundingClientRect();
        const r = span.getBoundingClientRect();
        return { page, x: (r.left - p.left) / p.width, y: (r.top - p.top) / p.height, w: r.width / p.width, h: r.height / p.height };
      };
      return { lines: [box(first, 1), box(last, 2)], at: __t.rect(first) };
    });
    await rightClickMenu(ctx, at.left + at.width / 2, at.top + at.height / 2);
    await chooseMenu(ctx, MENU_ADD);
    await typeAndSave(ctx, "Viewer test: comment across a page break.");
    const segments = (await newThread(ctx, before, file)).item.anchor.selector.segments;
    same(segments.map((s) => s.page), [1, 2], "highlighted pages");
    for (const [i, s] of segments.entries()) {
      const want = lines[i];
      for (const r of s.rects) {
        const off = Math.max(...["x", "y", "w", "h"].map((k) => Math.abs(r[k] - want[k])));
        expect(off < 0.03, `page ${s.page} highlight ${JSON.stringify(r)} is not on the selected line ${JSON.stringify(want)}`);
      }
    }
  }),

  // ------------------------------------------------------------------ sample.png
  doc("sample.png", "open and to-review markers are present and look different", "checklist: sample.png; DESIGN §6.2 Markers", async (ctx) => {
    await open(ctx, "sample.png");
    const styles = await ctx.page.eval(() =>
      ["open", "review"].map((s) => {
        const box = __t.shown(`.af-spatial-box.af-spatial-${s}`)[0];
        if (!box) return null;
        const cs = getComputedStyle(box);
        return { stroke: cs.stroke, dash: cs.strokeDasharray };
      })
    );
    expect(styles[0] && styles[1], `markers found: open ${Boolean(styles[0])}, to review ${Boolean(styles[1])}`);
    expect(styles[0].stroke !== styles[1].stroke, `both outlines are ${styles[0].stroke}`);
    expect(styles[0].dash === "none" && styles[1].dash !== "none", `dashes: open ${styles[0].dash}, to review ${styles[1].dash}`);
  }),
  doc("sample.png", "the to-review card opens inside the view without moving the image", "DESIGN §6.1; §6.2 Thread Cards", async (ctx) => {
    await openCardByMarker(ctx, ".af-spatial-tag.af-spatial-review", IMAGE, "The y-axis has no labels.");
    await shot(ctx, "sample-png-card");
  }),
  doc("sample.png", "Accept moves the to-review comment to Resolved and keeps its card open", "checklist: Review; DESIGN §6.2 Thread Cards", async (ctx) => {
    await clickButton(ctx, ".af-popover-card", "Accept");
    await stripIs(ctx, ["1 open", "Resolved (1)"]);
    const axis = (await threads(ctx, "sample.png")).find((d) => d.item.comments[0].body.includes("y-axis"));
    expect(axis.item.status === "resolved" && !axis.item.awaiting_review, "the comment is not accepted on the server");
    const buttons = await ctx.page.eval(() => __t.shown(".af-thread-action-row button", __t.card()).map((b) => b.textContent.trim()));
    expect(!buttons.includes("Accept") && buttons.includes("Reopen"), `card buttons after Accept: ${JSON.stringify(buttons)}`);
  }),
  doc("sample.png", "Reopen with a note makes it open again with the note", "checklist: Review; DESIGN §6.2 Thread Cards", async (ctx) => {
    await clickAt(ctx, ".af-popover-card .af-inline-reply-input");
    await ctx.page.type("Viewer test: the labels are still missing.");
    await clickButton(ctx, ".af-popover-card", "Reopen");
    await stripIs(ctx, ["2 open"]);
    const axis = (await threads(ctx, "sample.png")).find((d) => d.item.comments[0].body.includes("y-axis"));
    same(axis.item.status, "open", "status");
    same(axis.item.comments.at(-1).body, "Viewer test: the labels are still missing.", "last message");
    await closeCard(ctx);
  }),
  doc("sample.png", "Zoom in, Zoom out, Fit and Ctrl+wheel resize the image as the readout says; the region box stays on its place", "DESIGN §6.2 Single Top Strip, ImageSvgViewer", async (ctx) => {
    await zoomControls(ctx, IMAGE);
    const fit = await zoomState(ctx, IMAGE);
    const p = await docPoint(ctx, IMAGE, 0.5, 0.5);
    const wheeled = await resized(ctx, IMAGE, fit.width, () => ctx.page.wheel(p.x, p.y, -100, { modifiers: CTRL }));
    expect(wheeled.width > fit.width, `after Ctrl+wheel up the width is ${wheeled.width.toFixed(1)}, fitted ${fit.width.toFixed(1)}`);
    expect(wheeled.percent > fit.percent, `after Ctrl+wheel up the readout says ${wheeled.percent}%, fitted ${fit.percent}%`);
    boxUnmoved(fit.box, wheeled.box, "after Ctrl+wheel");
    await resized(ctx, IMAGE, wheeled.width, () => stripControl(ctx, "Fit"));
  }),
  doc("sample.png", "an image zoomed wider than the pane pans to all of its edges", "DESIGN §6.2 ImageSvgViewer", async (ctx) => {
    await zoomedWiderReaches(ctx, IMAGE, async () => {
      const edges = async (d) => {
        for (let i = 0; i < 4; i++) {
          const p = await docPoint(ctx, ".af-image-stage", 0.5, 0.3);
          await ctx.page.drag(p.x, p.y, p.x + d, p.y + d);
        }
        return ctx.page.eval(() => {
          const img = __t.rect(document.querySelector(".af-image-el"));
          const stage = __t.rect(document.querySelector(".af-image-stage"));
          return [img.left - stage.left, img.top - stage.top, stage.right - img.right, stage.bottom - img.bottom];
        });
      };
      const [left, top] = await edges(200);
      const [, , right, bottom] = await edges(-200);
      expect([left, top, right, bottom].every((v) => v >= -1), `at the pan limits the image's edges are ${[left, top, right, bottom].map(Math.round)} px inside the pane (left, top, right, bottom)`);
    });
  }),
  doc("sample.png", "a card dragged right after it opens moves by the drag, although it is redrawn meanwhile", "DESIGN §6.2 Thread Cards", async (ctx) => {
    await clickLeftmostOpenTag(ctx);
    await ctx.page.waitFor("a card", () => {
      const card = __t.card();
      if (card) card.__beforeRedraw = true;
      return Boolean(card);
    });
    const before = await cardFromMarker(ctx);
    const grip = center(await rectOf(ctx, ".af-popover-card .af-drag-grip"));
    const [dx, dy] = [40, -20];
    await ctx.page.mouse("mousePressed", grip.x, grip.y, { buttons: 1 });
    await ctx.page.mouse("mouseMoved", grip.x + dx / 2, grip.y + dy / 2, { buttons: 1 });
    await ctx.page.waitFor("the card to be redrawn", () => __t.card() && !__t.card().__beforeRedraw);
    await ctx.page.mouse("mouseMoved", grip.x + dx, grip.y + dy, { buttons: 1 });
    await ctx.page.mouse("mouseReleased", grip.x + dx, grip.y + dy);
    await steady(ctx, "the card", () => cardFromMarker(ctx));
    const after = await cardFromMarker(ctx);
    same([Math.round(after.dx - before.dx), Math.round(after.dy - before.dy)], [dx, dy], "card movement for the drag");
    await closeCard(ctx);
  }),
  doc("sample.png", "a dragged card keeps its place next to its marker when the image zooms and pans", "DESIGN §6.2 Thread Cards, ImageSvgViewer", async (ctx) => {
    await clickLeftmostOpenTag(ctx);
    await cardText(ctx);
    await dragCard(ctx, 40, -20);
    const offset = await cardFromMarker(ctx);
    await cardFollows(ctx, offset, "Ctrl+wheel zoom", async () => {
      const m = center(await rectOf(ctx, ".af-spatial-box.is-selected"));
      await ctx.page.wheel(m.x, m.y, -100, { modifiers: CTRL });
    });
    await cardFollows(ctx, offset, "panning", async () => {
      const a = await docPoint(ctx, IMAGE, 0.5, 0.05);
      await ctx.page.drag(a.x, a.y, a.x - 60, a.y);
    });
    await cardFollows(ctx, offset, "Fit", () => stripControl(ctx, "Fit"));
  }),
  doc("sample.png", "a card dragged beside its marker stays clear of it when the image zooms in and out", "DESIGN §6.2 Thread Cards, ImageSvgViewer", async (ctx) => {
    await clickLeftmostOpenTag(ctx);
    await cardText(ctx);
    const marker = await rectOf(ctx, ".af-spatial-box.is-selected");
    const card = await rectOf(ctx, ".af-popover-card");
    await dragCard(ctx, Math.round(marker.right + 16 - card.left), Math.round(marker.top - card.top));
    // Each step zooms by about 1.12: the marker doubles in width, well past the 16 px gap, then shrinks.
    for (const delta of [...Array(7).fill(-100), ...Array(10).fill(100)]) {
      const what = delta < 0 ? "zooming in" : "zooming out";
      const m = center(await rectOf(ctx, ".af-spatial-box.is-selected"));
      await ctx.page.wheel(m.x, m.y, delta, { modifiers: CTRL });
      await steady(ctx, "the card", () => cardFromMarker(ctx));
      const [c, b] = await ctx.page.eval(() => [__t.rect(__t.card()), __t.rect(__t.shown(".af-spatial-box.is-selected")[0])]);
      expect(c.left >= b.right, `after ${what} the card (left ${Math.round(c.left)}) overlaps its marker (right ${Math.round(b.right)})`);
    }
    await stripControl(ctx, "Fit");
  }),
  doc("sample.png", "Reply on a card adds the note to the comment, which stays open", "DESIGN §6.2 Thread Cards", async (ctx) => {
    await replyOnCard(ctx, "sample.png", "Viewer test: a reply on the image card.");
    await stripIs(ctx, ["2 open"]);
    await closeCard(ctx);
  }),
  doc("sample.png", "right-click offers the documented entries; Region... then a drag opens a composer", "checklist: sample.png; DESIGN §6.2 Creating Comments", async (ctx) => {
    const p = await docPoint(ctx, IMAGE, 0.5, 0.5);
    same(await rightClickMenu(ctx, p.x, p.y), [MENU_ADD, MENU_REGION, MENU_WHOLE], "menu entries");
    await chooseMenu(ctx, MENU_REGION);
    const a = await docPoint(ctx, IMAGE, 0.6, 0.6);
    const b = await docPoint(ctx, IMAGE, 0.8, 0.8);
    await ctx.page.drag(a.x, a.y, b.x, b.y);
    await ctx.page.waitFor("the composer", () => document.querySelector(".af-inline-composer"));
    await expectCardInsideViewport(ctx);
    await clickButton(ctx, ".af-inline-composer", "Cancel");
    await nothingAppeared(ctx, "sample.png", await threads(ctx, "sample.png"));
  }),
  doc("sample.png", "Shift+drag creates a region comment with a crop; a corner handle resizes it before saving and keeps the text", "DESIGN §6.2 Creating Comments", async (ctx) => {
    const created = await regionComment(ctx, "sample.png", IMAGE, { x: 0.2, y: 0.86, w: 0.25, h: 0.08 }, async (a, b) => {
      await ctx.page.drag(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2, { modifiers: SHIFT });
      await ctx.page.waitFor("the composer", () => document.activeElement?.classList.contains("af-inline-textarea"));
      await ctx.page.type("Viewer test: ");
      const handle = center(await rectOf(ctx, ".af-spatial-handle-se"));
      await ctx.page.drag(handle.x, handle.y, b.x, b.y);
    }, "image region.");
    same(created.item.comments[0].body, "Viewer test: image region.", "the comment's text");
  }),
  doc("sample.png", "Ctrl+Enter saves the region comment, and Copy file in the top strip copies all open comments in this file", "DESIGN §6.2 Composer", async (ctx) => {
    await ctx.page.eval(() => (window.__copied = []));
    const body = "Viewer test: saved with Ctrl+Enter.";
    const created = await regionByShortcut(ctx, "sample.png", IMAGE, IMAGE_SHORTCUT_REGION, body, CTRL);
    await clickButton(ctx, ".af-top-strip-right", "Copy file");
    const copied = await ctx.page.waitFor("a clipboard write", () => window.__copied[0]);
    expect(copied.startsWith("Feedback from the user on workspace"), `copied "${copied.slice(0, 80)}"`);
    expect(copied.includes(body) && copied.includes(created.item.id.slice(0, 8)), "the prompt is missing the new comment");
    expect(!copied.includes("sample.pdf"), "Copy file should only include comments from sample.png");
  }),
  doc("sample.png", "Escape in an empty composer closes it and leaves nothing behind", "DESIGN §6.2 Composer", async (ctx) => {
    await escapeCancels(ctx, "sample.png", IMAGE, { x: 0.05, y: 0.4, w: 0.15, h: 0.1 });
  }),
  doc("sample.png", "Escape and starting another comment keep a half-written comment; Cancel discards it", "DESIGN §6.2 Composer", async (ctx) => {
    await composerKeepsText(ctx, "sample.png",
      () => shiftDragRegion(ctx, IMAGE, { x: 0.05, y: 0.4, w: 0.15, h: 0.1 }),
      () => menuAt(ctx, IMAGE, 0.5, 0.5, MENU_WHOLE));
  }),
  doc("sample.png", "Resolve with a note on a card resolves the comment with that note", "DESIGN §6.2 Thread Cards", async (ctx) => {
    await openRegionCard(ctx, IMAGE, IMAGE_SHORTCUT_REGION.x, IMAGE_SHORTCUT_REGION.y);
    await resolveOnCard(ctx, "sample.png", "Viewer test: resolved from the image card.", ["3 open", "Resolved (1)"]);
  }),

  // ------------------------------------------------------------------ reviewed.pdf (Incoming)
  doc("reviewed.pdf", "the reviewer's own highlight leaves the text under it readable", "DESIGN §6.2 PdfViewer", async (ctx) => {
    await open(ctx, "reviewed.pdf");
    const { text } = await introAndHighlight(ctx);
    // Mean brightness of the rendered page under the heading: text on a light highlight stays light overall.
    const brightness = await ctx.page.eval((r) => {
      const canvas = document.querySelector(".af-pdf-page[data-page='1'] canvas");
      const b = canvas.getBoundingClientRect();
      const k = canvas.width / b.width;
      const data = canvas
        .getContext("2d")
        .getImageData((r.left - b.left) * k, (r.top - b.top) * k, r.width * k, r.height * k).data;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
      return sum / (data.length / 4) / 255;
    }, text);
    expect(brightness > 0.5, `the heading's area has brightness ${brightness.toFixed(2)} (0 black, 1 white)`);
  }),
  doc("reviewed.pdf", "no Incoming marker is drawn until 2 incoming is used; then a grey dotted marker and a card that asks", "checklist: reviewed.pdf; DESIGN §6.2 Markers, Thread Cards", async (ctx) => {
    await open(ctx, "reviewed.pdf");
    const incoming = ".af-spatial-incoming";
    same(await ctx.page.eval((s) => __t.shown(s).length, incoming), 0, "Incoming markers before 2 incoming is used");
    await clickButton(ctx, ".af-top-strip-right", "2 incoming");
    const text = await cardText(ctx);
    expect(text.includes("Annotation found in reviewed.pdf by Ana. Keep it as a comment?"), `card says "${text.slice(0, 120)}"`);
    expect(!/\bYou\b/.test(text), "the card attributes the annotation to the user");
    expect(await ctx.page.eval((s) => __t.shown(s).length > 0, incoming), "no Incoming marker after 2 incoming is used");
    const buttons = await ctx.page.eval(() => __t.shown(".af-thread-action-row button", __t.card()).map((b) => b.textContent.trim()));
    same(buttons, ["Keep", "Delete"], "card actions");
    await expectCardInsideViewport(ctx);
    await shot(ctx, "reviewed-pdf-incoming");
  }),
  doc("reviewed.pdf", "Keep turns the annotation into an open comment tagged from PDF", "checklist: Incoming; DESIGN §6.2 Thread Cards", async (ctx) => {
    await ctx.page.eval(() => (window.__copied = []));
    const first = await cardText(ctx);
    await clickButton(ctx, ".af-popover-card", "Keep");
    await stripIs(ctx, ["2 open", "1 incoming"]);
    const kept = (await threads(ctx, "reviewed.pdf")).filter((d) => !d.item.incoming);
    same(kept.length, 2, "kept comments on the server");
    expect(kept.some((d) => first.includes(d.item.comments[0].body)), "kept a different annotation than the card showed");
    await ctx.page.waitFor("the from PDF tag", () => __t.shown(".af-origin-tag").some((t) => t.textContent === "from PDF"));
    await closeCard(ctx);
  }),
  doc("reviewed.pdf", "Delete removes the other annotation, also after a reload; nothing was copied", "checklist: Incoming; DESIGN §6.2 Thread Cards", async (ctx) => {
    await clickButton(ctx, ".af-top-strip-right", "1 incoming");
    await cardText(ctx);
    expect(!(await ctx.page.eval(() => __t.buttonIn(__t.card(), "Copy"))), "an Incoming card offers Copy");
    await clickButton(ctx, ".af-popover-card", "Delete");
    await stripIs(ctx, ["2 open"]);
    await ctx.page.reload();
    await ctx.page.waitFor("reviewed.pdf to render", READY.pdf);
    await sleep(400);
    await stripIs(ctx, ["2 open"]);
    same((await threads(ctx, "reviewed.pdf")).filter((d) => d.item.incoming).length, 0, "Incoming left on the server");
    same(await ctx.page.eval(() => window.__copied), [], "clipboard writes");
  }),

  // ------------------------------------------------------------------ sample.md
  doc("sample.md", "the open comment's card sits under its paragraph", "checklist: sample.md; DESIGN §6.2 Thread Cards", async (ctx) => {
    await open(ctx, "sample.md");
    const where = await ctx.page.eval(() => {
      const card = [...document.querySelectorAll(".af-inline-thread-card")].find((c) => c.textContent.includes("Out of date"));
      return card?.closest(".af-md-block")?.querySelector(".af-md-block-body")?.textContent.trim();
    });
    expect(where?.startsWith("Every thread lives"), `card is under "${where}"`);
  }),
  doc("sample.md", "the 2 open button and the card stepper expand one card at a time", "DESIGN §6.2 Thread Cards", async (ctx) => {
    await open(ctx, "sample.md");
    await clickButton(ctx, ".af-top-strip-right", "2 open");
    const [first] = await ctx.page.waitFor("one expanded card", () => {
      const ids = expandedMarkdownCards();
      return ids.length === 1 && ids;
    });
    await clickButton(ctx, ".af-inline-card-selected", "›");
    const now = await ctx.page.waitFor("another expanded card", (prev) => {
      const ids = expandedMarkdownCards();
      return ids.some((id) => id !== prev) && ids;
    }, first);
    same(now.length, 1, "expanded cards after stepping");
  }),
  doc("sample.md", "Escape closes the open card", "DESIGN §6.2 Thread Cards", async (ctx) => {
    await open(ctx, "sample.md");
    await clickButton(ctx, ".af-top-strip-right", "2 open");
    await ctx.page.waitFor("an expanded card", () => expandedMarkdownCards().length === 1);
    await ctx.page.key("Escape", "Escape", 27);
    await ctx.page.waitFor("the card to close", () => expandedMarkdownCards().length === 0);
  }),
  doc("sample.md", "the preview fits the pane: paragraphs wrap, only tables and code scroll sideways", "DESIGN §6.1 Target setup", async (ctx) => {
    const overflow = await ctx.page.eval(() => {
      const stage = document.querySelector(".af-md-stage");
      const right = stage.getBoundingClientRect().left + stage.clientWidth;
      return {
        stage: stage.scrollWidth - stage.clientWidth,
        paragraphs: [...document.querySelectorAll(".af-md-p")].filter((p) => p.getBoundingClientRect().right > right).length,
      };
    });
    same(overflow, { stage: 0, paragraphs: 0 }, "sideways overflow (px) and paragraphs past the pane's edge");
  }),
  doc("sample.md", "right-click a paragraph, Add Feedback Comment: the composer and the saved card sit under that block", "checklist: sample.md; DESIGN §6.2", async (ctx) => {
    const before = await threads(ctx, "sample.md");
    const block = ".af-md-block[data-source-line='17'] .af-md-block-body";
    const r = await rectOf(ctx, block);
    const menu = await rightClickMenu(ctx, r.left + 20, r.top + r.height / 2);
    same(menu, [MENU_ADD, MENU_WHOLE], "menu entries");
    await chooseMenu(ctx, MENU_ADD);
    await typeAndSave(ctx, "Viewer test: Markdown block comment.");
    const created = await newThread(ctx, before, "sample.md");
    same(created.item.anchor.selector.source_lines, { start_line: 17, end_line: 17 }, "anchored lines");
    const placed = await ctx.page.waitFor("the new card", () => {
      const card = [...document.querySelectorAll(".af-inline-thread-card")].find((c) => c.textContent.includes("Viewer test: Markdown"));
      const blockEl = card?.closest(".af-md-block");
      if (!blockEl) return null;
      return {
        line: blockEl.dataset.sourceLine,
        below: card.getBoundingClientRect().top >= blockEl.querySelector(".af-md-block-body").getBoundingClientRect().bottom - 1,
      };
    });
    same(placed, { line: "17", below: true }, "new card placement");
    await shot(ctx, "sample-md-comment");
  }),
  doc("sample.md", "Escape and starting another comment keep a half-written comment; Cancel discards it", "DESIGN §6.2 Composer", async (ctx) => {
    await composerKeepsText(ctx, "sample.md",
      () => menuAt(ctx, ".af-md-block[data-source-line='17'] .af-md-block-body", 0.1, 0.5, MENU_ADD),
      () => menuAt(ctx, ".af-md-block[data-source-line='3'] .af-md-block-body", 0.1, 0.5, MENU_ADD));
  }),
  doc("sample.md", "a comment on words selected in a paragraph quotes those words, in the paragraph's context", "DESIGN §3.3 MarkdownBlock; §6.2 Creating Comments", async (ctx) => {
    await open(ctx, "sample.md");
    const before = await threads(ctx, "sample.md");
    const words = "immutable anchors";
    const r = await ctx.page.eval((w) => {
      const text = document.querySelector(".af-md-block[data-source-line='3'] .af-md-p").firstChild;
      const range = document.createRange();
      range.setStart(text, text.textContent.indexOf(w));
      range.setEnd(text, text.textContent.indexOf(w) + w.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return __t.rect(range);
    }, words);
    same(await rightClickMenu(ctx, r.left + r.width / 2, r.top + r.height / 2), ["Copy", MENU_ADD, MENU_WHOLE], "menu entries with a selection");
    await chooseMenu(ctx, MENU_ADD);
    const header = await ctx.page.eval(() => document.querySelector(".af-inline-composer-header")?.textContent);
    expect(header?.includes(words), `composer header "${header}"`);
    await typeAndSave(ctx, "Viewer test: comment on selected words.");
    const sel = (await newThread(ctx, before, "sample.md")).item.anchor.selector;
    same(
      [sel.kind, sel.source_lines, sel.quote],
      [
        "markdown_block",
        { start_line: 3, end_line: 3 },
        {
          exact: words,
          prefix: "AgentFeedback coordinates human and AI agent review rounds through ",
          suffix: " and ephemeral live re-anchoring.",
        },
      ],
      "anchor"
    );
  }),
  doc("sample.md", "Raw shows the source and Preview brings the rendered blocks back", "checklist: sample.md; DESIGN §6.2 Single Top Strip", async (ctx) => {
    await clickButton(ctx, ".af-top-strip-left", "Raw");
    await ctx.page.waitFor("the raw source", () => __t.shown(".af-md-raw-host")[0]?.textContent.includes("# Architecture"));
    await shot(ctx, "sample-md-raw");
    await clickButton(ctx, ".af-top-strip-left", "Preview");
    await ctx.page.waitFor("the preview", () => __t.shown(".af-md-preview .af-md-block").length > 3);
  }),

  // ------------------------------------------------------------------ after edits to the files
  doc("sample.md", "after its paragraph moves to another section, the card follows it", "edit_scenarios.rs a_moved_markdown_block_gets_the_ordinal_the_viewer_uses", async (ctx) => {
    const file = path.join(ctx.workspace, "sample.md");
    const paragraph = "Every thread lives in its own deterministic JSON file under `.agent-feedback/threads/` so parallel branches merge cleanly.";
    const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    fs.writeFileSync(file, text.replace(`${paragraph}\n\n`, "").replace("### Details\n\n", `### Details\n\n${paragraph}\n\n`));
    await sleep(300);
    await open(ctx, "sample.md");
    const where = await ctx.page.eval(() => {
      const card = [...document.querySelectorAll(".af-inline-thread-card")].find((c) => c.textContent.includes("Out of date"));
      return card?.closest(".af-md-block")?.querySelector(".af-md-block-body")?.textContent.trim() ?? "(no card)";
    });
    expect(where.startsWith("Every thread lives"), `card is under "${where.slice(0, 60)}"`);
  }),
  doc("sample.pdf", "after the text moves down the page, the highlight follows it", "edit_scenarios.rs a_pdf_highlight_follows_text_moved_down_its_page", async (ctx) => {
    const file = path.join(ctx.workspace, "sample.pdf");
    fs.writeFileSync(file, shiftPdfContent(fs.readFileSync(file, "latin1"), -40), "latin1");
    await sleep(300);
    await open(ctx, "sample.pdf");
    await expectHighlightOnIntro(ctx);
  }),
];

/** `pdf` (one uncompressed content stream, classic xref) with its content moved by `dy` points. */
function shiftPdfContent(pdf, dy) {
  const shifted = pdf.replace(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/, (_, _len, body) => {
    const content = `q 1 0 0 1 0 ${dy} cm\n${body}\nQ`;
    return `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  const head = shifted.slice(0, shifted.indexOf("xref\n"));
  const offsets = [...head.matchAll(/^(\d+) 0 obj$/gm)].map((m) => [Number(m[1]), m.index]);
  const size = Math.max(...offsets.map(([n]) => n)) + 1;
  const rows = ["0000000000 65535 f "];
  for (let n = 1; n < size; n++) {
    const off = offsets.find(([m]) => m === n)?.[1] ?? 0;
    rows.push(`${String(off).padStart(10, "0")} 00000 n `);
  }
  const trailer = shifted.slice(shifted.indexOf("trailer"), shifted.indexOf("startxref"));
  return `${head}xref\n0 ${size}\n${rows.join("\n")}\n${trailer}startxref\n${head.length}\n%%EOF\n`;
}
