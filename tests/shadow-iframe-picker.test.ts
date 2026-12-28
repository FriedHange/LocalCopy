import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureDom, discoverAssetUrls } from "../src/content/dom-capturer";
import {
  buildCleanerSelector,
  getPickerState,
  getRemovedSelectors,
  restorePickedElements,
  toggleElementPicker,
  undoPickedElement
} from "../src/content/element-picker";

describe("Shadow DOM, same-origin iframe traversal, and element picker", () => {
  beforeEach(() => {
    window.location.href = "https://example.com/app";
    document.head.innerHTML = "";
    document.body.innerHTML = "";
    restorePickedElements();
    toggleElementPicker(false);
  });

  afterEach(() => {
    toggleElementPicker(false);
    restorePickedElements();
  });

  it("discovers assets inside open shadow roots and serializes Declarative Shadow DOM", () => {
    const host = document.createElement("my-card");
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>.card { background-image: url("/shadow-bg.png"); }</style>
      <img src="/shadow-icon.svg" data-src="/shadow-lazy.webp">
      <p>Inside shadow</p>
    `;
    document.body.appendChild(host);

    const discovered = discoverAssetUrls("https://example.com/app");
    expect(discovered).toContain("https://example.com/shadow-bg.png");
    expect(discovered).toContain("https://example.com/shadow-icon.svg");
    expect(discovered).toContain("https://example.com/shadow-lazy.webp");

    const snap = captureDom();
    expect(snap.renderedHtml).toContain('shadowrootmode="open"');
    expect(snap.renderedHtml).toContain("Inside shadow");
    expect(snap.renderedHtml).toContain("/shadow-icon.svg");
  });

  it("discovers assets inside same-origin iframes and serializes blank/srcdoc iframe content", () => {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("srcdoc", "");
    const frameDoc = document.implementation.createHTMLDocument("Frame");
    frameDoc.body.innerHTML = '<img src="/inside-frame.png"><p>Frame Text</p>';
    Object.defineProperty(iframe, "contentDocument", { value: frameDoc, configurable: true });
    document.body.appendChild(iframe);

    const discovered = discoverAssetUrls("https://example.com/app");
    expect(discovered).toContain("https://example.com/inside-frame.png");

    const snap = captureDom();
    expect(snap.renderedHtml).toContain("srcdoc=");
    expect(snap.renderedHtml).toContain("Frame Text");
  });

  it("builds unique selectors, removes elements on click, supports undo/restore, and excludes picker HUD from captureDom", () => {
    document.body.innerHTML = `
      <main id="content"><p>Keep me</p></main>
      <div id="cookie-banner" class="banner"><button>Accept</button></div>
    `;

    const banner = document.getElementById("cookie-banner")!;
    expect(buildCleanerSelector(banner)).toBe("#cookie-banner");

    const activeState = toggleElementPicker(true);
    expect(activeState.active).toBe(true);
    expect(document.getElementById("__localcopy_picker_host__")).not.toBeNull();

    // Picker HUD must never appear in exported renderedHtml.
    const snapWhileActive = captureDom();
    expect(snapWhileActive.renderedHtml).not.toContain("__localcopy_picker_host__");

    // Simulate clicking the cookie banner.
    banner.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(document.getElementById("cookie-banner")).toBeNull();
    expect(getPickerState().removedCount).toBe(1);
    expect(getRemovedSelectors()).toEqual(["#cookie-banner"]);

    // Undo brings it back.
    const afterUndo = undoPickedElement();
    expect(afterUndo.removedCount).toBe(0);
    expect(document.getElementById("cookie-banner")).not.toBeNull();

    // Remove again, then close picker & verify Restore All works.
    document.getElementById("cookie-banner")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(document.getElementById("cookie-banner")).toBeNull();
    const closed = toggleElementPicker(false);
    expect(closed.active).toBe(false);
    expect(closed.removedCount).toBe(1);
    expect(document.getElementById("__localcopy_picker_host__")).toBeNull();

    const restored = restorePickedElements();
    expect(restored.removedCount).toBe(0);
    expect(document.getElementById("cookie-banner")).not.toBeNull();
  });

  it("supports touch two-tap selection, scroll swipe ignore, and second-tap removal", () => {
    document.body.innerHTML = `
      <section id="wrapper">
        <div id="ad-card"><button id="ad-btn">Dismiss</button></div>
      </section>
    `;
    const adCard = document.getElementById("ad-card")!;
    const adBtn = document.getElementById("ad-btn")!;
    const origElementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, "elementFromPoint", {
      value: () => adBtn,
      configurable: true
    });

    const makePointerEvent = (type: string, x: number, y: number): Event => {
      if (typeof PointerEvent === "function") {
        return new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerType: "touch",
          clientX: x,
          clientY: y
        });
      }
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y
      });
      Object.defineProperty(ev, "pointerType", { value: "touch" });
      return ev;
    };

    try {
      toggleElementPicker(true);

      // Scroll swipe (>10px) must not select or delete.
      adBtn.dispatchEvent(makePointerEvent("pointerdown", 10, 10));
      adBtn.dispatchEvent(makePointerEvent("pointermove", 10, 40));
      adBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 10, clientY: 40 }));
      expect(getPickerState().removedCount).toBe(0);
      expect(document.getElementById("ad-btn")).not.toBeNull();

      // First tap selects & highlights without removing.
      adBtn.dispatchEvent(makePointerEvent("pointerdown", 20, 20));
      adBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
      expect(getPickerState().removedCount).toBe(0);
      expect(document.getElementById("ad-btn")).not.toBeNull();

      // Expand to parent with ArrowUp, then second tap inside removes the parent container.
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
      adCard.dispatchEvent(makePointerEvent("pointerdown", 20, 20));
      adBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
      expect(getPickerState().removedCount).toBe(1);
      expect(document.getElementById("ad-card")).toBeNull();
    } finally {
      Object.defineProperty(document, "elementFromPoint", {
        value: origElementFromPoint,
        configurable: true
      });
    }
  });
});
