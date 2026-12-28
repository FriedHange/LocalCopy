import { ext } from "../shared/browser-api";
import type { PickerState } from "../shared/types";

const HOST_ID = "__localcopy_picker_host__";
const MAX_SELECTOR_DEPTH = 5;
const TOUCH_MOVE_THRESHOLD_PX = 10;

interface RemovedRecord {
  node: Element;
  parent: Node;
  nextSibling: Node | null;
  selector: string;
}

let pickerActive = false;
let hoveredEl: Element | null = null;
let childHistory: Element[] = [];
let lastPointerType = "mouse";
let touchStartX = 0;
let touchStartY = 0;
let touchMoved = false;
const removedStack: RemovedRecord[] = [];

let hostEl: HTMLElement | null = null;
let highlightEl: HTMLDivElement | null = null;
let tooltipEl: HTMLDivElement | null = null;
let countEl: HTMLSpanElement | null = null;
let parentBtnEl: HTMLButtonElement | null = null;
let removeBtnEl: HTMLButtonElement | null = null;
let undoBtnEl: HTMLButtonElement | null = null;
let restoreBtnEl: HTMLButtonElement | null = null;

function cssEscapeIdent(ident: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(ident);
  }
  return ident.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

function isStableClass(cls: string): boolean {
  if (!cls || cls.length > 36) return false;
  if (/^[a-z0-9]{12,}$/i.test(cls)) return false;
  if (/^css-[a-z0-9]+$/i.test(cls)) return false;
  return /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(cls);
}

function isUniqueSelector(selector: string, doc: Document): boolean {
  try {
    return doc.querySelectorAll(selector).length === 1;
  } catch {
    return false;
  }
}

export function buildCleanerSelector(el: Element): string {
  const doc = el.ownerDocument || document;
  if (el.id) {
    const idSel = `#${cssEscapeIdent(el.id)}`;
    if (isUniqueSelector(idSel, doc)) {
      return idSel;
    }
  }

  const parts: string[] = [];
  let current: Element | null = el;
  let depth = 0;

  while (current && current !== doc.documentElement && current !== doc.body && depth < MAX_SELECTOR_DEPTH) {
    if (current.id) {
      const idSel = `#${cssEscapeIdent(current.id)}`;
      if (isUniqueSelector(idSel, doc)) {
        parts.unshift(idSel);
        const combined = parts.join(" > ");
        if (isUniqueSelector(combined, doc)) return combined;
        break;
      }
    }

    const tag = current.tagName.toLowerCase();
    const classes = Array.from(current.classList ?? [])
      .filter(isStableClass)
      .slice(0, 2)
      .map((c) => `.${cssEscapeIdent(c)}`)
      .join("");

    let segment = `${tag}${classes}`;
    const parent = current.parentElement;
    if (parent) {
      const sameTagSiblings = Array.from(parent.children).filter(
        (child) => child.tagName === current!.tagName
      );
      if (sameTagSiblings.length > 1) {
        const idx = sameTagSiblings.indexOf(current) + 1;
        segment = `${segment}:nth-of-type(${idx})`;
      }
    }

    parts.unshift(segment);
    const candidate = parts.join(" > ");
    if (isUniqueSelector(candidate, doc)) {
      return candidate;
    }

    current = current.parentElement;
    depth += 1;
  }

  return parts.join(" > ") || el.tagName.toLowerCase();
}

function getLabelForElement(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const idPart = el.id ? `#${el.id}` : "";
  const classes = Array.from(el.classList ?? []).slice(0, 2);
  const clsPart = classes.length > 0 ? `.${classes.join(".")}` : "";
  let dims = "";
  try {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      dims = ` · ${Math.round(rect.width)}×${Math.round(rect.height)}`;
    }
  } catch {
    // Ignore layout measurement errors in non-visual environments.
  }
  return `${tag}${idPart}${clsPart}${dims}`;
}

function isInternalOrRoot(el: Element | null): boolean {
  if (!el) return true;
  if (el === document.documentElement || el === document.body) return true;
  if (el.id === HOST_ID || el.getAttribute("data-localcopy-internal") === "true") return true;
  if (typeof el.closest === "function" && el.closest(`[data-localcopy-internal="true"]`)) return true;
  return false;
}

function notifyStateChanged(): void {
  const payload = getPickerState();
  updateHudState();
  try {
    const maybePromise = ext?.runtime?.sendMessage?.({
      type: "PICKER_STATE_CHANGED",
      active: payload.active,
      removedCount: payload.removedCount
    });
    if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === "function") {
      (maybePromise as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // Ignore when runtime listener is unavailable (e.g., tests or detached context).
  }
}

function updateHudState(): void {
  if (countEl) {
    countEl.textContent = `${removedStack.length} removed`;
  }
  const hasSelection = Boolean(hoveredEl && !isInternalOrRoot(hoveredEl));
  const hasParent = Boolean(hoveredEl?.parentElement && !isInternalOrRoot(hoveredEl.parentElement));
  if (parentBtnEl) {
    parentBtnEl.disabled = !hasParent;
  }
  if (removeBtnEl) {
    removeBtnEl.disabled = !hasSelection;
  }
  if (undoBtnEl) {
    undoBtnEl.disabled = removedStack.length === 0;
  }
  if (restoreBtnEl) {
    restoreBtnEl.disabled = removedStack.length === 0;
  }
}

function updateHighlight(el: Element | null): void {
  hoveredEl = el;
  if (!highlightEl || !tooltipEl) return;
  if (!el || isInternalOrRoot(el)) {
    highlightEl.style.display = "none";
    tooltipEl.style.display = "none";
    updateHudState();
    return;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) {
    highlightEl.style.display = "none";
    tooltipEl.style.display = "none";
    updateHudState();
    return;
  }
  highlightEl.style.display = "block";
  highlightEl.style.left = `${rect.left}px`;
  highlightEl.style.top = `${rect.top}px`;
  highlightEl.style.width = `${rect.width}px`;
  highlightEl.style.height = `${rect.height}px`;

  tooltipEl.textContent = getLabelForElement(el);
  tooltipEl.style.display = "block";
  const topPos = rect.top > 28 ? rect.top - 26 : Math.min(window.innerHeight - 26, rect.bottom + 4);
  const maxLeft = Math.max(8, window.innerWidth - 220);
  tooltipEl.style.left = `${Math.max(8, Math.min(maxLeft, rect.left))}px`;
  tooltipEl.style.top = `${Math.max(6, topPos)}px`;
  updateHudState();
}

function removeElementNode(el: Element): void {
  if (isInternalOrRoot(el) || !el.parentNode) return;
  const selector = buildCleanerSelector(el);
  removedStack.push({
    node: el,
    parent: el.parentNode,
    nextSibling: el.nextSibling,
    selector
  });
  el.parentNode.removeChild(el);
  childHistory = [];
  updateHighlight(null);
  notifyStateChanged();
}

function makeButton(
  label: string,
  onClick: () => void,
  variant: "default" | "primary" | "danger" = "default"
): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = label;
  btn.className = variant === "default" ? "lc-btn" : `lc-btn lc-btn-${variant}`;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function mountOverlay(): void {
  if (hostEl) return;
  const existing = document.getElementById(HOST_ID);
  if (existing) existing.remove();

  hostEl = document.createElement("div");
  hostEl.id = HOST_ID;
  hostEl.setAttribute("data-localcopy-internal", "true");
  hostEl.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";

  const container: Node =
    typeof hostEl.attachShadow === "function"
      ? hostEl.attachShadow({ mode: "closed" })
      : hostEl;

  const styleEl = document.createElement("style");
  styleEl.textContent = [
    ".lc-hud{position:fixed;top:calc(10px + env(safe-area-inset-top,0px));right:10px;left:10px;width:fit-content;max-width:calc(100vw - 20px);margin-left:auto;z-index:2147483647;pointer-events:auto;display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:6px;padding:8px 10px;border-radius:10px;background:#0f171e;color:#e6eef4;border:1px solid #2c4050;font:500 12px/1 system-ui,-apple-system,sans-serif;box-shadow:0 10px 28px rgba(0,0,0,0.45);}",
    ".lc-btn{appearance:none;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.08);color:#f2f6fa;font:600 12px/1 system-ui,-apple-system,sans-serif;padding:6px 10px;border-radius:6px;cursor:pointer;white-space:nowrap;touch-action:manipulation;user-select:none;-webkit-user-select:none;}",
    ".lc-btn:disabled{opacity:0.45;cursor:not-allowed;}",
    ".lc-btn-primary{border-color:#2bb3ad;background:#0d7a77;}",
    ".lc-btn-danger{border-color:#f07474;background:#d14343;}",
    "@media (pointer:coarse){.lc-btn{min-height:36px;padding:8px 12px;}}"
  ].join("");

  highlightEl = document.createElement("div");
  highlightEl.style.cssText = [
    "position:fixed",
    "pointer-events:none",
    "display:none",
    "z-index:2147483645",
    "border:2px solid #0d7a77",
    "background:rgba(13,122,119,0.16)",
    "border-radius:3px",
    "box-sizing:border-box"
  ].join(";");

  tooltipEl = document.createElement("div");
  tooltipEl.style.cssText = [
    "position:fixed",
    "pointer-events:none",
    "display:none",
    "z-index:2147483646",
    "max-width:calc(100vw - 16px)",
    "overflow:hidden",
    "text-overflow:ellipsis",
    "padding:3px 7px",
    "border-radius:4px",
    "background:#0f171e",
    "color:#e6eef4",
    "border:1px solid #2bb3ad",
    "font:600 11px/1.3 ui-monospace,SFMono-Regular,Consolas,monospace",
    "white-space:nowrap",
    "box-shadow:0 4px 14px rgba(0,0,0,0.35)"
  ].join(";");

  const hud = document.createElement("div");
  hud.className = "lc-hud";

  const iconSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  iconSvg.setAttribute("viewBox", "0 0 24 24");
  iconSvg.setAttribute("width", "16");
  iconSvg.setAttribute("height", "16");
  iconSvg.setAttribute("fill", "none");
  iconSvg.setAttribute("stroke", "#2bb3ad");
  iconSvg.setAttribute("stroke-width", "2");
  iconSvg.setAttribute("stroke-linecap", "round");
  iconSvg.setAttribute("stroke-linejoin", "round");
  iconSvg.setAttribute("aria-hidden", "true");
  const c1 = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  c1.setAttribute("cx", "6");
  c1.setAttribute("cy", "6");
  c1.setAttribute("r", "3");
  const c2 = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  c2.setAttribute("cx", "6");
  c2.setAttribute("cy", "18");
  c2.setAttribute("r", "3");
  const l1 = document.createElementNS("http://www.w3.org/2000/svg", "line");
  l1.setAttribute("x1", "20");
  l1.setAttribute("y1", "4");
  l1.setAttribute("x2", "8.12");
  l1.setAttribute("y2", "15.88");
  const l2 = document.createElementNS("http://www.w3.org/2000/svg", "line");
  l2.setAttribute("x1", "14.47");
  l2.setAttribute("y1", "14.48");
  l2.setAttribute("x2", "20");
  l2.setAttribute("y2", "20");
  const l3 = document.createElementNS("http://www.w3.org/2000/svg", "line");
  l3.setAttribute("x1", "8.12");
  l3.setAttribute("y1", "8.12");
  l3.setAttribute("x2", "12");
  l3.setAttribute("y2", "12");
  iconSvg.append(c1, c2, l1, l2, l3);

  countEl = document.createElement("span");
  countEl.style.cssText = "color:#9ce0dd;font-weight:600;padding-right:4px;white-space:nowrap;";

  parentBtnEl = makeButton("Parent", () => selectParent());
  parentBtnEl.title = "Select parent element (Arrow Up)";
  removeBtnEl = makeButton(
    "Remove",
    () => {
      if (hoveredEl) removeElementNode(hoveredEl);
    },
    "danger"
  );
  removeBtnEl.title = "Remove selected element";
  undoBtnEl = makeButton("Undo", () => {
    undoPickedElement();
  });
  restoreBtnEl = makeButton("Restore All", () => {
    restorePickedElements();
  });
  const doneBtn = makeButton(
    "Done",
    () => {
      toggleElementPicker(false);
    },
    "primary"
  );
  doneBtn.title = "Finish cleaning (Escape)";

  hud.append(iconSvg, countEl, parentBtnEl, removeBtnEl, undoBtnEl, restoreBtnEl, doneBtn);
  container.appendChild(styleEl);
  container.appendChild(highlightEl);
  container.appendChild(tooltipEl);
  container.appendChild(hud);
  document.documentElement.appendChild(hostEl);
  updateHudState();
}

function unmountOverlay(): void {
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  highlightEl = null;
  tooltipEl = null;
  countEl = null;
  parentBtnEl = null;
  removeBtnEl = null;
  undoBtnEl = null;
  restoreBtnEl = null;
  hoveredEl = null;
  childHistory = [];
  lastPointerType = "mouse";
  touchMoved = false;
}

function selectParent(): void {
  if (!hoveredEl) return;
  const parent = hoveredEl.parentElement;
  if (!parent || isInternalOrRoot(parent)) return;
  childHistory.push(hoveredEl);
  updateHighlight(parent);
}

function selectChild(): void {
  const prev = childHistory.pop();
  if (prev && prev.isConnected) {
    updateHighlight(prev);
  }
}

function onPointerDown(e: PointerEvent): void {
  if (!pickerActive) return;
  const eventTarget = e.target as Element | null;
  if (eventTarget && (eventTarget.id === HOST_ID || eventTarget.closest?.(`[data-localcopy-internal="true"]`))) {
    return;
  }
  lastPointerType = typeof e.pointerType === "string" && e.pointerType ? e.pointerType : "mouse";
  if (lastPointerType !== "mouse") {
    touchStartX = e.clientX;
    touchStartY = e.clientY;
    touchMoved = false;
  }
}

function onPointerMove(e: PointerEvent): void {
  if (!pickerActive || lastPointerType === "mouse" || e.pointerType === "mouse") return;
  if (Math.hypot(e.clientX - touchStartX, e.clientY - touchStartY) > TOUCH_MOVE_THRESHOLD_PX) {
    touchMoved = true;
  }
}

function onMouseMove(e: MouseEvent): void {
  if (!pickerActive || lastPointerType !== "mouse") return;
  const target =
    typeof document.elementFromPoint === "function"
      ? document.elementFromPoint(e.clientX, e.clientY)
      : (e.target as Element | null);
  if (!target || isInternalOrRoot(target)) return;
  if (target !== hoveredEl) {
    childHistory = [];
    updateHighlight(target);
  }
}

function onClick(e: MouseEvent): void {
  if (!pickerActive) return;
  const eventTarget = e.target as Element | null;
  if (eventTarget && (eventTarget.id === HOST_ID || eventTarget.closest?.(`[data-localcopy-internal="true"]`))) {
    return;
  }
  if (lastPointerType !== "mouse") {
    if (touchMoved) {
      touchMoved = false;
      return;
    }
    const tapped =
      (typeof document.elementFromPoint === "function"
        ? document.elementFromPoint(e.clientX, e.clientY)
        : null) ?? eventTarget;
    if (!tapped || isInternalOrRoot(tapped)) return;
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === "function") {
      e.stopImmediatePropagation();
    }
    if (!hoveredEl || (hoveredEl !== tapped && !hoveredEl.contains(tapped))) {
      childHistory = [];
      updateHighlight(tapped);
      return;
    }
    removeElementNode(hoveredEl);
    return;
  }
  const target =
    hoveredEl && !isInternalOrRoot(hoveredEl)
      ? hoveredEl
      : eventTarget;
  if (!target || isInternalOrRoot(target)) return;
  e.preventDefault();
  e.stopPropagation();
  if (typeof e.stopImmediatePropagation === "function") {
    e.stopImmediatePropagation();
  }
  removeElementNode(target);
}

function onKeyDown(e: KeyboardEvent): void {
  if (!pickerActive) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    toggleElementPicker(false);
    return;
  }
  if (e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    selectParent();
    return;
  }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    e.stopPropagation();
    selectChild();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    e.stopPropagation();
    undoPickedElement();
  }
}

function onScrollOrResize(): void {
  if (pickerActive && hoveredEl) {
    updateHighlight(hoveredEl);
  }
}

export function toggleElementPicker(active?: boolean): PickerState {
  const next = typeof active === "boolean" ? active : !pickerActive;
  if (next === pickerActive) {
    return getPickerState();
  }
  pickerActive = next;
  if (pickerActive) {
    mountOverlay();
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("mousemove", onMouseMove, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize, true);
  } else {
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("mousemove", onMouseMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("scroll", onScrollOrResize, true);
    window.removeEventListener("resize", onScrollOrResize, true);
    unmountOverlay();
  }
  notifyStateChanged();
  return getPickerState();
}

export function undoPickedElement(): PickerState {
  const last = removedStack.pop();
  if (last) {
    try {
      if (last.nextSibling && last.nextSibling.parentNode === last.parent) {
        last.parent.insertBefore(last.node, last.nextSibling);
      } else {
        last.parent.appendChild(last.node);
      }
    } catch {
      // Parent may have been detached by the page app.
    }
    notifyStateChanged();
  }
  return getPickerState();
}

export function restorePickedElements(): PickerState {
  let restored = false;
  while (removedStack.length > 0) {
    const last = removedStack.pop()!;
    restored = true;
    try {
      if (last.nextSibling && last.nextSibling.parentNode === last.parent) {
        last.parent.insertBefore(last.node, last.nextSibling);
      } else {
        last.parent.appendChild(last.node);
      }
    } catch {
      // Parent may have been detached by the page app.
    }
  }
  if (restored) {
    notifyStateChanged();
  }
  return getPickerState();
}

export function getPickerState(): PickerState {
  return {
    active: pickerActive,
    removedCount: removedStack.length
  };
}

export function getRemovedSelectors(): string[] {
  return removedStack.map((item) => item.selector);
}
