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

function makeFakePopover(w = 340, h = 220): HTMLElement {
  return {
    offsetWidth: w,
    offsetHeight: h,
    style: {} as CSSStyleDeclaration,
  } as unknown as HTMLElement;
}

test("positionFloatingPopover measures offsetHeight for smart above/below placement (top >= 40) and preserves (dx, dy) drag offset", () => {
  const restore = installViewport(1000, 700);
  try {
    // 1. Box near upper area -> plenty of space below -> places below target rect without covering it
    const cardBelow = makeFakePopover(340, 220);
    const pos1 = positionFloatingPopover(cardBelow, {
      left: 100,
      top: 120,
      width: 200,
      height: 100,
    });
    assert.equal(cardBelow.style.position, "fixed");
    assert.equal(cardBelow.style.zIndex, "1000");
    assert.equal(pos1.placement, "below");
    assert.equal(pos1.left, 100);
    assert.equal(pos1.top, 228); // 120 + 100 + 8 gap

    // 2. Box near bottom -> spaceBelow insufficient -> flips cleanly ABOVE target rect using offsetHeight
    const cardAbove = makeFakePopover(340, 260);
    const pos2 = positionFloatingPopover(cardAbove, {
      left: 120,
      top: 480,
      width: 180,
      height: 120,
    });
    assert.equal(pos2.placement, "above");
    assert.equal(pos2.top, 480 - 8 - 260); // 212, clears [480..600]

    // 3. Large box where neither side fits completely -> anchors at edge with larger gap
    const cardTallPlot = makeFakePopover(340, 240);
    const pos3 = positionFloatingPopover(cardTallPlot, {
      left: 80,
      top: 70,
      width: 240,
      height: 460,
    });
    // spaceAbove = 70 - 40 - 8 = 22, spaceBelow = 688 - 530 - 8 = 150 -> anchors at bottom edge
    assert.equal(pos3.placement, "below");
    assert.equal(pos3.top, 700 - 12 - 240);

    // 4. Negative / offscreen top coordinates always clear the 32px top strip (top >= 40)
    const cardClamp = makeFakePopover(340, 220);
    const pos4 = positionFloatingPopover(cardClamp, {
      left: -200,
      top: -150,
      width: 40,
      height: 40,
    });
    assert.equal(pos4.left, 12);
    assert.ok(pos4.top >= 40);

    // 5. Persistent (dx, dy) drag offset shifts position cleanly and keeps locked placement even if height grows
    const cardDragged = makeFakePopover(340, 280);
    const pos5 = positionFloatingPopover(
      cardDragged,
      { left: 100, top: 120, width: 200, height: 100 },
      { dragOffset: { dx: 150, dy: -40, placement: "below" } }
    );
    assert.equal(pos5.placement, "below");
    assert.equal(pos5.left, 250);
    assert.equal(pos5.top, 228 - 40);
  } finally {
    restore();
  }
});
