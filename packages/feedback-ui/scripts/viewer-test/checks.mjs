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
`;

const MENU_ADD = "Add Feedback Comment";
const MENU_REGION = "Add Feedback Comment on Region...";
const MENU_WHOLE = "Add Feedback Comment on Whole File";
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
  py: () => document.querySelector(".af-code-row"),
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
  try {
    await ctx.page.waitFor(`strip ${JSON.stringify(expected)}`, (want) =>
      JSON.stringify(__t.strip()) === want,
      JSON.stringify(expected)
    );
  } catch {
    same(await ctx.page.eval(() => __t.strip()), expected, "top strip");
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
}

const PDF_PAGE = ".af-pdf-page[data-page='1']";
const IMAGE = ".af-image-el";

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
    ["reviewed.pdf", ["2 incoming"]],
  ].map(([file, labels]) =>
    doc(file, `top strip shows ${labels.join(", ")} and hides zero counts`, "checklist: strip; DESIGN §6.2 Single Top Strip", async (ctx) => {
      await open(ctx, file);
      await stripIs(ctx, labels);
    })
  ),

  // ------------------------------------------------------------------ sample.pdf
  doc("sample.pdf", 'the text highlight sits on "1 Introduction"', "checklist: sample.pdf", async (ctx) => {
    await open(ctx, "sample.pdf");
    await expectHighlightOnIntro(ctx);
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
    expect(copied.startsWith("Address this feedback comment in workspace"), `copied "${copied.slice(0, 80)}"`);
    expect(copied.includes("Call this section 'Motivation'."), "the prompt lacks the comment");
    expect(!copied.includes("Replace this placeholder"), "the prompt includes another comment");
    await closeCard(ctx);
  }),
  doc("sample.pdf", "the 2 open button and the card stepper go through the comments in creation order", "DESIGN §6.2 Single Top Strip, Thread Cards", async (ctx) => {
    const seen = [];
    const current = async () => {
      const text = await cardText(ctx);
      const step = await ctx.page.eval(() => __t.card().querySelector(".af-stepper-count")?.textContent);
      return `${step} ${text.includes("Motivation") ? "highlight" : text.includes("placeholder") ? "region" : "?"}`;
    };
    await clickButton(ctx, ".af-top-strip-right", "2 open");
    seen.push(await current());
    await clickButton(ctx, ".af-popover-card", "›");
    await sleep(200);
    seen.push(await current());
    await clickButton(ctx, ".af-popover-card", "›");
    await sleep(200);
    seen.push(await current());
    await ctx.page.key("[", "BracketLeft", 219, 1);
    await sleep(200);
    seen.push(await current());
    same(seen, ["1/2 highlight", "2/2 region", "1/2 highlight", "2/2 region"], "cards stepped through (› › Alt+[)");
    await closeCard(ctx);
  }),
  doc("sample.pdf", "right-click offers exactly the documented entries", "DESIGN §6.2 Creating Comments", async (ctx) => {
    const p = await docPoint(ctx, PDF_PAGE, 0.5, 0.97);
    const menu = await rightClickMenu(ctx, p.x, p.y);
    same([...menu].sort(), [MENU_ADD, MENU_REGION, MENU_WHOLE].sort(), "menu entries");
    same(menu.at(-1), MENU_WHOLE, "last entry");
    await ctx.page.key("Escape", "Escape", 27);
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
  doc("sample.png", "right-click offers the documented entries; Region... then a drag opens a composer", "checklist: sample.png; DESIGN §6.2 Creating Comments", async (ctx) => {
    const p = await docPoint(ctx, IMAGE, 0.5, 0.5);
    const menu = await rightClickMenu(ctx, p.x, p.y);
    same([...menu].sort(), [MENU_ADD, MENU_REGION, MENU_WHOLE].sort(), "menu entries");
    same(menu.at(-1), MENU_WHOLE, "last entry");
    await chooseMenu(ctx, MENU_REGION);
    const a = await docPoint(ctx, IMAGE, 0.6, 0.6);
    const b = await docPoint(ctx, IMAGE, 0.8, 0.8);
    await ctx.page.drag(a.x, a.y, b.x, b.y);
    await ctx.page.waitFor("the composer", () => document.querySelector(".af-inline-composer"));
    await expectCardInsideViewport(ctx);
    await clickButton(ctx, ".af-inline-composer", "Cancel");
    await nothingAppeared(ctx, "sample.png", await threads(ctx, "sample.png"));
  }),
  doc("sample.png", "Shift+drag creates a region comment with a crop", "DESIGN §6.2 Creating Comments", async (ctx) => {
    await regionComment(ctx, "sample.png", IMAGE, { x: 0.2, y: 0.86, w: 0.25, h: 0.08 }, (a, b) => ctx.page.drag(a.x, a.y, b.x, b.y, { modifiers: SHIFT }), "Viewer test: image region.");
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
  doc("reviewed.pdf", "nothing is drawn until 2 incoming is used; then a grey dotted marker and a card that asks", "checklist: reviewed.pdf; DESIGN §6.2 Markers, Thread Cards", async (ctx) => {
    await open(ctx, "reviewed.pdf");
    const markers = ".af-pdf-text-highlight, .af-spatial-box, .af-spatial-tag, .af-spatial-pin-group";
    same(await ctx.page.eval((s) => __t.shown(s).length, markers), 0, "markers before 2 incoming is used");
    await clickButton(ctx, ".af-top-strip-right", "2 incoming");
    const text = await cardText(ctx);
    expect(text.includes("Annotation found in reviewed.pdf by Ana. Keep it as a comment?"), `card says "${text.slice(0, 120)}"`);
    expect(!/\bYou\b/.test(text), "the card attributes the annotation to the user");
    const marker = await ctx.page.eval((s) => {
      const m = __t.shown(s)[0];
      return m && { cls: m.className.baseVal ?? m.className, dash: getComputedStyle(m).strokeDasharray };
    }, markers);
    expect(marker && marker.cls.includes("af-spatial-incoming"), `marker: ${JSON.stringify(marker)}`);
    const buttons = await ctx.page.eval(() => __t.shown(".af-thread-action-row button", __t.card()).map((b) => b.textContent.trim()));
    same(buttons, ["Keep", "Delete"], "card actions");
    await expectCardInsideViewport(ctx);
    await shot(ctx, "reviewed-pdf-incoming");
  }),
  doc("reviewed.pdf", "Keep turns the annotation into an open comment tagged from PDF", "checklist: Incoming; DESIGN §6.2 Thread Cards", async (ctx) => {
    await ctx.page.eval(() => (window.__copied = []));
    const first = await cardText(ctx);
    await clickButton(ctx, ".af-popover-card", "Keep");
    await stripIs(ctx, ["1 open", "1 incoming"]);
    const kept = (await threads(ctx, "reviewed.pdf")).filter((d) => !d.item.incoming);
    same(kept.length, 1, "kept comments on the server");
    expect(first.includes(kept[0].item.comments[0].body), "kept a different annotation than the card showed");
    await ctx.page.waitFor("the from PDF tag", () => __t.shown(".af-origin-tag").some((t) => t.textContent === "from PDF"));
    await closeCard(ctx);
  }),
  doc("reviewed.pdf", "Delete removes the other annotation, also after a reload; nothing was copied", "checklist: Incoming; DESIGN §6.2 Thread Cards", async (ctx) => {
    await clickButton(ctx, ".af-top-strip-right", "1 incoming");
    await cardText(ctx);
    expect(!(await ctx.page.eval(() => __t.buttonIn(__t.card(), "Copy"))), "an Incoming card offers Copy");
    await clickButton(ctx, ".af-popover-card", "Delete");
    await stripIs(ctx, ["1 open"]);
    await ctx.page.reload();
    await ctx.page.waitFor("reviewed.pdf to render", READY.pdf);
    await sleep(400);
    await stripIs(ctx, ["1 open"]);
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
  doc("sample.md", "Raw shows the source and Preview brings the rendered blocks back", "checklist: sample.md; DESIGN §6.2 Single Top Strip", async (ctx) => {
    await clickButton(ctx, ".af-top-strip-left", "Raw");
    await ctx.page.waitFor("the raw source", () => __t.shown(".af-md-raw-host")[0]?.textContent.includes("# Architecture"));
    await shot(ctx, "sample-md-raw");
    await clickButton(ctx, ".af-top-strip-left", "Preview");
    await ctx.page.waitFor("the preview", () => __t.shown(".af-md-preview .af-md-block").length > 3);
  }),

  // ------------------------------------------------------------------ after edits to the files
  // The stored block ordinal is wrong after the move (see the ignored test in edit_scenarios.rs),
  // but the viewer places cards by the re-anchored source lines.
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
  }, { knownFailure: "PDF re-anchoring finds a quote's page but never moves its highlight" }),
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
