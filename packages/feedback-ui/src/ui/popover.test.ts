import test from "node:test";
import assert from "node:assert/strict";
import { positionFloatingPopover } from "./popover.js";

function installViewport(width: number, height: number): () => void {
  const g = globalThis as Record<string, unknown>;
  const prevWin = g["window"];
  g["window"] = {
    innerWidth: width,
    innerHeight: height,
  };
  return () => {
    g["window"] = prevWin;
  };
}

function makeFakePopover(w = 330, h = 220): HTMLElement {
  return {
    offsetWidth: w,
    offsetHeight: h,
    style: {} as CSSStyleDeclaration,
  } as unknown as HTMLElement;
}

test("positionFloatingPopover uses fixed positioning, z-index 1000, and clamps within 12px viewport padding", () => {
  const restore = installViewport(1000, 700);
  try {
    // 1. Standard click near top-left places popover right next to anchor
    const card1 = makeFakePopover(330, 220);
    const pos1 = positionFloatingPopover(card1, { left: 100, top: 120, width: 20, height: 20 });
    assert.equal(card1.style.position, "fixed");
    assert.equal(card1.style.zIndex, "1000");
    assert.equal(pos1.left, 130);
    assert.equal(pos1.top, 120);

    // 2. Click near right & bottom edges flips left and clamps inside 12px padding
    const card2 = makeFakePopover(330, 220);
    const pos2 = positionFloatingPopover(card2, { left: 950, top: 660, width: 0, height: 0 });
    assert.ok(pos2.left >= 12 && pos2.left + 330 <= 1000 - 12);
    assert.ok(pos2.top >= 12 && pos2.top + 220 <= 700 - 12);
    assert.equal(pos2.top, 700 - 220 - 12);

    // 3. Negative anchor coordinates (e.g. scrolled page edge) clamp to >= 12px
    const card3 = makeFakePopover(330, 220);
    const pos3 = positionFloatingPopover(card3, { left: -200, top: -150, width: 40, height: 40 });
    assert.equal(pos3.left, 12);
    assert.equal(pos3.top, 12);
  } finally {
    restore();
  }
});
