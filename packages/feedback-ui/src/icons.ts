import { svgEl } from "./ui/dom.js";

export type IconName =
  | "messageSquare"
  | "plus"
  | "check"
  | "rotateCcw"
  | "trash"
  | "chevronRight"
  | "chevronDown"
  | "alertCircle"
  | "x"
  | "user"
  | "bot"
  | "arrowUpRight"
  | "eye"
  | "code"
  | "boxSelect"
  | "zoomIn"
  | "zoomOut"
  | "maximize"
  | "pin";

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
  plus: [
    { tag: "path", d: "M12 5v14" },
    { tag: "path", d: "M5 12h14" },
  ],
  check: [{ tag: "polyline", points: "20 6 9 17 4 12" }],
  rotateCcw: [
    { tag: "path", d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" },
    { tag: "path", d: "M3 3v5h5" },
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
  user: [
    { tag: "path", d: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" },
    { tag: "circle", cx: 12, cy: 7, r: 4 },
  ],
  bot: [
    { tag: "path", d: "M12 8V4H8" },
    { tag: "rect", x: 4, y: 8, width: 16, height: 12, rx: 2 },
    { tag: "path", d: "M2 14h2" },
    { tag: "path", d: "M20 14h2" },
    { tag: "path", d: "M15 13v2" },
    { tag: "path", d: "M9 13v2" },
  ],
  arrowUpRight: [
    { tag: "path", d: "M7 17 17 7" },
    { tag: "path", d: "M7 7h10v10" },
  ],
  eye: [
    { tag: "path", d: "M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" },
    { tag: "circle", cx: 12, cy: 12, r: 3 },
  ],
  code: [
    { tag: "polyline", points: "16 18 22 12 16 6" },
    { tag: "polyline", points: "8 6 2 12 8 18" },
  ],
  boxSelect: [
    { tag: "path", d: "M5 3a2 2 0 0 0-2 2" },
    { tag: "path", d: "M19 3a2 2 0 0 1 2 2" },
    { tag: "path", d: "M21 19a2 2 0 0 1-2 2" },
    { tag: "path", d: "M5 21a2 2 0 0 1-2-2" },
    { tag: "path", d: "M9 3h1" },
    { tag: "path", d: "M9 21h1" },
    { tag: "path", d: "M14 3h1" },
    { tag: "path", d: "M14 21h1" },
    { tag: "path", d: "M3 9v1" },
    { tag: "path", d: "M21 9v1" },
    { tag: "path", d: "M3 14v1" },
    { tag: "path", d: "M21 14v1" },
  ],
  zoomIn: [
    { tag: "circle", cx: 11, cy: 11, r: 8 },
    { tag: "path", d: "m21 21-4.3-4.3" },
    { tag: "path", d: "M11 8v6" },
    { tag: "path", d: "M8 11h6" },
  ],
  zoomOut: [
    { tag: "circle", cx: 11, cy: 11, r: 8 },
    { tag: "path", d: "m21 21-4.3-4.3" },
    { tag: "path", d: "M8 11h6" },
  ],
  maximize: [
    { tag: "path", d: "M8 3H5a2 2 0 0 0-2 2v3" },
    { tag: "path", d: "M21 8V5a2 2 0 0 0-2-2h-3" },
    { tag: "path", d: "M3 16v3a2 2 0 0 0 2 2h3" },
    { tag: "path", d: "M16 21h3a2 2 0 0 0 2-2v-3" },
  ],
  pin: [
    {
      tag: "path",
      d: "M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z",
    },
    { tag: "circle", cx: 12, cy: 10, r: 3 },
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
