import { svgEl } from "./ui/dom.js";

export type IconName =
  | "fileCode"
  | "fileText"
  | "folder"
  | "folderOpen"
  | "messageSquare"
  | "plus"
  | "check"
  | "checkDouble"
  | "rotateCcw"
  | "trash"
  | "sun"
  | "moon"
  | "monitor"
  | "search"
  | "chevronRight"
  | "chevronDown"
  | "alertCircle"
  | "helpCircle"
  | "x"
  | "user"
  | "bot"
  | "arrowRight"
  | "gitCommit"
  | "eye"
  | "code";

type SvgShape =
  | { tag: "path"; d: string }
  | { tag: "circle"; cx: number; cy: number; r: number }
  | { tag: "rect"; x: number; y: number; width: number; height: number; rx?: number }
  | { tag: "polyline"; points: string };

const ICON_SHAPES: Record<IconName, SvgShape[]> = {
  fileCode: [
    { tag: "path", d: "M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" },
    { tag: "polyline", points: "14 2 14 8 20 8" },
    { tag: "path", d: "m10 13-2 2 2 2" },
    { tag: "path", d: "m14 17 2-2-2-2" },
  ],
  fileText: [
    { tag: "path", d: "M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" },
    { tag: "polyline", points: "14 2 14 8 20 8" },
    { tag: "path", d: "M16 13H8" },
    { tag: "path", d: "M16 17H8" },
    { tag: "path", d: "M10 9H8" },
  ],
  folder: [
    { tag: "path", d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" },
  ],
  folderOpen: [
    { tag: "path", d: "m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" },
  ],
  messageSquare: [
    { tag: "path", d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" },
  ],
  plus: [
    { tag: "path", d: "M12 5v14" },
    { tag: "path", d: "M5 12h14" },
  ],
  check: [
    { tag: "polyline", points: "20 6 9 17 4 12" },
  ],
  checkDouble: [
    { tag: "path", d: "M18 6 7 17l-5-5" },
    { tag: "path", d: "m22 10-7.5 7.5L13 16" },
  ],
  rotateCcw: [
    { tag: "path", d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" },
    { tag: "path", d: "M3 3v5h5" },
  ],
  trash: [
    { tag: "path", d: "M3 6h18" },
    { tag: "path", d: "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" },
    { tag: "path", d: "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" },
  ],
  sun: [
    { tag: "circle", cx: 12, cy: 12, r: 4 },
    { tag: "path", d: "M12 2v2" },
    { tag: "path", d: "M12 20v2" },
    { tag: "path", d: "m4.93 4.93 1.41 1.41" },
    { tag: "path", d: "m17.66 17.66 1.41 1.41" },
    { tag: "path", d: "M2 12h2" },
    { tag: "path", d: "M20 12h2" },
    { tag: "path", d: "m6.34 17.66-1.41 1.41" },
    { tag: "path", d: "m19.07 4.93-1.41 1.41" },
  ],
  moon: [
    { tag: "path", d: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" },
  ],
  monitor: [
    { tag: "rect", x: 2, y: 3, width: 20, height: 14, rx: 2 },
    { tag: "path", d: "M8 21h8" },
    { tag: "path", d: "M12 17v4" },
  ],
  search: [
    { tag: "circle", cx: 11, cy: 11, r: 8 },
    { tag: "path", d: "m21 21-4.3-4.3" },
  ],
  chevronRight: [
    { tag: "polyline", points: "9 18 15 12 9 6" },
  ],
  chevronDown: [
    { tag: "polyline", points: "6 9 12 15 18 9" },
  ],
  alertCircle: [
    { tag: "circle", cx: 12, cy: 12, r: 10 },
    { tag: "path", d: "M12 8v4" },
    { tag: "path", d: "M12 16h.01" },
  ],
  helpCircle: [
    { tag: "circle", cx: 12, cy: 12, r: 10 },
    { tag: "path", d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" },
    { tag: "path", d: "M12 17h.01" },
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
  arrowRight: [
    { tag: "path", d: "M5 12h14" },
    { tag: "path", d: "m12 5 7 7-7 7" },
  ],
  gitCommit: [
    { tag: "circle", cx: 12, cy: 12, r: 3 },
    { tag: "path", d: "M3 12h6" },
    { tag: "path", d: "M15 12h6" },
  ],
  eye: [
    { tag: "path", d: "M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" },
    { tag: "circle", cx: 12, cy: 12, r: 3 },
  ],
  code: [
    { tag: "polyline", points: "16 18 22 12 16 6" },
    { tag: "polyline", points: "8 6 2 12 8 18" },
  ],
};

export function createIcon(
  name: IconName,
  size = 16,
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
