import test from "node:test";
import assert from "node:assert/strict";
import {
  clampGeometry2D,
  clampNormRect,
  computeContextCropPixelRegion,
  computeCropPixelRegion,
  geometryAnchorPoint,
  geometryCenterPoint,
  isSignificantDrag,
  MAX_CROP_EDGE_PX,
  pointFromClientCoords,
  rectFromDragPoints,
} from "./spatial.js";

test("clampNormRect and rectFromDragPoints keep coordinates strictly inside [0, 1]", () => {
  const clamped = clampNormRect({ x: -0.2, y: 0.9999, w: 0, h: 0.5 });
  assert.ok(clamped.x >= 0 && clamped.x <= 1);
  assert.ok(clamped.y >= 0 && clamped.y <= 1);
  assert.ok(clamped.w > 0 && clamped.w <= 1);
  assert.ok(clamped.h > 0 && clamped.h <= 1);
  assert.ok(clamped.x + clamped.w <= 1);
  assert.ok(clamped.y + clamped.h <= 1);

  const atCorner = clampNormRect({ x: 1, y: 1, w: 0.1, h: 0.1 });
  assert.ok(atCorner.x < 1 && atCorner.y < 1);
  assert.ok(atCorner.x + atCorner.w <= 1);
  assert.ok(atCorner.y + atCorner.h <= 1);

  // Reverse drag (bottom-right to top-left)
  const dragged = rectFromDragPoints(0.8, 0.7, 0.2, 0.3);
  assert.ok(Math.abs(dragged.x - 0.2) < 1e-9);
  assert.ok(Math.abs(dragged.y - 0.3) < 1e-9);
  assert.ok(Math.abs(dragged.w - 0.6) < 1e-9);
  assert.ok(Math.abs(dragged.h - 0.4) < 1e-9);

  const clampedPt = clampGeometry2D({ kind: "point", x: 1.4, y: -0.2 });
  assert.deepEqual(clampedPt, { kind: "point", x: 1, y: 0 });
});

test("pointFromClientCoords, drag threshold, and anchor helpers", () => {
  const pt = pointFromClientCoords(150, 250, {
    left: 100,
    top: 200,
    width: 200,
    height: 100,
  });
  assert.deepEqual(pt, { x: 0.25, y: 0.5 });

  assert.equal(isSignificantDrag(10, 10, 12, 13, 6), false);
  assert.equal(isSignificantDrag(10, 10, 16, 10, 6), true);

  assert.deepEqual(
    geometryAnchorPoint({ kind: "rect", x: 0.2, y: 0.1, w: 0.3, h: 0.4 }),
    { x: 0.5, y: 0.1 }
  );
  const center = geometryCenterPoint({
    kind: "rect",
    x: 0.2,
    y: 0.1,
    w: 0.3,
    h: 0.4,
  });
  assert.ok(Math.abs(center.x - 0.35) < 1e-9);
  assert.ok(Math.abs(center.y - 0.3) < 1e-9);
});

test("computeCropPixelRegion adds ~6% context margin and caps longest edge at <= 1568px", () => {
  // High-resolution surface where raw crop exceeds 1568px
  const region = computeCropPixelRegion(
    { kind: "rect", x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
    4000,
    3000
  );
  // Raw box is 3200 x 1200 -> padded by ~6% on each side -> longest edge scaled to 1568px
  assert.ok(region.sx < 400);
  assert.ok(region.sy < 300);
  assert.ok(region.sw > 3200);
  assert.ok(region.sh > 1200);
  assert.equal(Math.max(region.outWidth, region.outHeight), MAX_CROP_EDGE_PX);
  assert.ok(region.outWidth === 1568);
  assert.ok(region.outHeight > 0 && region.outHeight < 1568);

  // Small crop stays un-upscaled and >= 1px
  const small = computeCropPixelRegion(
    { kind: "rect", x: 0.25, y: 0.25, w: 0.25, h: 0.25 },
    800,
    600
  );
  assert.equal(small.outWidth, small.sw);
  assert.equal(small.outHeight, small.sh);
  assert.ok(small.sw > 200 && small.sh > 150);

  // Point crop near corner stays inside bounds and produces positive dimensions
  const pointCrop = computeCropPixelRegion(
    { kind: "point", x: 0, y: 1 },
    1000,
    800
  );
  assert.equal(pointCrop.sx, 0);
  assert.ok(pointCrop.sy >= 0 && pointCrop.sy + pointCrop.sh <= 800);
  assert.ok(pointCrop.outWidth >= 1 && pointCrop.outHeight >= 1);

  // Wider context crop covers >= tight crop
  const ctxCrop = computeContextCropPixelRegion(
    { kind: "rect", x: 0.4, y: 0.4, w: 0.1, h: 0.1 },
    2000,
    2000
  );
  const tightCrop = computeCropPixelRegion(
    { kind: "rect", x: 0.4, y: 0.4, w: 0.1, h: 0.1 },
    2000,
    2000
  );
  assert.ok(ctxCrop.sw > tightCrop.sw);
  assert.ok(ctxCrop.sh > tightCrop.sh);
  assert.ok(Math.max(ctxCrop.outWidth, ctxCrop.outHeight) <= 1280);
});
