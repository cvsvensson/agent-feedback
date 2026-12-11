import { svgEl } from "./ui/dom.js";

export type IconName =
  | "messageSquare"
  | "trash"
  | "chevronRight"
  | "chevronDown"
  | "alertCircle"
  | "x"
  | "eye"
  | "code"
  | "copy";

type SvgShape =
  | { tag: "path"; d: string }
  | { tag: "circle"; cx: number; cy: number; r: number }
  | {
      tag: "rect";
      x: number;
      y: number;
      width: number;
      height: number;
      rx?: number;
    }
  | { tag: "polyline"; points: string };

const ICON_SHAPES: Record<IconName, SvgShape[]> = {
  messageSquare: [
    {
      tag: "path",
      d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
    },
  ],
  trash: [
    { tag: "path", d: "M3 6h18" },
    { tag: "path", d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" },
    { tag: "path", d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" },
  ],
  chevronRight: [{ tag: "polyline", points: "9 18 15 12 9 6" }],
  chevronDown: [{ tag: "polyline", points: "6 9 12 15 18 9" }],
  alertCircle: [
    { tag: "circle", cx: 12, cy: 12, r: 10 },
    { tag: "path", d: "M12 8v4" },
    { tag: "path", d: "M12 16h.01" },
  ],
  x: [
    { tag: "path", d: "M18 6 6 18" },
    { tag: "path", d: "m6 6 12 12" },
  ],
  eye: [
    { tag: "path", d: "M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" },
    { tag: "circle", cx: 12, cy: 12, r: 3 },
  ],
  code: [
    { tag: "polyline", points: "16 18 22 12 16 6" },
    { tag: "polyline", points: "8 6 2 12 8 18" },
  ],
  copy: [
    { tag: "rect", x: 9, y: 9, width: 13, height: 13, rx: 2 },
    { tag: "path", d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" },
  ],
};

export function createIcon(
  name: IconName,
  size = 15,
  className = ""
): SVGSVGElement {
  const shapes = ICON_SHAPES[name];
  const children = shapes.map((shape) => {
    switch (shape.tag) {
      case "path":
        return svgEl("path", { d: shape.d });
      case "circle":
        return svgEl("circle", { cx: shape.cx, cy: shape.cy, r: shape.r });
      case "rect":
        return svgEl("rect", {
          x: shape.x,
          y: shape.y,
          width: shape.width,
          height: shape.height,
          rx: shape.rx,
        });
      case "polyline":
        return svgEl("polyline", { points: shape.points });
    }
  });

  return svgEl(
    "svg",
    {
      className: className ? `af-icon ${className}` : "af-icon",
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.75",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    },
    ...children
  );
}
