import type { Geometry2D, NormRect } from "@agent-feedback/protocol";

export const MAX_CROP_EDGE_PX = 1568;
export const DEFAULT_CROP_MARGIN_RATIO = 0.06;
export const DEFAULT_CONTEXT_MARGIN_RATIO = 0.25;

export interface CropPixelRegion {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  outWidth: number;
  outHeight: number;
}

export interface CropRegionOptions {
  marginRatio?: number;
  maxEdgePx?: number;
  minPointCropPx?: number;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Clamps a `NormRect` strictly into `[0, 1]` bounds with non-zero `(w, h)`
 * so it always passes `feedback-domain` `NormRect::validate()`.
 */
export function clampNormRect(rect: NormRect, minSpan = 0.002): NormRect {
  const safeMin = Math.min(
    1,
    Math.max(1e-6, Number.isFinite(minSpan) ? minSpan : 0.002)
  );
  let x = clamp01(rect.x);
  let y = clamp01(rect.y);
  let w = Number.isFinite(rect.w) ? Math.max(safeMin, rect.w) : safeMin;
  let h = Number.isFinite(rect.h) ? Math.max(safeMin, rect.h) : safeMin;

  if (w >= 1) {
    x = 0;
    w = 1;
  } else if (x + w > 1) {
    if (1 - x < safeMin) {
      x = Math.max(0, 1 - safeMin);
      w = 1 - x;
    } else {
      w = 1 - x;
    }
  }

  if (h >= 1) {
    y = 0;
    h = 1;
  } else if (y + h > 1) {
    if (1 - y < safeMin) {
      y = Math.max(0, 1 - safeMin);
      h = 1 - y;
    } else {
      h = 1 - y;
    }
  }

  return { x, y, w, h };
}

/**
 * Clamps any `Geometry2D` (`point` or `rect`) into valid `[0, 1]` coordinates.
 */
export function clampGeometry2D(
  geometry: Geometry2D,
  minSpan = 0.002
): Geometry2D {
  if (geometry.kind === "point") {
    return {
      kind: "point",
      x: clamp01(geometry.x),
      y: clamp01(geometry.y),
    };
  }
  const r = clampNormRect(geometry, minSpan);
  return { kind: "rect", x: r.x, y: r.y, w: r.w, h: r.h };
}

/**
 * Normalizes arbitrary drag start/end `[0, 1]` coordinates (any drag direction)
 * into a valid `NormRect`.
 */
export function rectFromDragPoints(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  minSpan = 0.002
): NormRect {
  const sx = clamp01(startX);
  const sy = clamp01(startY);
  const ex = clamp01(endX);
  const ey = clamp01(endY);
  return clampNormRect(
    {
      x: Math.min(sx, ex),
      y: Math.min(sy, ey),
      w: Math.abs(ex - sx),
      h: Math.abs(ey - sy),
    },
    minSpan
  );
}

/**
 * Maps client coordinates within a DOM bounding box into normalized `[0, 1]` visual coordinates.
 */
export function pointFromClientCoords(
  clientX: number,
  clientY: number,
  bounds: { left: number; top: number; width: number; height: number }
): { x: number; y: number } {
  const safeW = bounds.width > 0 ? bounds.width : 1;
  const safeH = bounds.height > 0 ? bounds.height : 1;
  return {
    x: clamp01((clientX - bounds.left) / safeW),
    y: clamp01((clientY - bounds.top) / safeH),
  };
}

export function isSignificantDrag(
  startClientX: number,
  startClientY: number,
  endClientX: number,
  endClientY: number,
  thresholdPx = 6
): boolean {
  const dx = endClientX - startClientX;
  const dy = endClientY - startClientY;
  return Math.hypot(dx, dy) >= thresholdPx;
}

export function geometryAnchorPoint(geometry: Geometry2D): {
  x: number;
  y: number;
} {
  if (geometry.kind === "point") {
    return { x: clamp01(geometry.x), y: clamp01(geometry.y) };
  }
  return {
    x: clamp01(geometry.x + geometry.w),
    y: clamp01(geometry.y),
  };
}

/**
 * Maps a region in `[0, 1]` coordinates of `box` to a box in the same units as `box`; a point
 * becomes a 14-unit square at its location.
 */
export function geometryScreenBox(
  geometry: Geometry2D,
  box: { left: number; top: number; width: number; height: number }
): { left: number; top: number; width: number; height: number } {
  if (geometry.kind === "rect") {
    return {
      left: box.left + geometry.x * box.width,
      top: box.top + geometry.y * box.height,
      width: geometry.w * box.width,
      height: geometry.h * box.height,
    };
  }
  const pt = geometryAnchorPoint(geometry);
  return {
    left: box.left + pt.x * box.width,
    top: box.top + pt.y * box.height,
    width: 14,
    height: 14,
  };
}

/**
 * Computes source pixel crop bounds (`sx, sy, sw, sh`) with ~6% context margin
 * and output dimensions (`outWidth, outHeight`) capped at `<= 1568px` longest edge.
 */
export function computeCropPixelRegion(
  geometry: Geometry2D,
  surfaceWidthPx: number,
  surfaceHeightPx: number,
  options?: CropRegionOptions
): CropPixelRegion {
  const W = Math.max(
    1,
    Math.round(Number.isFinite(surfaceWidthPx) ? surfaceWidthPx : 1)
  );
  const H = Math.max(
    1,
    Math.round(Number.isFinite(surfaceHeightPx) ? surfaceHeightPx : 1)
  );
  const marginRatio = Math.max(
    0,
    Number.isFinite(options?.marginRatio)
      ? (options?.marginRatio as number)
      : DEFAULT_CROP_MARGIN_RATIO
  );
  const maxEdgePx = Math.max(
    1,
    Math.round(
      Number.isFinite(options?.maxEdgePx)
        ? (options?.maxEdgePx as number)
        : MAX_CROP_EDGE_PX
    )
  );
  const minPointCropPx = Math.max(
    1,
    Math.round(
      Number.isFinite(options?.minPointCropPx)
        ? (options?.minPointCropPx as number)
        : 160
    )
  );

  let sx: number;
  let sy: number;
  let ex: number;
  let ey: number;

  if (geometry.kind === "rect") {
    const r = clampNormRect(geometry);
    const rawX1 = r.x * W;
    const rawY1 = r.y * H;
    const rawX2 = (r.x + r.w) * W;
    const rawY2 = (r.y + r.h) * H;
    const boxW = rawX2 - rawX1;
    const boxH = rawY2 - rawY1;
    const padX =
      marginRatio > 0
        ? Math.max(boxW * marginRatio, Math.min(W * marginRatio * 0.5, 24))
        : 0;
    const padY =
      marginRatio > 0
        ? Math.max(boxH * marginRatio, Math.min(H * marginRatio * 0.5, 24))
        : 0;
    sx = Math.max(0, Math.floor(rawX1 - padX));
    sy = Math.max(0, Math.floor(rawY1 - padY));
    ex = Math.min(W, Math.ceil(rawX2 + padX));
    ey = Math.min(H, Math.ceil(rawY2 + padY));
  } else {
    const px = clamp01(geometry.x) * W;
    const py = clamp01(geometry.y) * H;
    const halfW = Math.max(minPointCropPx / 2, W * marginRatio);
    const halfH = Math.max(minPointCropPx / 2, H * marginRatio);
    sx = Math.max(0, Math.floor(px - halfW));
    sy = Math.max(0, Math.floor(py - halfH));
    ex = Math.min(W, Math.ceil(px + halfW));
    ey = Math.min(H, Math.ceil(py + halfH));
  }

  // Ensure non-empty source crop even when coordinates sit right on an edge.
  if (ex <= sx) {
    if (sx > 0) sx -= 1;
    else ex = Math.min(W, sx + 1);
  }
  if (ey <= sy) {
    if (sy > 0) sy -= 1;
    else ey = Math.min(H, sy + 1);
  }

  const sw = Math.max(1, ex - sx);
  const sh = Math.max(1, ey - sy);
  const longest = Math.max(sw, sh);
  const scale = longest > maxEdgePx ? maxEdgePx / longest : 1;

  return {
    sx,
    sy,
    sw,
    sh,
    outWidth: Math.max(1, Math.min(maxEdgePx, Math.round(sw * scale))),
    outHeight: Math.max(1, Math.min(maxEdgePx, Math.round(sh * scale))),
  };
}

/**
 * Computes a wider ~25% context crop around a spatial region, capped at `<= 1280px` longest edge.
 */
export function computeContextCropPixelRegion(
  geometry: Geometry2D,
  surfaceWidthPx: number,
  surfaceHeightPx: number,
  maxEdgePx = 1280
): CropPixelRegion {
  return computeCropPixelRegion(geometry, surfaceWidthPx, surfaceHeightPx, {
    marginRatio: DEFAULT_CONTEXT_MARGIN_RATIO,
    maxEdgePx,
    minPointCropPx: 360,
  });
}
