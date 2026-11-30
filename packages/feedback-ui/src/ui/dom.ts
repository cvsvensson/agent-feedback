export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Record<string, any>,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (key === 'className' || key === 'class') {
        element.className = val;
      } else if (key.startsWith('on') && typeof val === 'function') {
        element.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key === 'style' && typeof val === 'object' && val !== null) {
        Object.assign(element.style, val);
      } else if (val !== undefined && val !== null) {
        element.setAttribute(key, String(val));
      }
    }
  }
  for (const child of children) {
    if (child !== undefined && child !== null) {
      element.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
  }
  return element;
}

export function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  props?: Record<string, any>,
  ...children: (Node | string)[]
): SVGElementTagNameMap[K] {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (key === 'className' || key === 'class') {
        element.setAttribute('class', val);
      } else if (key.startsWith('on') && typeof val === 'function') {
        element.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (val !== undefined && val !== null) {
        element.setAttribute(key, String(val));
      }
    }
  }
  for (const child of children) {
    if (child !== undefined && child !== null) {
      element.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
  }
  return element;
}

export function clearChildren(parent: Node): void {
  while (parent.firstChild) {
    parent.removeChild(parent.firstChild);
  }
}
