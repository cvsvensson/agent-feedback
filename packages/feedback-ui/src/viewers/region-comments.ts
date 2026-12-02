import type {
  ArtifactTarget,
  Geometry2D,
  ViewportInfo,
} from "@agent-feedback/protocol";
import type { DraftAnchorInput } from "@agent-feedback/protocol";
import {
  computeContextCropPixelRegion,
  computeCropPixelRegion,
  type CropPixelRegion,
} from "../core/spatial.js";

type CropSource = HTMLCanvasElement | HTMLImageElement;
type Crop = { bytes: Uint8Array; width: number; height: number };

async function capturePngCrop(
  source: CropSource,
  region: CropPixelRegion
): Promise<Crop | null> {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = region.outWidth;
    canvas.height = region.outHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx || typeof canvas.toBlob !== "function") return null;
    ctx.drawImage(
      source,
      region.sx,
      region.sy,
      region.sw,
      region.sh,
      0,
      0,
      region.outWidth,
      region.outHeight
    );
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), "image/png")
    );
    if (!blob) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { bytes, width: region.outWidth, height: region.outHeight };
  } catch {
    return null;
  }
}

/**
 * A region draft with PNG crops taken from `source` (`width`×`height` pixels): the region
 * itself and, unless it covers most of the surface, its surroundings.
 */
export async function regionDraft(
  target: ArtifactTarget,
  region: {
    page: number | null;
    geometry: Geometry2D;
    viewport: ViewportInfo;
    nearby_text: string | null;
  },
  source: CropSource | null,
  width: number,
  height: number
): Promise<DraftAnchorInput> {
  const { geometry } = region;
  const canCrop =
    source !== null && typeof document !== "undefined" && width >= 1 && height >= 1;
  const tight = canCrop
    ? await capturePngCrop(source, computeCropPixelRegion(geometry, width, height))
    : null;
  const areaRatio = geometry.kind === "rect" ? geometry.w * geometry.h : 0.05;
  const context =
    canCrop && areaRatio < 0.55
      ? await capturePngCrop(
          source,
          computeContextCropPixelRegion(geometry, width, height)
        )
      : null;
  return {
    target,
    selector: {
      kind: "spatial_region",
      diff_side: null,
      snapshot: null,
      context_snapshot: null,
      outline_path: [],
      ...region,
    },
    snapshotBytes: tight?.bytes,
    snapshotMeta: tight ? { width: tight.width, height: tight.height } : undefined,
    contextSnapshotBytes: context?.bytes,
    contextSnapshotMeta: context
      ? { width: context.width, height: context.height }
      : undefined,
  };
}
