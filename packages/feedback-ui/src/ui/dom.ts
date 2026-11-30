export type ChildNode = Node | string | number | false | null | undefined;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Record<string, unknown>,
  ...children: ChildNode[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null) continue;
      if (key === "className" || key === "class") {
        element.className = String(val);
      } else if (key === "style" && typeof val === "object") {
        Object.assign(element.style, val);
      } else if (key === "dataset" && typeof val === "object") {
        Object.assign(element.dataset, val);
      } else if (key.startsWith("on") && typeof val === "function") {
        element.addEventListener(key.slice(2).toLowerCase(), val as EventListener);
      } else if (typeof val === "boolean") {
        if (key in element) {
          (element as unknown as Record<string, unknown>)[key] = val;
        }
        if (val) {
          element.setAttribute(key, "");
        }
      } else if (key === "value" && "value" in element) {
        (element as unknown as HTMLInputElement).value = String(val);
      } else {
        element.setAttribute(key, String(val));
      }
    }
  }
  appendChildren(element, children);
  return element;
}

export function appendChildren(parent: Node, children: ChildNode[]): void {
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    parent.appendChild(
      typeof child === "string" || typeof child === "number"
        ? document.createTextNode(String(child))
        : child
    );
  }
}

export function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  props?: Record<string, unknown>,
  ...children: (Node | string)[]
): SVGElementTagNameMap[K] {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null) continue;
      if (key === "className" || key === "class") {
        element.setAttribute("class", String(val));
      } else if (key.startsWith("on") && typeof val === "function") {
        element.addEventListener(key.slice(2).toLowerCase(), val as EventListener);
      } else {
        element.setAttribute(key, String(val));
      }
    }
  }
  for (const child of children) {
    if (child !== undefined && child !== null) {
      element.appendChild(
        typeof child === "string" ? document.createTextNode(child) : child
      );
    }
  }
  return element;
}

export function clearChildren(parent: Node): void {
  while (parent.firstChild) {
    parent.removeChild(parent.firstChild);
  }
}

/**
 * Focuses an element without scrolling any scrollable ancestor or viewport.
 */
export function focusNoScroll(target: HTMLElement | null | undefined): void {
  if (!target || typeof target.focus !== "function") return;
  try {
    target.focus({ preventScroll: true });
  } catch {
    target.focus();
  }
}
