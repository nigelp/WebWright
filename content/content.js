/**
 * Content Script — WebWright Extension v2
 * Runs in the context of every web page.
 *
 * CAPTURE STRATEGY (aggressive):
 *   - ALL anchor, button, input, textarea, select elements
 *   - ANY element with cursor:pointer (regardless of tag name)
 *   - ANY element with role= interactive ARIA roles
 *   - ANY element with tabindex >= 0
 *   - ANY element with onclick attribute
 *   - ANY element with href attribute (custom components)
 *   - ANY contenteditable element
 *   - Custom web components with clickable behavior (YouTube's ytd-*, etc.)
 *   - Elements inside shadow DOMs (flattened)
 *   - Deduplication: skip child if ancestor is already captured AND child has no unique action
 *   - Smart cap: prioritize viewport elements, then off-screen, up to configurable limit
 *
 * v2 Changes:
 *   - Fixed type action to use nativeInputValueSetter for React-controlled inputs
 *   - Added CAPTURE_SUMMARY for chat mode (full page text extraction)
 */

(() => {
  "use strict";

  const AGENT_ATTR = "data-agent-id";
  let nextAgentId = 0;

  /* ───────────────────────────────────────────
   * Element classification
   * ─────────────────────────────────────────── */

  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "META", "HEAD", "LINK",
    "BR", "HR", "TEMPLATE", "IFRAME"
  ]);

  const ALWAYS_INTERACTIVE = new Set([
    "A", "BUTTON", "INPUT", "TEXTAREA", "SELECT", "OPTION",
    "DETAILS", "SUMMARY", "VIDEO", "AUDIO"
  ]);

  const INTERACTIVE_ROLES = new Set([
    "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio",
    "tab", "checkbox", "radio", "textbox", "combobox", "searchbox",
    "option", "switch", "slider", "spinbutton", "listbox", "treeitem",
    "gridcell", "row", "columnheader", "rowheader", "tooltip",
    "progressbar", "scrollbar", "separator", "dialog", "alertdialog",
    "navigation", "tabpanel", "menu", "toolbar"
  ]);

  const MAX_ELEMENTS = 300;

  /* ───────────────────────────────────────────
   * Visibility checks
   * ─────────────────────────────────────────── */

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === "none") return false;
      if (style.visibility === "hidden") return false;
      // opacity:0 elements are allowed through — tagged as hidden separately
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 && rect.height <= 1) return false;
      return true;
    } catch {
      return false;
    }
  }

  function isHiddenByOpacity(el) {
    try {
      return parseFloat(window.getComputedStyle(el).opacity) === 0;
    } catch {
      return false;
    }
  }

  function isInViewport(el) {
    try {
      const rect = el.getBoundingClientRect();
      return (
        rect.top < window.innerHeight + 100 &&
        rect.bottom > -100 &&
        rect.left < window.innerWidth + 100 &&
        rect.right > -100
      );
    } catch {
      return false;
    }
  }

  /* ───────────────────────────────────────────
   * Interactivity detection (aggressive)
   * ─────────────────────────────────────────── */

  function isInteractive(el) {
    const tag = el.tagName;
    if (ALWAYS_INTERACTIVE.has(tag)) return true;
    const role = el.getAttribute("role");
    if (role && INTERACTIVE_ROLES.has(role.toLowerCase())) return true;
    if (el.isContentEditable) return true;
    if (el.hasAttribute("tabindex") && el.tabIndex >= 0) return true;
    if (el.hasAttribute("onclick") || el.hasAttribute("onmousedown") ||
        el.hasAttribute("onmouseup") || el.hasAttribute("ontouchstart") ||
        el.hasAttribute("onkeydown") || el.hasAttribute("onkeyup")) {
      return true;
    }
    if (el.hasAttribute("href")) return true;
    if (el.hasAttribute("data-url") || el.hasAttribute("data-href") ||
        el.hasAttribute("data-action") || el.hasAttribute("data-click") ||
        el.hasAttribute("data-target") || el.hasAttribute("data-toggle") ||
        el.hasAttribute("data-link")) {
      return true;
    }
    try {
      const style = window.getComputedStyle(el);
      if (style.cursor === "pointer") return true;
    } catch {}
    if (tag.includes("-")) {
      if (el.hasAttribute("aria-label") || el.hasAttribute("aria-haspopup") ||
          el.hasAttribute("aria-expanded") || el.hasAttribute("aria-pressed") ||
          el.hasAttribute("aria-selected") || el.hasAttribute("aria-checked")) {
        return true;
      }
    }
    return false;
  }

  /* ───────────────────────────────────────────
   * Text extraction
   * ─────────────────────────────────────────── */

  function getVisibleText(el) {
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel) return ariaLabel.trim().slice(0, 150);
    let text = "";
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") {
      text = el.value || el.placeholder || "";
    } else if (tag === "SELECT") {
      const selected = el.options[el.selectedIndex];
      text = selected ? selected.text : "";
    } else if (tag === "IMG") {
      text = el.alt || el.title || "";
    } else {
      text = (el.innerText || el.textContent || "").trim();
    }
    text = text.replace(/\s+/g, " ").trim().slice(0, 150);
    if (!text) {
      text = (
        el.getAttribute("placeholder") ||
        el.getAttribute("title") ||
        el.getAttribute("alt") ||
        el.getAttribute("value") ||
        el.getAttribute("data-tooltip") ||
        ""
      ).trim().slice(0, 150);
    }
    return text;
  }

  /* ───────────────────────────────────────────
   * Agent ID management
   * ─────────────────────────────────────────── */

  function assignAgentId(el) {
    if (!el.getAttribute(AGENT_ATTR)) {
      el.setAttribute(AGENT_ATTR, String(nextAgentId++));
    }
    return el.getAttribute(AGENT_ATTR);
  }

  function selectorFor(el) {
    return `[${AGENT_ATTR}="${el.getAttribute(AGENT_ATTR)}"]`;
  }

  /* ───────────────────────────────────────────
   * Deduplication
   * ─────────────────────────────────────────── */

  function hasInteractiveAncestor(el, capturedSet) {
    let parent = el.parentElement;
    let depth = 0;
    while (parent && depth < 5) {
      if (capturedSet.has(parent)) {
        const pTag = parent.tagName;
        if (pTag === "A" || pTag === "BUTTON" ||
            parent.getAttribute("role") === "button" ||
            parent.getAttribute("role") === "link") {
          return true;
        }
      }
      parent = parent.parentElement;
      depth++;
    }
    return false;
  }

  /* ───────────────────────────────────────────
   * Shadow DOM traversal
   * ─────────────────────────────────────────── */

  function walkElement(root, callback) {
    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT,
      {
        acceptNode(node) {
          if (SKIP_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      }
    );
    let node = walker.nextNode();
    while (node) {
      callback(node);
      if (node.shadowRoot) {
        walkElement(node.shadowRoot, callback);
      }
      node = walker.nextNode();
    }
  }

  /* ───────────────────────────────────────────
   * Element info extraction
   * ─────────────────────────────────────────── */

  // Resolve the human-visible label of a form control: <label for>, wrapping
  // <label>, aria-labelledby, or the nearest preceding sibling text. Without
  // this, inputs show up as bare "input type=text" and the model guesses
  // which field is which.
  function nearestLabelText(el) {
    try {
      if (el.id) {
        var labFor = document.querySelector('label[for="' + (window.CSS && CSS.escape ? CSS.escape(el.id) : el.id.replace(/"/g, '\\"')) + '"]');
        if (labFor) { var t0 = (labFor.textContent || "").trim(); if (t0) return t0.slice(0, 60); }
      }
      var wrap = el.closest && el.closest("label");
      if (wrap) { var t1 = (wrap.textContent || "").trim(); if (t1) return t1.slice(0, 60); }
      var lby = el.getAttribute && el.getAttribute("aria-labelledby");
      if (lby) {
        var parts = lby.split(/\s+/).map(function (id) {
          var n = document.getElementById(id);
          return n ? (n.textContent || "").trim() : "";
        }).filter(Boolean);
        if (parts.length) return parts.join(" ").slice(0, 60);
      }
      // Nearest preceding sibling text (common label-less form layout)
      var prev = el.previousElementSibling;
      for (var hop = 0; prev && hop < 2; hop++) {
        var pt = (prev.textContent || "").trim();
        if (pt && pt.length <= 80) return pt.slice(0, 60);
        prev = prev.previousElementSibling;
      }
    } catch (e) { /* labels are best-effort */ }
    return "";
  }

  function extractElementInfo(el) {
    const text = getVisibleText(el);
    const tag = el.tagName.toLowerCase();
    const agentId = assignAgentId(el);
    const selector = selectorFor(el);
    const rect = el.getBoundingClientRect();

    const info = {
      id: parseInt(agentId, 10),
      tag,
      selector,
      text: text || "",
      inViewport: isInViewport(el)
    };

    if (el.type) info.type = el.type;
    if (el.href) info.href = el.href;
    if (el.name) info.name = el.name;
    if (el.getAttribute("aria-label")) info.ariaLabel = el.getAttribute("aria-label");
    if (el.placeholder) info.placeholder = el.placeholder;
    if (el.getAttribute("role")) info.role = el.getAttribute("role");
    if (el.getAttribute("data-url")) info.dataUrl = el.getAttribute("data-url");
    if (el.getAttribute("data-href")) info.dataHref = el.getAttribute("data-href");
    if (el.disabled) info.disabled = true;
    if (el.readOnly) info.readOnly = true;
    if (el._agentHidden) info.hidden = true;
    if (el.id) info.htmlId = el.id;

    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      info.value = el.value || "";
    }
    // Form controls with no visible identity: find their label so the model
    // knows WHICH field this is ("Email address" vs a bare input).
    if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" ||
         (el.getAttribute("role") === "combobox" || el.getAttribute("role") === "textbox")) &&
        !info.text && !info.ariaLabel && !info.placeholder) {
      const lbl = nearestLabelText(el);
      if (lbl) info.label = lbl;
    }
    if (el.tagName === "SELECT") {
      const allOpts = Array.from(el.options);
      info.options = allOpts.slice(0, 50).map(o => ({
        value: o.value,
        text: o.text,
        selected: o.selected
      }));
      if (allOpts.length > 50) info.optionsTruncated = allOpts.length;
    }

    info.bounds = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.width),
      h: Math.round(rect.height)
    };

    return info;
  }

  /* ───────────────────────────────────────────
   * Main Capture — Page State
   * ─────────────────────────────────────────── */

  function capturePageState(capOverride) {
    const cap = capOverride || MAX_ELEMENTS;
    nextAgentId = 0;
    document.querySelectorAll(`[${AGENT_ATTR}]`).forEach(el => el.removeAttribute(AGENT_ATTR));

    const viewportElements = [];
    const offscreenElements = [];
    const capturedSet = new WeakSet();

    walkElement(document.body, (node) => {
      if (viewportElements.length + offscreenElements.length >= cap * 2) return;
      if (!isInteractive(node)) return;
      if (!isVisible(node)) return;

      // Flag hover-hidden elements (opacity: 0) for tagging
      node._agentHidden = isHiddenByOpacity(node);

      const text = getVisibleText(node);
      if (!text && node.tagName !== "INPUT" && node.tagName !== "TEXTAREA" &&
          node.tagName !== "SELECT" && node.tagName !== "VIDEO" && node.tagName !== "AUDIO") {
        const rect = node.getBoundingClientRect();
        if (rect.width < 20 && rect.height < 20) return;
      }

      if (hasInteractiveAncestor(node, capturedSet)) return;
      capturedSet.add(node);

      if (isInViewport(node)) {
        viewportElements.push(node);
      } else {
        offscreenElements.push(node);
      }
    });

    const selected = [];
    const budget = cap;

    for (const el of viewportElements) {
      if (selected.length >= budget) break;
      selected.push(extractElementInfo(el));
    }
    const remaining = budget - selected.length;
    for (let i = 0; i < Math.min(remaining, offscreenElements.length); i++) {
      selected.push(extractElementInfo(offscreenElements[i]));
    }

    return {
      url: window.location.href,
      title: document.title,
      readyState: document.readyState,
      scrollY: Math.round(window.scrollY),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      documentHeight: document.documentElement.scrollHeight,
      totalCaptured: viewportElements.length + offscreenElements.length,
      inViewport: viewportElements.length,
      elements: selected
    };
  }

  /* ───────────────────────────────────────────
   * Page Summary Capture (for Chat mode)
   * Extracts readable text content from the page
   * ─────────────────────────────────────────── */

  function capturePageSummary() {
    const SKIP_SUMMARY = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "META", "HEAD", "LINK", "SVG", "IFRAME", "TEMPLATE"]);

    function extractText(node, depth) {
      if (depth > 20) return "";
      if (node.nodeType === Node.TEXT_NODE) {
        const t = node.textContent.trim();
        return t.length > 0 ? t : "";
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      if (SKIP_SUMMARY.has(node.tagName)) return "";
      try {
        const style = window.getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden") return "";
        // Skip cookie/consent/GDPR overlays (fixed/sticky positioned with high z-index)
        const nid = (node.id || "").toLowerCase();
        const ncls = (typeof node.className === "string" ? node.className : "").toLowerCase();
        const nrole = (node.getAttribute("role") || "").toLowerCase();
        if (nid.includes("cookie") || nid.includes("consent") || nid.includes("gdpr") ||
            ncls.includes("cookie") || ncls.includes("consent") || ncls.includes("gdpr") ||
            nrole === "dialog" || nrole === "alertdialog") {
          if (style.position === "fixed" || style.position === "sticky" || parseInt(style.zIndex) > 999) {
            return "";
          }
        }
      } catch {}

      const parts = [];
      const tag = node.tagName;

      // Add structural markers
      if (tag === "H1" || tag === "H2" || tag === "H3" || tag === "H4" || tag === "H5" || tag === "H6") {
        const inner = node.innerText || "";
        if (inner.trim()) parts.push("\n## " + inner.trim() + "\n");
        return parts.join("");
      }
      if (tag === "LI") {
        const inner = node.innerText || "";
        if (inner.trim()) parts.push("• " + inner.trim().slice(0, 300));
        return parts.join("");
      }
      if (tag === "P" || tag === "BLOCKQUOTE" || tag === "ARTICLE" || tag === "SECTION") {
        const inner = node.innerText || "";
        if (inner.trim()) parts.push(inner.trim().slice(0, 1000) + "\n");
        return parts.join("");
      }

      for (const child of node.childNodes) {
        const t = extractText(child, depth + 1);
        if (t) parts.push(t);
      }
      return parts.join(" ");
    }

    let text = extractText(document.body, 0);
    // Collapse whitespace
    text = text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    // Cap at ~8000 chars for LLM context
    if (text.length > 8000) text = text.slice(0, 8000) + "\n\n[…content truncated]";

    // Detect if content is dominated by overlay/cookie language
    const overlayPatterns = [
      "accept all cookies", "cookie preferences", "cookie consent",
      "we use cookies", "manage cookies", "reject all",
      "accept and continue", "cookie policy", "privacy preferences",
      "by continuing", "this website uses cookies"
    ];
    const first500 = text.toLowerCase().slice(0, 500);
    const overlayDetected = overlayPatterns.filter(p => first500.includes(p)).length >= 2;

    return {
      url: window.location.href,
      title: document.title,
      text: text,
      readyState: document.readyState,
      scrollY: Math.round(window.scrollY),
      documentHeight: document.documentElement.scrollHeight,
      overlayDetected: overlayDetected
    };
  }

  /* ───────────────────────────────────────────
   * Native Input Value Setter (React-compatible)
   * ─────────────────────────────────────────── */

  function setNativeValue(el, value) {
    const tag = el.tagName;
    let setter = null;
    if (tag === "INPUT") {
      setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    } else if (tag === "TEXTAREA") {
      setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    }
    if (setter) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
    // Dispatch React-compatible events
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  /* ───────────────────────────────────────────
   * Action Executor (v2 — uses nativeInputValueSetter)
   * ─────────────────────────────────────────── */

  // Snapshot an element's visible state (text, attributes) for before/after comparison.
  function snapshotElement(el) {
    if (!el) return null;
    const text = (el.innerText || el.textContent || "").trim().slice(0, 120);
    const ariaLabel = el.getAttribute("aria-label") || "";
    const disabled = el.disabled || false;
    const ariaPressed = el.getAttribute("aria-pressed") || "";
    const ariaExpanded = el.getAttribute("aria-expanded") || "";
    const className = (el.className && typeof el.className === "string") ? el.className.slice(0, 80) : "";
    const snap = {};
    if (text) snap.text = text;
    if (ariaLabel) snap.ariaLabel = ariaLabel;
    if (disabled) snap.disabled = true;
    if (ariaPressed) snap.ariaPressed = ariaPressed;
    if (ariaExpanded) snap.ariaExpanded = ariaExpanded;
    if (className) snap.class = className;
    if (el.value != null && el.value !== "") snap.value = String(el.value).slice(0, 120);
    return snap;
  }

  // Build a concise stateAfter diff: only include fields that changed.
  function diffSnapshots(before, after) {
    if (!before || !after) return after || null;
    const diff = {};
    let changed = false;
    for (const key of Object.keys(after)) {
      if (after[key] !== before[key]) { diff[key] = after[key]; changed = true; }
    }
    for (const key of Object.keys(before)) {
      if (!(key in after)) { diff[key] = null; changed = true; }
    }
    return changed ? diff : null;
  }

  function isElementInViewport(el) {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth;
  }

  // Resolve an element by selector, falling back to attribute-based matching
  // when the data-agent-id attribute is stale (DOM re-rendered by React/SPA).
  function resolveElement(selector, hints) {
    // 1. Try the original selector
    const el = document.querySelector(selector);
    if (el) return el;
    if (!hints) return null;

    const tag = (hints.tag || "").toUpperCase();
    const candidates = tag
      ? Array.from(document.querySelectorAll(tag))
      : Array.from(document.querySelectorAll("a,button,input,textarea,select,[role],[tabindex],[onclick]"));

    let bestEl = null;
    let bestScore = 0;

    for (const c of candidates) {
      let score = 0;

      // HTML id match
      if (hints.htmlId && c.id === hints.htmlId) return c; // exact, instant

      // Name attribute
      if (hints.name && c.name === hints.name) score += 30;

      // Exact text match
      const cText = getVisibleText(c);
      if (hints.text && cText) {
        if (cText === hints.text) score += 40;
        else if (cText.toLowerCase() === hints.text.toLowerCase()) score += 35;
        else if (cText.includes(hints.text) || hints.text.includes(cText)) score += 15;
      }

      // AriaLabel
      const cAria = c.getAttribute("aria-label") || "";
      if (hints.ariaLabel && cAria) {
        if (cAria === hints.ariaLabel) score += 35;
        else if (cAria.toLowerCase() === hints.ariaLabel.toLowerCase()) score += 30;
      }

      // Placeholder
      if (hints.placeholder && c.placeholder === hints.placeholder) score += 30;

      // Role
      if (hints.role && c.getAttribute("role") === hints.role) score += 8;

      // Type
      if (hints.type && c.type === hints.type) score += 8;

      // Href
      if (hints.href && c.href === hints.href) score += 25;

      if (score > bestScore) {
        bestScore = score;
        bestEl = c;
      }
    }

    // Require minimum confidence to avoid clicking wrong element
    return bestScore >= 25 ? bestEl : null;
  }

  async function executeAction(action) {
    try {
      switch (action.action) {

        case "navigate": {
          window.location.href = action.url;
          return { success: true, action: "navigate", url: action.url };
        }

        case "click": {
          const el = resolveElement(action.selector, action._hints);
          if (!el) {
            return { success: false, action: "click", error: `Element not found: ${action.selector}` };
          }
          // Video/Audio special handling — toggle play/pause directly
          const mediaEl = el.tagName === "VIDEO" ? el
                        : el.tagName === "AUDIO" ? el
                        : el.querySelector("video") || el.querySelector("audio");
          if (mediaEl && (mediaEl.tagName === "VIDEO" || mediaEl.tagName === "AUDIO")) {
            try {
              if (mediaEl.paused) mediaEl.play();
              else mediaEl.pause();
            } catch {}
            return {
              success: true, action: "click", selector: action.selector,
              clickedTag: mediaEl.tagName.toLowerCase(),
              clickedText: mediaEl.paused ? "paused" : "playing",
              effectObserved: true,
              description: action.description || ""
            };
          }
          const before = snapshotElement(el);
          const urlBefore = window.location.href;
          if (!isElementInViewport(el)) {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
            await sleep(200);
          }
          el.focus();
          const opts = { bubbles: true, cancelable: true, view: window };
          el.dispatchEvent(new PointerEvent("pointerdown", opts));
          el.dispatchEvent(new MouseEvent("mousedown", opts));
          el.dispatchEvent(new PointerEvent("pointerup", opts));
          el.dispatchEvent(new MouseEvent("mouseup", opts));
          el.dispatchEvent(new MouseEvent("click", opts));
          try { el.click(); } catch {}
          // Ensure checkbox/radio state change events fire
          if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
            el.dispatchEvent(new Event("change", { bubbles: true }));
            el.dispatchEvent(new Event("input", { bubbles: true }));
          }
          // Brief wait for the page to react (state change, re-render)
          await sleep(100);
          // If element has aria-expanded and it didn't toggle, try keyboard activation
          if (el.hasAttribute && el.hasAttribute("aria-expanded")) {
            const expandedNow = el.getAttribute("aria-expanded");
            if (before && expandedNow === before.ariaExpanded) {
              el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
              el.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
              await sleep(200);
            }
          }
          const after = snapshotElement(el);
          const stateAfter = diffSnapshots(before, after);
          const urlAfterClick = window.location.href;
          const urlChanged = urlAfterClick !== urlBefore;
          const res = { success: true, action: "click", selector: action.selector, description: action.description || "" };
          if (stateAfter) res.stateAfter = stateAfter;
          if (urlChanged) res.urlChanged = urlAfterClick;
          res.effectObserved = !!(stateAfter || urlChanged);
          return res;
        }

        case "type": {
          const el = resolveElement(action.selector, action._hints);
          if (!el) {
            return { success: false, action: "type", error: `Element not found: ${action.selector}` };
          }
          const before = snapshotElement(el);
          if (!isElementInViewport(el)) {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
            await sleep(50);
          }
          el.focus();
          await sleep(50);

          if (el.isContentEditable) {
            // contenteditable (e.g. YouTube comment box) — use execCommand so the
            // page's own input watchers fire correctly and Post/Comment buttons unlock.
            document.execCommand("selectAll", false, null);
            document.execCommand("delete", false, null);
            await sleep(50);
            document.execCommand("insertText", false, action.value);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          } else {
            // Try batch set first (fast path)
            setNativeValue(el, action.value);
            await sleep(30);
            // If React reset the value, fall back to char-by-char
            if (el.value !== action.value) {
              setNativeValue(el, "");
              let currentValue = "";
              for (const char of action.value) {
                currentValue += char;
                setNativeValue(el, currentValue);
                await sleep(20);
              }
            }
          }

          if (action.then_submit) {
            await sleep(100);
            if (el.form) {
              el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
            } else {
              const enterOpts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true };
              el.dispatchEvent(new KeyboardEvent("keydown", enterOpts));
              el.dispatchEvent(new KeyboardEvent("keypress", enterOpts));
              el.dispatchEvent(new KeyboardEvent("keyup", enterOpts));
            }
          }
          await sleep(100);
          const after = snapshotElement(el);
          const stateAfter = diffSnapshots(before, after);
          const res = { success: true, action: "type", selector: action.selector, value: action.value };
          if (stateAfter) res.stateAfter = stateAfter;
          return res;
        }

        case "select": {
          const el = resolveElement(action.selector, action._hints);
          if (!el) return { success: false, action: "select", error: `Element not found: ${action.selector}` };
          if (el.tagName !== "SELECT") {
            // Custom dropdown — try clicking to open, then user clicks option next step
            if (!isElementInViewport(el)) {
              el.scrollIntoView({ behavior: "smooth", block: "center" });
              await sleep(200);
            }
            el.focus();
            el.click();
            await sleep(300);
            return { success: true, action: "select", selector: action.selector, note: "Not a native select — clicked to open. Use click on the desired option next." };
          }
          const val = action.value;
          let found = false;
          for (const opt of el.options) {
            if (opt.value === val || opt.text === val || opt.text.toLowerCase().includes(val.toLowerCase())) {
              el.value = opt.value;
              found = true;
              break;
            }
          }
          if (!found) return { success: false, action: "select", error: `Option "${val}" not found in select` };
          el.dispatchEvent(new Event("change", { bubbles: true }));
          el.dispatchEvent(new Event("input", { bubbles: true }));
          return { success: true, action: "select", selector: action.selector, value: val };
        }

        case "key": {
          const target = action.selector ? resolveElement(action.selector, action._hints) : document.activeElement;
          if (!target) return { success: false, action: "key", error: "No target element for key press" };
          if (action.selector) {
            if (!isElementInViewport(target)) {
              target.scrollIntoView({ behavior: "smooth", block: "center" });
              await sleep(100);
            }
            target.focus();
          }
          const kOpts = { key: action.key, code: action.key, bubbles: true, cancelable: true };
          target.dispatchEvent(new KeyboardEvent("keydown", kOpts));
          target.dispatchEvent(new KeyboardEvent("keypress", kOpts));
          target.dispatchEvent(new KeyboardEvent("keyup", kOpts));
          return { success: true, action: "key", key: action.key };
        }

        case "hover": {
          const el = resolveElement(action.selector, action._hints);
          if (!el) return { success: false, action: "hover", error: `Element not found: ${action.selector}` };
          if (!isElementInViewport(el)) {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
            await sleep(200);
          }
          el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
          el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
          return { success: true, action: "hover", selector: action.selector };
        }

        case "double_click": {
          const el = resolveElement(action.selector, action._hints);
          if (!el) return { success: false, action: "double_click", error: `Element not found: ${action.selector}` };
          if (!isElementInViewport(el)) { el.scrollIntoView({ behavior: "smooth", block: "center" }); await sleep(200); }
          const dOpts = { bubbles: true, cancelable: true, view: window };
          el.dispatchEvent(new MouseEvent("mousedown", dOpts));
          el.dispatchEvent(new MouseEvent("mouseup", dOpts));
          el.dispatchEvent(new MouseEvent("click", dOpts));
          el.dispatchEvent(new MouseEvent("mousedown", dOpts));
          el.dispatchEvent(new MouseEvent("mouseup", dOpts));
          el.dispatchEvent(new MouseEvent("click", dOpts));
          el.dispatchEvent(new MouseEvent("dblclick", dOpts));
          return { success: true, action: "double_click", selector: action.selector };
        }

        case "right_click": {
          const el = resolveElement(action.selector, action._hints);
          if (!el) return { success: false, action: "right_click", error: `Element not found: ${action.selector}` };
          if (!isElementInViewport(el)) { el.scrollIntoView({ behavior: "smooth", block: "center" }); await sleep(200); }
          const r = el.getBoundingClientRect();
          el.dispatchEvent(new MouseEvent("contextmenu", {
            bubbles: true, cancelable: true, view: window, button: 2,
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
          }));
          return { success: true, action: "right_click", selector: action.selector };
        }

        case "paste": {
          // Bulk text insert in ONE operation — reliable in inputs AND rich
          // (contenteditable) editors, and fires proper input events.
          const el = resolveElement(action.selector, action._hints);
          if (!el) return { success: false, action: "paste", error: `Element not found: ${action.selector}` };
          if (!isElementInViewport(el)) { el.scrollIntoView({ behavior: "smooth", block: "center" }); await sleep(200); }
          el.focus();
          await sleep(50);
          if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
            el.select();
            setNativeValue(el, action.value);
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          } else {
            document.execCommand("selectAll", false, null);
            document.execCommand("insertText", false, action.value);
          }
          if (action.then_submit) {
            await sleep(100);
            const kOpts2 = { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true };
            el.dispatchEvent(new KeyboardEvent("keydown", kOpts2));
            el.dispatchEvent(new KeyboardEvent("keyup", kOpts2));
            if (el.form) { try { el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit(); } catch (e) {} }
          }
          return { success: true, action: "paste", selector: action.selector, value: action.value, effectObserved: true };
        }

        case "copy": {
          let text = "";
          if (action.selector) {
            const el = resolveElement(action.selector, action._hints);
            if (!el) return { success: false, action: "copy", error: `Element not found: ${action.selector}` };
            text = getVisibleText(el) || el.value || "";
          } else {
            text = String(window.getSelection() || "");
          }
          if (!text) return { success: false, action: "copy", error: "Nothing to copy — element has no visible text and nothing is selected." };
          try { await navigator.clipboard.writeText(text); } catch (e) { /* clipboard may need focus — text still returned below */ }
          return { success: true, action: "copy", stateAfter: { copied: text.slice(0, 120) }, effectObserved: true };
        }

        case "drag": {
          return { success: false, action: "drag", error: "Drag needs the debugger (CDP) — it isn't available on this page." };
        }

        case "scroll": {
          const amount = action.amount || 500;
          const direction = action.direction === "up" ? -1 : 1;
          window.scrollBy({ top: direction * amount, behavior: "smooth" });
          return { success: true, action: "scroll", direction: action.direction, amount };
        }

        case "scroll_to": {
          // Jump straight to a known (usually off-screen) element instead of blind scrolling
          const el = resolveElement(action.selector, action._hints);
          if (!el) return { success: false, action: "scroll_to", error: `Element not found: ${action.selector}` };
          el.scrollIntoView({ behavior: "instant", block: "center" });
          await sleep(150);
          return {
            success: true, action: "scroll_to", selector: action.selector,
            stateAfter: { scrolledTo: true, nowInViewport: isElementInViewport(el), scrollY: Math.round(window.scrollY) },
            effectObserved: true
          };
        }

        case "wait": {
          const ms = Math.min(action.ms || 1500, 10000);
          await sleep(ms);
          return { success: true, action: "wait", ms, reason: action.reason || "" };
        }

        case "done": {
          return { success: true, action: "done", summary: action.summary || "Goal completed." };
        }

        case "error": {
          return { success: false, action: "error", reason: action.reason || "Unknown error." };
        }

        default: {
          return { success: false, action: action.action, error: `Unknown action type: ${action.action}` };
        }
      }
    } catch (err) {
      return { success: false, action: action.action, error: err.message };
    }
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /* ───────────────────────────────────────────
   * Vision Mode — Execute action at pixel coordinates
   * ─────────────────────────────────────────── */

  async function executeVisionAction(action) {
    try {
      switch (action.action) {

        case "double_click": {
          const dx = Math.round(action.x), dy = Math.round(action.y);
          const del = interactiveElementFromPoint(dx, dy);
          if (!del) return { success: false, action: "double_click", error: `No element at (${dx}, ${dy})` };
          const dTarget = findClickableAncestor(del) || del;
          const dOpts = { bubbles: true, cancelable: true, view: window, clientX: dx, clientY: dy };
          dTarget.dispatchEvent(new MouseEvent("mousedown", dOpts));
          dTarget.dispatchEvent(new MouseEvent("mouseup", dOpts));
          dTarget.dispatchEvent(new MouseEvent("click", dOpts));
          dTarget.dispatchEvent(new MouseEvent("dblclick", dOpts));
          return { success: true, action: "double_click", x: dx, y: dy, clickedTag: dTarget.tagName, clickedText: (getVisibleText(dTarget) || "").slice(0, 60) };
        }

        case "right_click": {
          const rx = Math.round(action.x), ry = Math.round(action.y);
          const rel = interactiveElementFromPoint(rx, ry);
          if (!rel) return { success: false, action: "right_click", error: `No element at (${rx}, ${ry})` };
          rel.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, view: window, button: 2, clientX: rx, clientY: ry }));
          return { success: true, action: "right_click", x: rx, y: ry, clickedTag: rel.tagName };
        }

        case "click": {
          const x = Math.round(action.x);
          const y = Math.round(action.y);
          if (x < 0 || x > window.innerWidth || y < 0 || y > window.innerHeight) {
            return { success: false, action: "click", error: `Coordinates (${x}, ${y}) out of viewport (${window.innerWidth}x${window.innerHeight})` };
          }
          // Use shadow-DOM-aware + overlay-skipping element finder
          const el = interactiveElementFromPoint(x, y);
          if (!el) {
            return { success: false, action: "click", error: `No element found at (${x}, ${y})` };
          }
          const clickTarget = findClickableAncestor(el) || el;

          // For VIDEO elements, use .click() or toggle play directly
          if (clickTarget.tagName === "VIDEO") {
            try {
              if (clickTarget.paused) clickTarget.play();
              else clickTarget.pause();
            } catch {}
            return {
              success: true, action: "click", x, y,
              clickedTag: "video",
              clickedText: clickTarget.paused ? "paused" : "playing",
              description: action.description || ""
            };
          }

          clickTarget.scrollIntoView({ behavior: "instant", block: "nearest" });
          await sleep(100);
          const screenX = x + window.screenX;
          const screenY = y + window.screenY;
          const opts = {
            bubbles: true, cancelable: true, composed: true, view: window,
            clientX: x, clientY: y, screenX, screenY,
            button: 0, buttons: 1, pointerId: 1, pointerType: "mouse"
          };
          clickTarget.dispatchEvent(new PointerEvent("pointerdown", opts));
          clickTarget.dispatchEvent(new MouseEvent("mousedown", opts));
          clickTarget.dispatchEvent(new PointerEvent("pointerup", opts));
          clickTarget.dispatchEvent(new MouseEvent("mouseup", opts));
          clickTarget.dispatchEvent(new MouseEvent("click", opts));
          try { clickTarget.click(); } catch {}
          return {
            success: true, action: "click", x, y,
            clickedTag: clickTarget.tagName.toLowerCase(),
            clickedText: getVisibleText(clickTarget).slice(0, 80),
            description: action.description || ""
          };
        }

        case "type": {
          const x = Math.round(action.x);
          const y = Math.round(action.y);
          if (x < 0 || x > window.innerWidth || y < 0 || y > window.innerHeight) {
            return { success: false, action: "type", error: `Coordinates (${x}, ${y}) out of viewport` };
          }
          let el = interactiveElementFromPoint(x, y);
          if (!el) {
            return { success: false, action: "type", error: `No element found at (${x}, ${y})` };
          }
          const inputTarget = findInputAncestor(el) || el;
          const clickOpts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
          inputTarget.dispatchEvent(new MouseEvent("click", clickOpts));
          await sleep(150);
          inputTarget.focus();
          await sleep(100);
          if (inputTarget.tagName === "INPUT" || inputTarget.tagName === "TEXTAREA") {
            setNativeValue(inputTarget, action.value);
            await sleep(30);
            if (inputTarget.value !== action.value) {
              setNativeValue(inputTarget, "");
              let currentValue = "";
              for (const char of action.value) {
                currentValue += char;
                setNativeValue(inputTarget, currentValue);
                await sleep(20);
              }
            }
          } else if (inputTarget.isContentEditable) {
            document.execCommand("selectAll", false, null);
            document.execCommand("delete", false, null);
            await sleep(50);
            document.execCommand("insertText", false, action.value);
            inputTarget.dispatchEvent(new Event("input", { bubbles: true }));
          } else {
            setNativeValue(inputTarget, action.value);
            await sleep(30);
            if (inputTarget.value !== action.value) {
              setNativeValue(inputTarget, "");
              let currentValue = "";
              for (const char of action.value) {
                currentValue += char;
                setNativeValue(inputTarget, currentValue);
                await sleep(20);
              }
            }
          }
          if (action.then_submit) {
            await sleep(200);
            if (inputTarget.form) {
              inputTarget.form.requestSubmit ? inputTarget.form.requestSubmit() : inputTarget.form.submit();
            } else {
              const enterOpts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true };
              inputTarget.dispatchEvent(new KeyboardEvent("keydown", enterOpts));
              inputTarget.dispatchEvent(new KeyboardEvent("keypress", enterOpts));
              inputTarget.dispatchEvent(new KeyboardEvent("keyup", enterOpts));
            }
          }
          return {
            success: true, action: "type", x, y,
            value: action.value,
            typedInto: inputTarget.tagName.toLowerCase(),
            description: action.description || ""
          };
        }

        case "key": {
          const x = action.x != null ? Math.round(action.x) : null;
          const y = action.y != null ? Math.round(action.y) : null;
          const el = (x != null && y != null) ? interactiveElementFromPoint(x, y) : document.activeElement;
          const target = el || document.activeElement;
          if (x != null && y != null && el) el.focus();
          const kOpts = { key: action.key, code: action.key, bubbles: true, cancelable: true };
          target.dispatchEvent(new KeyboardEvent("keydown", kOpts));
          target.dispatchEvent(new KeyboardEvent("keypress", kOpts));
          target.dispatchEvent(new KeyboardEvent("keyup", kOpts));
          return { success: true, action: "key", key: action.key };
        }

        case "hover": {
          const x = Math.round(action.x);
          const y = Math.round(action.y);
          const el = interactiveElementFromPoint(x, y);
          if (!el) return { success: false, action: "hover", error: `No element at (${x}, ${y})` };
          el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: x, clientY: y }));
          el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true, clientX: x, clientY: y }));
          el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: x, clientY: y }));
          return { success: true, action: "hover", x, y };
        }

        default:
          return { success: false, error: `Vision action '${action.action}' not supported` };
      }
    } catch (err) {
      return { success: false, action: action.action, error: err.message };
    }
  }

  // Penetrate shadow DOM to find the deepest element at (x, y)
  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    if (!el) return null;
    // Drill through shadow roots
    while (el && el.shadowRoot) {
      const deeper = el.shadowRoot.elementFromPoint(x, y);
      if (!deeper || deeper === el) break;
      el = deeper;
    }
    return el;
  }

  // Skip invisible overlays — find the real interactive element at (x, y)
  function interactiveElementFromPoint(x, y) {
    const candidates = document.elementsFromPoint(x, y);
    for (const el of candidates) {
      // Drill into shadow roots
      let target = el;
      while (target && target.shadowRoot) {
        const deeper = target.shadowRoot.elementFromPoint(x, y);
        if (!deeper || deeper === target) break;
        target = deeper;
      }
      // Skip invisible or non-interactive overlays
      const style = window.getComputedStyle(target);
      if (style.pointerEvents === "none") continue;
      if (style.visibility === "hidden" || style.display === "none") continue;
      if (parseFloat(style.opacity) === 0) continue;
      // Found a real visible element
      return target;
    }
    // Fallback to deepElementFromPoint
    return deepElementFromPoint(x, y);
  }

  function findClickableAncestor(el) {
    let current = el;
    // Search up to 10 levels, crossing shadow DOM boundaries
    for (let d = 0; current && d < 10; d++) {
      const tag = current.tagName;
      if (tag === "A" || tag === "BUTTON" || tag === "VIDEO") return current;
      const role = current.getAttribute && current.getAttribute("role");
      if (role === "button" || role === "link" || role === "menuitem" || role === "tab") return current;
      if (current.hasAttribute && (current.hasAttribute("onclick") || current.hasAttribute("data-url") || current.hasAttribute("href"))) return current;
      if (tag && tag.includes("-") && current.hasAttribute && (current.hasAttribute("aria-label") || current.hasAttribute("tabindex"))) return current;
      // Cross shadow DOM boundary
      current = current.parentElement || (current.getRootNode && current.getRootNode().host) || null;
    }
    return null;
  }

  function findInputAncestor(el) {
    let current = el;
    for (let d = 0; current && d < 4; d++, current = current.parentElement) {
      if (current.tagName === "INPUT" || current.tagName === "TEXTAREA") return current;
      if (current.isContentEditable) return current;
      const role = current.getAttribute("role");
      if (role === "textbox" || role === "searchbox") return current;
    }
    const inputs = el.querySelectorAll ? el.querySelectorAll("input, textarea, [contenteditable='true']") : [];
    return inputs.length > 0 ? inputs[0] : null;
  }

  /* ───────────────────────────────────────────
   * Page stability
   * ─────────────────────────────────────────── */

  function waitForPageStable(timeout = 5000, minWait = 500) {
    return new Promise(resolve => {
      if (document.readyState === "complete") {
        setTimeout(resolve, minWait);
        return;
      }
      const timer = setTimeout(resolve, timeout);
      window.addEventListener("load", () => {
        clearTimeout(timer);
        setTimeout(resolve, minWait);
      }, { once: true });
    });
  }

  // Adaptive wait: resolves once DOM mutations stop for `quiet` ms, or after `maxWait` ms.
  // Filters out animation-only mutations so animated pages settle faster.
  function waitForDOMSettle(quiet, maxWait) {
    quiet = quiet || 300;
    maxWait = maxWait || 3000;
    return new Promise(resolve => {
      let timer = null;
      const t0 = Date.now();
      const maxTimer = setTimeout(done, maxWait);

      const observer = new MutationObserver((mutations) => {
        // Only reset timer for structural mutations, not animation noise
        const hasStructural = mutations.some(m => {
          // Node additions/removals are always structural
          if (m.type === "childList" && (m.addedNodes.length > 0 || m.removedNodes.length > 0)) return true;
          // Attribute changes: skip if element has active animation/transition
          if (m.type === "attributes") {
            const el = m.target;
            if (!el || !el.style) return true;
            try {
              const style = window.getComputedStyle(el);
              if (style.animation && style.animation !== "none") return false;
              if (style.transition && style.transition !== "none" && style.transition !== "all 0s ease 0s") return false;
              if (style.willChange && style.willChange !== "auto") return false;
            } catch {}
            // Skip style/class changes on known animation patterns
            if (m.attributeName === "style" || m.attributeName === "class") {
              const cls = (typeof el.className === "string") ? el.className : "";
              if (cls.includes("animate") || cls.includes("transition") || cls.includes("fade") || cls.includes("slide")) return false;
            }
            return true;
          }
          return true;
        });

        if (hasStructural) {
          if (timer) clearTimeout(timer);
          timer = setTimeout(done, quiet);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });

      // If DOM is already quiet, resolve after `quiet` ms
      timer = setTimeout(done, quiet);

      function done() {
        observer.disconnect();
        clearTimeout(maxTimer);
        if (timer) clearTimeout(timer);
        resolve(Date.now() - t0);
      }
    });
  }

  /* ───────────────────────────────────────────
   * Loading Indicator Detection
   * ─────────────────────────────────────────── */

  function detectLoadingState() {
    const indicators = [];

    // Check aria-busy
    try {
      const busyEls = document.querySelectorAll('[aria-busy="true"]');
      const visibleBusy = Array.from(busyEls).filter(el => isVisible(el));
      if (visibleBusy.length > 0) indicators.push({ type: "aria-busy", count: visibleBusy.length });
    } catch {}

    // Check common loading class patterns
    const loadingSelectors = [
      ".skeleton", ".loading", ".spinner", ".loader",
      '[class*="skeleton"]', '[class*="shimmer"]', '[class*="placeholder-glow"]'
    ];
    for (const sel of loadingSelectors) {
      try {
        const els = document.querySelectorAll(sel);
        const visible = Array.from(els).filter(el => isVisible(el));
        if (visible.length > 0) indicators.push({ type: sel, count: visible.length });
      } catch {}
    }

    // Check progress bars
    try {
      const progressBars = document.querySelectorAll('[role="progressbar"]');
      for (const pb of progressBars) {
        if (!isVisible(pb)) continue;
        const val = parseFloat(pb.getAttribute("aria-valuenow"));
        const max = parseFloat(pb.getAttribute("aria-valuemax") || "100");
        if (!isNaN(val) && val < max) {
          indicators.push({ type: "progressbar", value: val, max });
        }
      }
    } catch {}

    return { loading: indicators.length > 0, indicators };
  }

  /* ───────────────────────────────────────────
   * Message Handler
   * ─────────────────────────────────────────── */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "WAIT_FOR_SETTLE") {
      const quiet = msg.quiet || 300;
      const maxWait = msg.maxWait || 3000;
      waitForDOMSettle(quiet, maxWait).then(elapsed => {
        sendResponse({ success: true, elapsed });
      });
      return true;
    }

    if (msg.type === "CAPTURE_STATE") {
      try {
        const state = capturePageState(msg.capOverride || 0);
        sendResponse({ success: true, state });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
      return true;
    }

    if (msg.type === "CAPTURE_SUMMARY") {
      try {
        const summary = capturePageSummary();
        sendResponse({ success: true, summary });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
      return true;
    }

    if (msg.type === "GET_PAGE_INFO") {
      try {
        sendResponse({
          success: true,
          info: {
            url: window.location.href,
            title: document.title,
            readyState: document.readyState,
            scrollY: Math.round(window.scrollY),
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            documentHeight: document.documentElement.scrollHeight,
            devicePixelRatio: window.devicePixelRatio || 1
          }
        });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
      return true;
    }

    if (msg.type === "EXECUTE_VISION_ACTION") {
      (async () => {
        try {
          const action = msg.action;
          const result = await executeVisionAction(action);
          if (action.action === "click" || action.action === "type") {
            await waitForPageStable();
          }
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    if (msg.type === "EXECUTE_ACTION") {
      (async () => {
        try {
          const result = await executeAction(msg.action);
          if (msg.action.action === "click" || msg.action.action === "navigate" || msg.action.action === "type") {
            await waitForPageStable(5000, 500);
          }
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    if (msg.type === "CHECK_FOCUS") {
      var focusEl = document.activeElement;
      var editable = false;
      var focusTag = "";
      if (focusEl) {
        focusTag = focusEl.tagName || "";
        editable = (focusTag === "INPUT" || focusTag === "TEXTAREA" || focusEl.isContentEditable ||
                    focusEl.getAttribute("role") === "textbox");
      }
      sendResponse({ editable: editable, tag: focusTag });
      return;
    }

    // Snap an approximate (x,y) to the CENTER of the interactive element at that
    // point. Vision models are ±20px estimators — exact-pixel clicks miss buttons.
    if (msg.type === "SNAP_POINT") {
      try {
        var spx = Math.round(msg.x), spy = Math.round(msg.y);
        var hitEl = interactiveElementFromPoint(spx, spy);
        if (hitEl && msg.forInput) {
          var inpAnc = findInputAncestor(hitEl);
          if (inpAnc) hitEl = inpAnc;
        } else if (hitEl) {
          var clickAnc = findClickableAncestor(hitEl);
          if (clickAnc) hitEl = clickAnc;
        }
        if (!hitEl || hitEl.tagName === "IFRAME" || hitEl === document.documentElement || hitEl === document.body) {
          // Near-miss rescue: vision estimates are often 10-40px off. Probe a
          // small ring around the point for the closest interactive element
          // before giving up and clicking dead space.
          var spFound = null;
          var spRings = [10, 20]; // small radius only — a big ring grabs the WRONG neighbor
          for (var spri = 0; spri < spRings.length && !spFound; spri++) {
            var spr0 = spRings[spri];
            var spDirs = [[spr0,0],[-spr0,0],[0,spr0],[0,-spr0],[spr0,spr0],[spr0,-spr0],[-spr0,spr0],[-spr0,-spr0]];
            for (var spdi = 0; spdi < spDirs.length; spdi++) {
              var spqx = spx + spDirs[spdi][0], spqy = spy + spDirs[spdi][1];
              if (spqx < 1 || spqy < 1 || spqx > window.innerWidth - 2 || spqy > window.innerHeight - 2) continue;
              var spCand = interactiveElementFromPoint(spqx, spqy);
              if (spCand && msg.forInput) { var spIa = findInputAncestor(spCand); if (spIa) spCand = spIa; }
              else if (spCand) { var spCa = findClickableAncestor(spCand); if (spCa) spCand = spCa; }
              if (spCand && spCand.tagName !== "IFRAME" && spCand !== document.documentElement && spCand !== document.body) {
                spFound = spCand; spx = spqx; spy = spqy; break;
              }
            }
          }
          if (!spFound) {
            sendResponse({ success: true, snapped: false, x: spx, y: spy });
            return;
          }
          hitEl = spFound;
        }
        var spr = hitEl.getBoundingClientRect();
        if (spr.width < 1 || spr.height < 1) {
          sendResponse({ success: true, snapped: false, x: spx, y: spy });
          return;
        }
        var spcx = Math.max(1, Math.min(Math.round(spr.left + spr.width / 2), window.innerWidth - 2));
        var spcy = Math.max(1, Math.min(Math.round(spr.top + spr.height / 2), window.innerHeight - 2));
        // Round-trip check: only use the center if it still lands on the same
        // element (big containers can have OTHER controls at their center).
        var atCenter = document.elementFromPoint(spcx, spcy);
        var sameTarget = atCenter && (atCenter === hitEl || hitEl.contains(atCenter) || (atCenter.contains && atCenter.contains(hitEl)));
        if (!sameTarget) { spcx = spx; spcy = spy; }
        sendResponse({
          success: true, snapped: true, x: spcx, y: spcy,
          tag: hitEl.tagName || "",
          text: String(getVisibleText(hitEl) || (hitEl.getAttribute && hitEl.getAttribute("aria-label")) || "").slice(0, 60)
        });
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
      return;
    }

    // Read back the current value of a field (or the focused element) so the
    // background can VERIFY that a typed value actually stuck.
    if (msg.type === "READ_VALUE") {
      try {
        var rvEl = msg.selector ? resolveElement(msg.selector, msg.hints) : document.activeElement;
        if (!rvEl) { sendResponse({ success: false, error: "Element not found" }); return; }
        // Custom components: the selector often points at a WRAPPER div while
        // the text landed in an inner input (or the focused element). Reading
        // the wrapper returns "" and falsely fails verification — drill in.
        if (rvEl.value == null && !rvEl.isContentEditable) {
          var rvInner = rvEl.querySelector && rvEl.querySelector("input, textarea, [contenteditable='true']");
          if (rvInner) rvEl = rvInner;
          else if (document.activeElement && (document.activeElement.value != null || document.activeElement.isContentEditable) &&
                   (rvEl.contains(document.activeElement) || rvEl === document.activeElement)) {
            rvEl = document.activeElement;
          } else {
            // Can't confidently read a value here — tell the caller to SKIP
            // verification rather than fail a type that probably worked.
            sendResponse({ success: false, error: "No readable value on this element" });
            return;
          }
        }
        var rvVal = (rvEl.value != null && rvEl.value !== "") ? rvEl.value
                  : (rvEl.isContentEditable ? (rvEl.textContent || "") : (rvEl.value || ""));
        sendResponse({ success: true, value: String(rvVal), tag: rvEl.tagName || "" });
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
      return;
    }

    if (msg.type === "GET_ELEMENT_BOUNDS") {
      (async () => {
        try {
          const el = resolveElement(msg.selector, msg.hints);
          if (!el) { sendResponse({ success: false, error: "Element not found" }); return; }
          if (!isElementInViewport(el)) {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
            await sleep(200);
          }
          const rect = el.getBoundingClientRect();
          // Detect media elements for special handling
          const mediaEl = el.tagName === "VIDEO" ? el
                        : el.tagName === "AUDIO" ? el
                        : el.querySelector ? (el.querySelector("video") || el.querySelector("audio")) : null;
          sendResponse({
            success: true,
            bounds: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
            tag: el.tagName,
            isInput: el.tagName === "INPUT" || el.tagName === "TEXTAREA",
            isSelect: el.tagName === "SELECT",
            isContentEditable: !!el.isContentEditable,
            isMedia: !!(mediaEl && (mediaEl.tagName === "VIDEO" || mediaEl.tagName === "AUDIO")),
            hasForm: !!(el.form),
            type: el.type || null
          });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    if (msg.type === "GET_ELEMENT_SNAPSHOT") {
      // Get before/after state for CDP action verification
      try {
        const el = resolveElement(msg.selector, msg.hints);
        if (!el) { sendResponse({ success: false, error: "Element not found" }); return true; }
        const snap = snapshotElement(el);
        sendResponse({ success: true, snapshot: snap, tag: el.tagName, text: getVisibleText(el).slice(0, 80) });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
      return true;
    }

    if (msg.type === "DETECT_LOADING") {
      try {
        sendResponse({ success: true, ...detectLoadingState() });
      } catch (err) {
        sendResponse({ success: true, loading: false, indicators: [] });
      }
      return true;
    }

    if (msg.type === "FUZZY_FIND_ELEMENT") {
      try {
        const fp = msg.fingerprint;
        if (!fp) { sendResponse({ success: false, error: "No fingerprint" }); return true; }

        const candidates = [];
        const allElements = document.querySelectorAll(
          "a, button, input, textarea, select, [role='button'], [role='link'], " +
          "[role='textbox'], [role='searchbox'], [role='combobox'], [role='checkbox'], " +
          "[role='radio'], [role='tab'], [role='menuitem'], [tabindex], [onclick], " +
          "[contenteditable='true']"
        );

        for (const el of allElements) {
          if (!isVisible(el)) continue;
          const text = getVisibleText(el);
          const tag = el.tagName.toLowerCase();
          const ariaLabel = el.getAttribute("aria-label") || null;
          const placeholder = el.placeholder || null;
          const role = el.getAttribute("role") || null;
          const type = el.type || null;
          const href = el.href || null;
          const elId = el.id || null;

          let score = 0;

          // ID match = highest confidence
          if (fp.selectors && fp.selectors.id && elId === fp.selectors.id) score += 100;

          // Tag match
          if (fp.tag && tag === fp.tag) score += 10;

          // Text match
          if (fp.text && text) {
            if (fp.text === text) score += 40;
            else if (fp.text.toLowerCase() === text.toLowerCase()) score += 35;
            else if (text.toLowerCase().includes(fp.text.toLowerCase()) || fp.text.toLowerCase().includes(text.toLowerCase())) score += 20;
          }

          // AriaLabel match
          if (fp.ariaLabel && ariaLabel) {
            if (fp.ariaLabel === ariaLabel) score += 35;
            else if (ariaLabel.toLowerCase().includes(fp.ariaLabel.toLowerCase())) score += 20;
          }

          // Placeholder match
          if (fp.placeholder && placeholder) {
            if (fp.placeholder === placeholder) score += 30;
            else if (placeholder.toLowerCase().includes(fp.placeholder.toLowerCase())) score += 15;
          }

          // Role match
          if (fp.role && role && fp.role === role) score += 8;

          // Type match
          if (fp.type && type && fp.type === type) score += 8;

          // Href match
          if (fp.href && href) {
            if (fp.href === href) score += 25;
            else { try { if (new URL(fp.href).pathname === new URL(href).pathname) score += 15; } catch {} }
          }

          // Parent text similarity
          if (fp.parentText && el.parentElement) {
            const parentText = getVisibleText(el.parentElement).slice(0, 100);
            if (parentText && fp.parentText === parentText) score += 15;
            else if (parentText && parentText.includes(fp.parentText.slice(0, 30))) score += 8;
          }

          // Data attribute match
          if (fp.selectors && fp.selectors.dataAttributes) {
            for (const [attr, val] of Object.entries(fp.selectors.dataAttributes)) {
              if (attr !== "data-agent-id" && el.getAttribute(attr) === val) { score += 20; break; }
            }
          }

          if (score >= 25) {
            assignAgentId(el);
            candidates.push({
              score, selector: selectorFor(el), tag,
              text: text ? text.slice(0, 80) : "", ariaLabel, placeholder
            });
          }
        }

        candidates.sort((a, b) => b.score - a.score);

        if (candidates.length > 0 && candidates[0].score >= 35) {
          sendResponse({ success: true, match: candidates[0], alternates: candidates.slice(1, 3) });
        } else {
          sendResponse({ success: false, error: "No confident match", topScore: candidates[0]?.score || 0 });
        }
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
      return true;
    }

    if (msg.type === "PING") {
      sendResponse({ alive: true });
      return true;
    }

  });

  /* ───────────────────────────────────────────
   * Floating In-Page Assistant (the "ball")
   * A small translucent ball pinned bottom-right. On hover it reveals a menu
   * (v1: "Summarize this page"). Clicking captures the page text + a screenshot
   * (server-side) and streams a summary into an on-page card. Fully isolated in
   * a Shadow DOM so page CSS can't touch it.
   * ─────────────────────────────────────────── */

  (function initFloatingAssistant() {
    // Top frame only — content script also runs in iframes (all_frames:true).
    if (window.top !== window) return;
    // Synchronous run-once guard (mount is async, so don't rely on the mounted flag).
    if (window.__waAssistantInit) return;
    window.__waAssistantInit = true;

    // Data-driven so new actions are a one-line addition later.
    const ASSISTANT_ACTIONS = [
      { id: "summarize", label: "Summarize this page", icon: '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h10"/></svg>', run: runSummarize },
      { id: "ask", label: "Ask about this page", icon: '<svg viewBox="0 0 24 24"><path d="M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5z"/></svg>', run: openAsk },
      { id: "translate", label: "Translate this page", icon: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 2.5 15.5 0 18M12 3c-2.5 2.5-2.5 15.5 0 18"/></svg>', run: openTranslate },
      { id: "ocr", label: "Extract text (OCR)", icon: '<svg viewBox="0 0 24 24"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M7 12h10"/></svg>', run: runOCR },
      { id: "sidebar", label: "Open sidebar", icon: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>', run: openSidebar }
    ];

    const CSS = `
      :host { all: initial; }
      .wa-wrap, .wa-card { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
      .wa-wrap {
        position: fixed; right: 18px; bottom: 18px; z-index: 2147483646;
        width: 46px; height: 46px;
      }
      .wa-ball {
        width: 46px; height: 46px; border-radius: 50%; cursor: grab;
        background: radial-gradient(circle at 30% 30%, #E8927A, #D97757 70%);
        box-shadow: 0 4px 14px rgba(0,0,0,.28), inset 0 1px 1px rgba(255,255,255,.25);
        display: flex; align-items: center; justify-content: center;
        opacity: .55; transition: opacity .18s ease, transform .18s ease;
        -webkit-tap-highlight-color: transparent; outline: none; touch-action: none;
      }
      .wa-ball:hover, .wa-ball:focus-visible { opacity: 1; transform: scale(1.06); }
      .wa-ball.dragging { opacity: 1; cursor: grabbing; transition: none; }
      .wa-ball svg { width: 22px; height: 22px; fill: none; stroke: #fff; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; pointer-events: none; }
      .wa-ball.working { cursor: default; opacity: 1; }
      .wa-ball.working svg { display: none; }
      .wa-spinner {
        width: 20px; height: 20px; border-radius: 50%;
        border: 2.5px solid rgba(255,255,255,.4); border-top-color: #fff;
        animation: wa-spin .7s linear infinite; display: none;
      }
      .wa-ball.working .wa-spinner { display: block; }
      @keyframes wa-spin { to { transform: rotate(360deg); } }
      .wa-menu {
        position: absolute; right: 0; bottom: calc(100% + 8px);
        background: #211D1A; border: 1px solid rgba(255,255,255,.08); border-radius: 12px;
        padding: 6px; box-shadow: 0 10px 30px rgba(0,0,0,.4); min-width: 190px;
        opacity: 0; transform: translateY(6px); pointer-events: none;
        transition: opacity .16s ease, transform .16s ease;
      }
      .wa-wrap.open .wa-menu { opacity: 1; transform: translateY(0); pointer-events: auto; }
      .wa-menu-item {
        display: flex; align-items: center; gap: 9px; padding: 9px 11px; border-radius: 8px;
        color: #F5F5F5; font-size: 13px; cursor: pointer; user-select: none; white-space: nowrap;
      }
      .wa-menu-item:hover { background: rgba(217,119,87,.16); }
      .wa-menu-item svg { width: 16px; height: 16px; fill: none; stroke: #D97757; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; flex: 0 0 auto; }
      .wa-card {
        position: fixed; right: 18px; bottom: 78px; z-index: 2147483646;
        width: 360px; max-width: calc(100vw - 36px); max-height: 62vh;
        background: #1A1715; color: #F5F5F5; border: 1px solid rgba(255,255,255,.09);
        border-radius: 14px; box-shadow: 0 16px 44px rgba(0,0,0,.5);
        display: none; flex-direction: column; overflow: hidden;
      }
      .wa-card.show { display: flex; }
      .wa-card-head {
        display: flex; align-items: center; gap: 8px; padding: 11px 12px;
        background: #211D1A; border-bottom: 1px solid rgba(255,255,255,.07); cursor: grab;
      }
      .wa-card-head.dragging { cursor: grabbing; }
      .wa-dot { width: 8px; height: 8px; border-radius: 50%; background: #D97757; flex: 0 0 auto; }
      .wa-card-title { font-size: 12.5px; font-weight: 600; color: #F5F5F5; flex: 1 1 auto;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .wa-iconbtn {
        background: none; border: none; color: #A39A92; cursor: pointer; padding: 4px;
        border-radius: 6px; display: flex; align-items: center; line-height: 0; font-size: 12px;
      }
      .wa-iconbtn:hover { background: rgba(255,255,255,.08); color: #F5F5F5; }
      .wa-iconbtn svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 2; }
      .wa-card-body {
        padding: 13px 14px; overflow-y: auto; font-size: 13.5px; line-height: 1.55;
        color: #E8E2DC; white-space: pre-wrap; word-break: break-word;
      }
      .wa-card-body.rendered { white-space: normal; }
      .wa-card-body p { margin: 0 0 9px; }
      .wa-card-body ul { margin: 4px 0 9px; padding-left: 20px; }
      .wa-card-body li { margin: 3px 0; }
      .wa-card-body strong { color: #fff; font-weight: 600; }
      .wa-card-body h4 { margin: 8px 0 5px; font-size: 13.5px; color: #fff; }
      .wa-typing { display: inline-block; width: 7px; height: 14px; background: #D97757;
        vertical-align: text-bottom; border-radius: 1px; animation: wa-blink 1s steps(2) infinite; }
      @keyframes wa-blink { 0%,50% { opacity: 1; } 50.1%,100% { opacity: 0; } }
      .wa-card-foot {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 9px 12px; border-top: 1px solid rgba(255,255,255,.07); background: #1d1916;
      }
      .wa-ask { color: #E8927A; font-size: 12px; cursor: pointer; text-decoration: none; }
      .wa-ask:hover { text-decoration: underline; }
      .wa-foot-note { color: #6E665F; font-size: 11px; }
      .wa-retry {
        background: #D97757; color: #fff; border: none; border-radius: 7px;
        padding: 6px 12px; font-size: 12px; cursor: pointer; margin-top: 8px;
      }
      .wa-retry:hover { background: #E8927A; }
      .wa-err { color: #E8927A; }
      .wa-toast { margin-top: 8px; color: #A39A92; font-size: 12px; }
      .wa-hint { color: #A39A92; font-size: 12.5px; margin-bottom: 4px; }
      .wa-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 10px; }
      .wa-chip {
        background: #2A2420; color: #F5F5F5; border: 1px solid rgba(255,255,255,.08);
        border-radius: 999px; padding: 5px 11px; font-size: 12px; cursor: pointer;
      }
      .wa-chip:hover { background: rgba(217,119,87,.18); border-color: #D97757; }
      .wa-inline-row { display: flex; gap: 6px; }
      .wa-inline-input {
        flex: 1 1 auto; background: #141110; color: #F5F5F5; border: 1px solid rgba(255,255,255,.12);
        border-radius: 8px; padding: 8px 10px; font-size: 13px; outline: none;
      }
      .wa-inline-input:focus { border-color: #D97757; }
      .wa-inline-btn {
        background: #D97757; color: #fff; border: none; border-radius: 8px;
        padding: 8px 13px; font-size: 12.5px; cursor: pointer; flex: 0 0 auto;
      }
      .wa-inline-btn:hover { background: #E8927A; }
      .wa-q {
        background: rgba(217,119,87,.14); color: #F5F5F5; border-radius: 10px 10px 2px 10px;
        padding: 7px 11px; font-size: 13px; margin: 10px 0 6px auto; max-width: 88%;
        width: fit-content; align-self: flex-end;
      }
      .wa-a { font-size: 13.5px; line-height: 1.55; color: #E8E2DC; margin: 0 0 4px; white-space: pre-wrap; word-break: break-word; }
      .wa-a.rendered { white-space: normal; }
      .wa-a p { margin: 0 0 8px; } .wa-a ul { margin: 4px 0 8px; padding-left: 20px; }
      .wa-a li { margin: 3px 0; } .wa-a strong { color: #fff; font-weight: 600; }
      .wa-a h4 { margin: 6px 0 4px; font-size: 13.5px; color: #fff; }
      .wa-ask-row { display: none; gap: 6px; padding: 9px 12px; border-top: 1px solid rgba(255,255,255,.07); background: #1d1916; }
      .wa-ask-row.show { display: flex; }
      .wa-ask-input {
        flex: 1 1 auto; background: #141110; color: #F5F5F5; border: 1px solid rgba(255,255,255,.12);
        border-radius: 9px; padding: 8px 11px; font-size: 13px; outline: none;
      }
      .wa-ask-input:focus { border-color: #D97757; }
      .wa-ask-send {
        background: #D97757; border: none; border-radius: 9px; width: 38px; cursor: pointer;
        display: flex; align-items: center; justify-content: center; flex: 0 0 auto;
      }
      .wa-ask-send:hover { background: #E8927A; }
      .wa-ask-send svg { width: 17px; height: 17px; fill: none; stroke: #fff; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }

      /* ── Hide (×) satellite + scoped dismiss menu ── */
      .wa-x {
        position: absolute; top: -6px; right: -6px; z-index: 2;
        width: 18px; height: 18px; border-radius: 50%;
        background: #2A2420; border: 1px solid rgba(255,255,255,.18);
        color: #D8D2CC; display: flex; align-items: center; justify-content: center;
        cursor: pointer; padding: 0; opacity: 0; pointer-events: none;
        transition: opacity .15s ease, transform .15s ease;
      }
      .wa-wrap:hover .wa-x, .wa-x:focus-visible, .wa-wrap.dismiss-open .wa-x { opacity: 1; pointer-events: auto; }
      .wa-x:hover { transform: scale(1.12); background: #3B332D; color: #fff; }
      .wa-x svg { width: 10px; height: 10px; fill: none; stroke: currentColor; stroke-width: 2.4; stroke-linecap: round; pointer-events: none; }
      .wa-dismiss {
        position: absolute; right: 0; bottom: calc(100% + 8px);
        background: #211D1A; border: 1px solid rgba(255,255,255,.08); border-radius: 12px;
        padding: 6px; box-shadow: 0 10px 30px rgba(0,0,0,.4); min-width: 210px;
        opacity: 0; transform: translateY(6px); pointer-events: none;
        transition: opacity .16s ease, transform .16s ease;
      }
      .wa-wrap.dismiss-open .wa-dismiss { opacity: 1; transform: translateY(0); pointer-events: auto; }
      .wa-dismiss-title { font-size: 11px; color: #A39A92; padding: 5px 11px 6px; }
      .wa-bye {
        position: absolute; right: 0; bottom: calc(100% + 8px);
        background: #211D1A; color: #D8D2CC; border: 1px solid rgba(255,255,255,.1);
        border-radius: 10px; padding: 8px 12px; font-size: 12px; white-space: nowrap;
        box-shadow: 0 10px 30px rgba(0,0,0,.4);
      }
      /* Ball snapped to the LEFT edge → menus open left-aligned so they stay on screen */
      .wa-wrap.left-side .wa-menu, .wa-wrap.left-side .wa-dismiss, .wa-wrap.left-side .wa-bye { right: auto; left: 0; }

      /* ── Light theme (auto via prefers-color-scheme, manual via card toggle) ── */
      .wa-wrap.light .wa-menu, .wa-wrap.light .wa-dismiss {
        background: #FFFFFF; border-color: rgba(0,0,0,.1);
        box-shadow: 0 10px 30px rgba(0,0,0,.18);
      }
      .wa-wrap.light .wa-menu-item { color: #241E19; }
      .wa-wrap.light .wa-dismiss-title { color: #6E655D; }
      .wa-wrap.light .wa-x { background: #EFE8E2; border-color: rgba(0,0,0,.15); color: #4A423B; }
      .wa-wrap.light .wa-bye { background: #FFFFFF; color: #4A423B; border-color: rgba(0,0,0,.12); box-shadow: 0 10px 30px rgba(0,0,0,.18); }
      .wa-card.light { background: #FAF7F3; color: #241E19; border-color: rgba(0,0,0,.12); box-shadow: 0 16px 44px rgba(0,0,0,.22); }
      .wa-card.light .wa-card-head { background: #F3EDE7; border-bottom-color: rgba(0,0,0,.08); }
      .wa-card.light .wa-card-title { color: #241E19; }
      .wa-card.light .wa-iconbtn { color: #6E655D; }
      .wa-card.light .wa-iconbtn:hover { background: rgba(0,0,0,.07); color: #241E19; }
      .wa-card.light .wa-card-body { color: #3A332C; }
      .wa-card.light .wa-card-body strong, .wa-card.light .wa-card-body h4 { color: #17120E; }
      .wa-card.light .wa-card-foot { background: #F3EDE7; border-top-color: rgba(0,0,0,.08); }
      .wa-card.light .wa-foot-note { color: #8A8078; }
      .wa-card.light .wa-ask-row { background: #F3EDE7; border-top-color: rgba(0,0,0,.08); }
      .wa-card.light .wa-ask-input, .wa-card.light .wa-inline-input { background: #FFFFFF; color: #241E19; border-color: rgba(0,0,0,.16); }
      .wa-card.light .wa-chip { background: #EFE8E2; color: #241E19; border-color: rgba(0,0,0,.08); }
      .wa-card.light .wa-q { color: #241E19; }
      .wa-card.light .wa-a { color: #3A332C; }
      .wa-card.light .wa-a strong, .wa-card.light .wa-a h4 { color: #17120E; }
      .wa-card.light .wa-hint, .wa-card.light .wa-toast { color: #6E655D; }
    `;

    const BALL_ICON = '<svg viewBox="0 0 24 24"><path d="M12 2L3 7v5c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V7L12 2z"/><circle cx="13.5" cy="11" r="3"/><line x1="15.7" y1="13.2" x2="18" y2="15.5"/></svg>';
    const MENU_ICON = '<svg viewBox="0 0 24 24"><path d="M12 2.5l1.9 5.1 5.1 1.9-5.1 1.9L12 16.5l-1.9-5.1L5 9.5l5.1-1.9z"/></svg>';
    const CLOSE_ICON = '<svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    const COPY_ICON = '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
    const SEND_ICON = '<svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
    const SUN_ICON  = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
    const MOON_ICON = '<svg viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

    const WA_HOST = location.hostname.replace(/^www\./, "");

    let shadow = null, wrap = null, ball = null, menu = null;
    let dismissMenu = null, xBtn = null;
    let card = null, cardBody = null, cardTitle = null, askRow = null, askInput = null;
    let activePort = null;
    let busy = false;
    let menuTimer = null;
    let suppressClick = false; // true right after a ball drag, so the click doesn't toggle the menu
    let qaHistory = [];
    let askPageText = "", askTitle = "", askUrl = "";
    let langGo = null; // Enter handler for the transient translate-language input

    function buildUI() {
      const host = document.createElement("div");
      host.id = "wa-assistant-host";
      // Defensive inline positioning in case constructable stylesheets are unavailable.
      host.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;z-index:2147483646;";
      shadow = host.attachShadow({ mode: "open" });
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(CSS);
        shadow.adoptedStyleSheets = [sheet];
      } catch {
        const styleEl = document.createElement("style");
        styleEl.textContent = CSS;
        shadow.appendChild(styleEl);
      }

      wrap = document.createElement("div");
      wrap.className = "wa-wrap";

      menu = document.createElement("div");
      menu.className = "wa-menu";
      ASSISTANT_ACTIONS.forEach(function (a) {
        const item = document.createElement("div");
        item.className = "wa-menu-item";
        item.innerHTML = (a.icon || MENU_ICON) + "<span></span>";
        item.querySelector("span").textContent = a.label;
        item.addEventListener("click", function (e) {
          e.stopPropagation();
          closeMenu();
          a.run();
        });
        menu.appendChild(item);
      });

      ball = document.createElement("div");
      ball.className = "wa-ball";
      ball.setAttribute("role", "button");
      ball.setAttribute("tabindex", "0");
      ball.setAttribute("aria-label", "WebAgent Labs assistant");
      ball.setAttribute("title", "WebAgent Labs — hover for actions, drag to move");
      ball.innerHTML = BALL_ICON + '<div class="wa-spinner"></div>';
      ball.addEventListener("click", function () {
        if (suppressClick) return; // came from a drag, not a real click
        if (wrap.classList.contains("open")) closeMenu(); else openMenu();
      });
      ball.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openMenu(); }
        else if (e.key === "Escape") closeMenu();
      });
      makeBallDraggable();

      // × satellite: scoped dismissal instead of a one-way kill switch
      xBtn = document.createElement("button");
      xBtn.className = "wa-x";
      xBtn.type = "button";
      xBtn.setAttribute("aria-label", "Hide assistant");
      xBtn.title = "Hide assistant";
      xBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';
      xBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        if (wrap.classList.contains("dismiss-open")) closeDismiss(); else openDismiss();
      });

      dismissMenu = document.createElement("div");
      dismissMenu.className = "wa-dismiss";
      dismissMenu.innerHTML = '<div class="wa-dismiss-title">Hide this assistant?</div>';
      [
        { label: "Hide until next visit", run: hideForSession },
        { label: "Hide on this site", run: hideForSite },
        { label: "Turn off everywhere", run: turnOffEverywhere }
      ].forEach(function (o) {
        const item = document.createElement("div");
        item.className = "wa-menu-item";
        item.innerHTML = "<span></span>";
        item.querySelector("span").textContent = o.label;
        item.addEventListener("click", function (e) { e.stopPropagation(); o.run(); });
        dismissMenu.appendChild(item);
      });

      wrap.appendChild(menu);
      wrap.appendChild(dismissMenu);
      wrap.appendChild(ball);
      wrap.appendChild(xBtn);
      wrap.addEventListener("mouseleave", closeDismiss);
      // Open the menu only when the pointer is on the ball (or already on the
      // menu) — not when merely near the widget. A short close delay bridges the
      // gap between the ball and the menu above it.
      ball.addEventListener("mouseenter", openMenu);
      ball.addEventListener("mouseleave", scheduleCloseMenu);
      menu.addEventListener("mouseenter", openMenu);
      menu.addEventListener("mouseleave", scheduleCloseMenu);

      card = buildCard();

      shadow.appendChild(wrap);
      shadow.appendChild(card);
      document.documentElement.appendChild(host);

      restoreBallPosition();
      initWidgetTheme();
      return host;
    }

    function openMenu() { if (menuTimer) { clearTimeout(menuTimer); menuTimer = null; } if (!busy && !wrap.classList.contains("dismiss-open")) wrap.classList.add("open"); }
    function scheduleCloseMenu() { menuTimer = setTimeout(closeMenu, 180); }
    function closeMenu() { if (menuTimer) { clearTimeout(menuTimer); menuTimer = null; } wrap.classList.remove("open"); }

    /* ── Scoped dismissal (× button): session / site / everywhere ── */
    function openDismiss() { closeMenu(); wrap.classList.add("dismiss-open"); }
    function closeDismiss() { wrap.classList.remove("dismiss-open"); }

    function showByeToast(text, then) {
      try {
        const t = document.createElement("div");
        t.className = "wa-bye";
        t.textContent = text;
        wrap.appendChild(t);
        setTimeout(function () { try { t.remove(); } catch {} if (then) then(); }, 1700);
      } catch (e) { if (then) then(); }
    }

    function hideForSession() {
      try { sessionStorage.setItem("__waHidden", "1"); } catch (e) {}
      unmount();
    }

    function hideForSite() {
      closeDismiss();
      showByeToast("Hidden on this site — undo in side panel Settings.", function () {
        try {
          chrome.storage.local.get("waHiddenSites", function (res) {
            const list = Array.isArray(res && res.waHiddenSites) ? res.waHiddenSites : [];
            if (list.indexOf(WA_HOST) < 0) list.push(WA_HOST);
            chrome.storage.local.set({ waHiddenSites: list }); // onChanged handles the unmount
          });
        } catch (e) { unmount(); }
      });
    }

    function turnOffEverywhere() {
      closeDismiss();
      showByeToast("Turned off — re-enable in side panel Settings.", function () {
        try {
          chrome.storage.local.get("agentConfig", function (res) {
            const cfg = (res && res.agentConfig) || {};
            cfg.floatingAssistant = false;
            chrome.storage.local.set({ agentConfig: cfg }); // onChanged handles the unmount
          });
        } catch (e) { unmount(); }
      });
    }

    /* ── Theme: auto (OS) by default, shared manual override with the side panel ── */
    let waTheme = "dark";

    function applyWidgetTheme(t) {
      waTheme = t === "light" ? "light" : "dark";
      if (wrap) wrap.classList.toggle("light", waTheme === "light");
      if (card) {
        card.classList.toggle("light", waTheme === "light");
        const tb = card.querySelector(".wa-theme");
        if (tb) {
          tb.innerHTML = waTheme === "light" ? MOON_ICON : SUN_ICON;
          tb.title = waTheme === "light" ? "Switch to dark" : "Switch to light";
        }
      }
    }

    function initWidgetTheme() {
      let auto = "dark";
      try {
        if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) auto = "light";
      } catch (e) {}
      applyWidgetTheme(auto);
      try {
        chrome.storage.local.get("webwright.theme", function (res) {
          const t = res && res["webwright.theme"];
          if (t === "light" || t === "dark") applyWidgetTheme(t);
        });
      } catch (e) {}
    }

    /* ── Ball position: persisted per-site (global fallback), snapped to an edge ── */
    function applyBallPosition(side, top) {
      const wh = wrap.offsetHeight || 46;
      const t = Math.max(4, Math.min(top, window.innerHeight - wh - 4));
      wrap.style.top = t + "px"; wrap.style.bottom = "auto";
      if (side === "left") { wrap.style.left = "18px"; wrap.style.right = "auto"; }
      else { wrap.style.right = "18px"; wrap.style.left = "auto"; }
      wrap.classList.toggle("left-side", side === "left");
    }

    function restoreBallPosition() {
      try {
        chrome.storage.local.get("waBallPos", function (res) {
          const map = res && res.waBallPos;
          const pos = map && (map[WA_HOST] || map.__global);
          if (pos && wrap) applyBallPosition(pos.side, pos.top);
        });
      } catch (e) {}
    }

    function snapAndSaveBallPosition() {
      const r = wrap.getBoundingClientRect();
      const side = (r.left + r.width / 2) < window.innerWidth / 2 ? "left" : "right";
      applyBallPosition(side, r.top);
      try {
        chrome.storage.local.get("waBallPos", function (res) {
          const map = (res && res.waBallPos) || {};
          const pos = { side: side, top: Math.round(r.top) };
          map[WA_HOST] = pos;
          map.__global = pos;
          chrome.storage.local.set({ waBallPos: map });
        });
      } catch (e) {}
    }

    function buildCard() {
      const c = document.createElement("div");
      c.className = "wa-card";
      c.innerHTML =
        '<div class="wa-card-head">' +
          '<span class="wa-dot"></span>' +
          '<span class="wa-card-title">Summary</span>' +
          '<button class="wa-iconbtn wa-theme" title="Toggle theme">' + SUN_ICON + '</button>' +
          '<button class="wa-iconbtn wa-copy" title="Copy">' + COPY_ICON + '</button>' +
          '<button class="wa-iconbtn wa-close" title="Close">' + CLOSE_ICON + '</button>' +
        '</div>' +
        '<div class="wa-card-body"></div>' +
        '<div class="wa-ask-row">' +
          '<input class="wa-ask-input" type="text" placeholder="Ask about this page…" />' +
          '<button class="wa-ask-send" title="Send">' + SEND_ICON + '</button>' +
        '</div>' +
        '<div class="wa-card-foot">' +
          '<a class="wa-ask">Ask in side panel →</a>' +
          '<span class="wa-foot-note">WebAgent Labs</span>' +
        '</div>';
      cardBody = c.querySelector(".wa-card-body");
      cardTitle = c.querySelector(".wa-card-title");
      askRow = c.querySelector(".wa-ask-row");
      askInput = c.querySelector(".wa-ask-input");
      c.querySelector(".wa-close").addEventListener("click", closeCard);
      c.querySelector(".wa-copy").addEventListener("click", copySummary);
      c.querySelector(".wa-theme").addEventListener("click", function () {
        const next = waTheme === "light" ? "dark" : "light";
        applyWidgetTheme(next);
        // Shared preference — the side panel follows it live, and vice versa.
        try { chrome.storage.local.set({ "webwright.theme": next }); } catch (e) {}
      });
      c.querySelector(".wa-ask").addEventListener("click", askInSidePanel);
      c.querySelector(".wa-ask-send").addEventListener("click", submitAsk);
      askInput.addEventListener("keydown", function (e) { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); submitAsk(); } });
      askInput.addEventListener("keyup", function (e) { e.stopPropagation(); });
      askInput.addEventListener("keypress", function (e) { e.stopPropagation(); });
      makeDraggable(c, c.querySelector(".wa-card-head"));
      return c;
    }

    function makeDraggable(el, handle) {
      let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
      handle.addEventListener("mousedown", function (e) {
        if (e.target.closest(".wa-iconbtn")) return;
        dragging = true;
        const r = el.getBoundingClientRect();
        ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
        el.style.left = ox + "px"; el.style.top = oy + "px";
        el.style.right = "auto"; el.style.bottom = "auto";
        handle.classList.add("dragging");
        e.preventDefault();
      });
      document.addEventListener("mousemove", function (e) {
        if (!dragging) return;
        let nx = ox + (e.clientX - sx), ny = oy + (e.clientY - sy);
        nx = Math.max(4, Math.min(nx, window.innerWidth - 60));
        ny = Math.max(4, Math.min(ny, window.innerHeight - 40));
        el.style.left = nx + "px"; el.style.top = ny + "px";
      });
      document.addEventListener("mouseup", function () { dragging = false; handle.classList.remove("dragging"); });
    }

    /* Drag the ball (its wrap) anywhere. A small threshold distinguishes a drag
       from a click so a plain click still just opens the menu. */
    function makeBallDraggable() {
      let sx = 0, sy = 0, ox = 0, oy = 0, down = false, moved = false;
      ball.addEventListener("mousedown", function (e) {
        if (e.button !== 0) return;
        down = true; moved = false;
        const r = wrap.getBoundingClientRect();
        ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
        e.preventDefault();
      });
      document.addEventListener("mousemove", function (e) {
        if (!down) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (!moved && (Math.abs(dx) + Math.abs(dy)) < 4) return;
        moved = true;
        closeMenu();
        ball.classList.add("dragging");
        const ww = wrap.offsetWidth, wh = wrap.offsetHeight;
        const nx = Math.max(4, Math.min(ox + dx, window.innerWidth - ww - 4));
        const ny = Math.max(4, Math.min(oy + dy, window.innerHeight - wh - 4));
        wrap.style.left = nx + "px"; wrap.style.top = ny + "px";
        wrap.style.right = "auto"; wrap.style.bottom = "auto";
      });
      document.addEventListener("mouseup", function () {
        if (!down) return;
        down = false;
        ball.classList.remove("dragging");
        if (moved) snapAndSaveBallPosition(); // snap to the nearest edge + remember it
        suppressClick = moved;            // swallow the click that follows a drag
        setTimeout(function () { suppressClick = false; }, 0);
      });
    }

    /* Open the result card next to the ball (above if it's low, below if high),
       fitting it to the available space. */
    function positionCardNearBall() {
      if (!wrap) return;
      const r = wrap.getBoundingClientRect();
      // Align the card to whichever edge the ball lives on so it stays on screen.
      if ((r.left + r.width / 2) < window.innerWidth / 2) {
        card.style.right = "auto";
        card.style.left = Math.max(8, Math.round(r.left)) + "px";
      } else {
        card.style.left = "auto";
        card.style.right = Math.max(8, Math.round(window.innerWidth - r.right)) + "px";
      }
      let avail;
      if (r.top <= window.innerHeight / 2) {
        card.style.bottom = "auto";
        card.style.top = Math.round(r.bottom + 10) + "px";
        avail = window.innerHeight - (r.bottom + 10) - 12;
      } else {
        card.style.top = "auto";
        card.style.bottom = Math.round(window.innerHeight - r.top + 10) + "px";
        avail = r.top - 10 - 12;
      }
      card.style.maxHeight = Math.max(160, Math.min(Math.round(window.innerHeight * 0.62), avail)) + "px";
    }

    function setBusy(on) {
      busy = on;
      ball.classList.toggle("working", on);
      if (on) closeMenu();
    }

    function openCard(titleText) {
      cardBody.className = "wa-card-body";
      cardBody.textContent = "";
      cardTitle.textContent = titleText || "WebAgent Labs";
      langGo = null;
      hideAskRow();
      card.classList.add("show");
      positionCardNearBall();
    }

    /* When one of our overlay inputs is focused, the page sees document.activeElement
       as the shadow host (a <div>), not an <input> — so sites that gate their global
       key shortcuts on "is a field focused?" grab the keystroke (spacebar scroll,
       single-key shortcuts). Intercept keys at window capture and stop them reaching
       the page, without preventing the actual typing. */
    function keyIsolationGuard(e) {
      if (!shadow) return;
      const a = shadow.activeElement;
      if (!a || !a.classList) return;
      const isAsk = a.classList.contains("wa-ask-input");
      const isLang = a.classList.contains("wa-inline-input");
      if (!isAsk && !isLang) return;
      e.stopPropagation();
      if (e.type === "keydown" && e.key === "Enter") {
        e.preventDefault();
        if (isAsk) submitAsk();
        else if (isLang && langGo) langGo();
      }
    }

    function closeCard() {
      card.classList.remove("show");
      teardownPort();
      setBusy(false);
    }

    function teardownPort() {
      if (activePort) { try { activePort.disconnect(); } catch {} activePort = null; }
    }

    function scrollBody() { cardBody.scrollTop = cardBody.scrollHeight; }

    function safeSummary() {
      try { return capturePageSummary(); }
      catch (e) { return { text: "", title: document.title, url: location.href }; }
    }

    /* Generic streaming runner shared by every action. Streams the model's reply
       token-by-token into `target`, then renders it (markdown or plain). */
    function runStream(payload, target, opts) {
      opts = opts || {};
      const render = opts.render || "markdown";
      setBusy(true);
      target.classList.remove("rendered");
      target.textContent = "";
      let acc = "";
      target.appendChild(makeCursor());

      teardownPort();
      let port;
      try { port = chrome.runtime.connect({ name: "wa-assistant" }); }
      catch (e) { showErrorIn(target, "Couldn't reach the extension. Reload the page.", function () { runStream(payload, target, opts); }); return; }
      activePort = port;

      port.onMessage.addListener(function (msg) {
        if (!msg) return;
        if (msg.type === "TASK_DELTA") {
          removeCursor(target);
          acc += msg.delta || "";
          target.textContent = acc;
          target.appendChild(makeCursor());
          scrollBody();
        } else if (msg.type === "TASK_DONE") {
          removeCursor(target);
          if (acc.trim()) {
            if (render === "markdown") { target.classList.add("rendered"); target.innerHTML = renderMarkdown(acc); }
            else { target.textContent = acc; }
          } else {
            target.textContent = opts.emptyText || "No result was produced.";
          }
          teardownPort();
          setBusy(false);
          if (opts.onDone) opts.onDone(acc);
          scrollBody();
        } else if (msg.type === "TASK_ERROR") {
          showErrorIn(target, msg.error || "Request failed.", function () { runStream(payload, target, opts); });
        }
      });
      port.onDisconnect.addListener(function () {
        if (activePort === port) activePort = null;
        if (busy) setBusy(false);
      });

      try {
        const out = { type: "TASK_START" };
        for (const k in payload) out[k] = payload[k];
        port.postMessage(out);
      } catch (e) {
        showErrorIn(target, "Couldn't start. Reload the page.", function () { runStream(payload, target, opts); });
      }
    }

    function makeCursor() { const s = document.createElement("span"); s.className = "wa-typing"; return s; }
    function removeCursor(el) { const c = el.querySelector(".wa-typing"); if (c) c.remove(); }

    function showErrorIn(target, text, onRetry) {
      removeCursor(target);
      target.classList.remove("rendered");
      target.textContent = "";
      const m = document.createElement("div"); m.className = "wa-err"; m.textContent = text;
      target.appendChild(m);
      if (onRetry) {
        const r = document.createElement("button"); r.className = "wa-retry"; r.textContent = "Retry";
        r.addEventListener("click", onRetry);
        target.appendChild(r);
      }
      teardownPort();
      setBusy(false);
    }

    /* ── Action: Summarize ── */
    function runSummarize() {
      if (busy) return;
      const page = safeSummary();
      openCard(page.title ? trim(page.title, 56) : "Summary");
      runStream(
        { mode: "summarize", text: page.text || "", title: page.title || "", url: page.url || location.href },
        cardBody, { render: "markdown", emptyText: "No summary was produced for this page." }
      );
    }

    /* ── Action: Extract text (OCR) — vision model reads the screen ── */
    function runOCR() {
      if (busy) return;
      const page = safeSummary();
      openCard("Extracted text");
      runStream(
        { mode: "ocr", title: page.title || "", url: page.url || location.href },
        cardBody, { render: "plain", emptyText: "No readable text was detected on screen." }
      );
    }

    /* ── Action: Translate (asks for a target language first) ── */
    function openTranslate() {
      if (busy) return;
      const page = safeSummary();
      openCard("Translate this page");
      const hint = document.createElement("div"); hint.className = "wa-hint"; hint.textContent = "Translate this page into…";
      const chips = document.createElement("div"); chips.className = "wa-chips";
      ["Spanish", "French", "German", "Hindi", "Chinese", "Arabic", "Japanese", "Portuguese"].forEach(function (l) {
        const ch = document.createElement("button"); ch.className = "wa-chip"; ch.textContent = l;
        ch.addEventListener("click", function () { doTranslate(page, l); });
        chips.appendChild(ch);
      });
      const row = document.createElement("div"); row.className = "wa-inline-row";
      const inp = document.createElement("input"); inp.className = "wa-inline-input"; inp.type = "text"; inp.placeholder = "Or type a language…";
      const btn = document.createElement("button"); btn.className = "wa-inline-btn"; btn.textContent = "Translate";
      function go() { const v = inp.value.trim(); if (v) doTranslate(page, v); }
      langGo = go;
      btn.addEventListener("click", go);
      inp.addEventListener("keydown", function (e) { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); go(); } });
      inp.addEventListener("keyup", function (e) { e.stopPropagation(); });
      inp.addEventListener("keypress", function (e) { e.stopPropagation(); });
      row.appendChild(inp); row.appendChild(btn);
      cardBody.appendChild(hint); cardBody.appendChild(chips); cardBody.appendChild(row);
      setTimeout(function () { inp.focus(); }, 30);
    }
    function doTranslate(page, lang) {
      cardTitle.textContent = "Translation → " + trim(lang, 22);
      cardBody.className = "wa-card-body";
      cardBody.textContent = "";
      runStream(
        { mode: "translate", text: page.text || "", title: page.title || "", url: page.url || location.href, lang: lang },
        cardBody, { render: "plain", emptyText: "Nothing to translate on this page." }
      );
    }

    /* ── Action: Ask questions about the page (mini Q&A, keeps context) ── */
    function openAsk() {
      if (busy) return;
      const page = safeSummary();
      askPageText = page.text || ""; askTitle = page.title || ""; askUrl = page.url || location.href;
      qaHistory = [];
      openCard("Ask about this page");
      const hint = document.createElement("div"); hint.className = "wa-hint";
      hint.textContent = "Ask anything about this page — I’ll answer from what’s on it.";
      cardBody.appendChild(hint);
      showAskRow();
      setTimeout(function () { if (askInput) askInput.focus(); }, 30);
    }
    function submitAsk() {
      if (busy || !askInput) return;
      const q = askInput.value.trim();
      if (!q) return;
      askInput.value = "";
      const hint = cardBody.querySelector(".wa-hint"); if (hint) hint.remove();
      const qEl = document.createElement("div"); qEl.className = "wa-q"; qEl.textContent = q;
      const aEl = document.createElement("div"); aEl.className = "wa-a";
      cardBody.appendChild(qEl); cardBody.appendChild(aEl);
      scrollBody();
      qaHistory.push({ role: "user", content: q });
      runStream(
        { mode: "ask", text: askPageText, title: askTitle, url: askUrl, history: qaHistory.slice() },
        aEl,
        { render: "markdown", emptyText: "(no answer)", onDone: function (ans) { if (ans && ans.trim()) qaHistory.push({ role: "assistant", content: ans }); } }
      );
    }

    function showAskRow() { if (askRow) askRow.classList.add("show"); }
    function hideAskRow() { if (askRow) askRow.classList.remove("show"); }

    function copySummary() {
      const text = (cardBody.innerText || "").trim();
      if (!text) return;
      try { navigator.clipboard.writeText(text); } catch {}
      const btn = card.querySelector(".wa-copy");
      const old = btn.innerHTML;
      btn.textContent = "✓";
      setTimeout(function () { btn.innerHTML = old; }, 1200);
    }

    function askInSidePanel(e) {
      if (e) e.preventDefault();
      chrome.runtime.sendMessage({ type: "OPEN_SIDEPANEL_CHAT" }, function (res) {
        if (!res || !res.success) {
          if (!card.querySelector(".wa-toast")) {
            const toast = document.createElement("div");
            toast.className = "wa-toast";
            toast.textContent = "Open the WebAgent Labs side panel (toolbar icon) to keep chatting about this page.";
            cardBody.appendChild(toast);
          }
        }
      });
    }

    // Menu action: open the extension's side panel directly from the ball.
    function openSidebar() {
      chrome.runtime.sendMessage({ type: "OPEN_SIDEPANEL_CHAT" }, function (res) {
        if (!res || !res.success) {
          // Chrome needs a direct gesture it sometimes can't see through the
          // message hop — guide the user to the toolbar icon instead.
          openCard("WebAgent Labs");
          cardBody.textContent = "Click the WebAgent Labs icon in your browser toolbar to open the side panel.";
        }
      });
    }

    /* Tiny, dependency-free markdown → HTML (bold, bullets, headings, paragraphs). */
    function renderMarkdown(src) {
      const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const lines = src.replace(/\r/g, "").split("\n");
      let html = "", inList = false;
      const inline = (s) => esc(s)
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
      for (let raw of lines) {
        const line = raw.trim();
        const bullet = line.match(/^(?:[-*•]|\d+\.)\s+(.*)$/);
        const head = line.match(/^#{1,6}\s+(.*)$/);
        if (bullet) {
          if (!inList) { html += "<ul>"; inList = true; }
          html += "<li>" + inline(bullet[1]) + "</li>";
          continue;
        }
        if (inList) { html += "</ul>"; inList = false; }
        if (head) { html += "<h4>" + inline(head[1]) + "</h4>"; }
        else if (line) { html += "<p>" + inline(line) + "</p>"; }
      }
      if (inList) html += "</ul>";
      return html;
    }

    function trim(s, n) { return s.length > n ? s.slice(0, n - 1) + "…" : s; }

    /* ── Mount / unmount gated by the floatingAssistant setting ── */
    let mountedHost = null;
    const KEY_EVENTS = ["keydown", "keyup", "keypress"];
    function mount() {
      if (mountedHost || !document.documentElement) return;
      try {
        mountedHost = buildUI();
        window.__waAssistantMounted = true;
        KEY_EVENTS.forEach(function (t) { window.addEventListener(t, keyIsolationGuard, true); });
      } catch (e) { /* never break the page */ }
    }
    function unmount() {
      teardownPort();
      KEY_EVENTS.forEach(function (t) { window.removeEventListener(t, keyIsolationGuard, true); });
      if (mountedHost && mountedHost.parentNode) mountedHost.parentNode.removeChild(mountedHost);
      mountedHost = null; window.__waAssistantMounted = false;
    }

    // Visibility = global setting AND not hidden-on-this-site AND not hidden-this-session.
    let lastCfg = {};
    let lastHiddenSites = [];

    function sessionHidden() {
      try { return sessionStorage.getItem("__waHidden") === "1"; } catch (e) { return false; }
    }
    function siteHidden() {
      return Array.isArray(lastHiddenSites) && lastHiddenSites.some(function (h) {
        return WA_HOST === h || WA_HOST.endsWith("." + h);
      });
    }
    function syncMount() {
      const show = lastCfg.floatingAssistant !== false && !siteHidden() && !sessionHidden();
      if (show && !mountedHost) mount();
      else if (!show && mountedHost) unmount();
    }

    try {
      chrome.storage.local.get(["agentConfig", "waHiddenSites"], function (res) {
        lastCfg = (res && res.agentConfig) || {};
        lastHiddenSites = (res && res.waHiddenSites) || [];
        syncMount();
      });
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== "local") return;
        if (changes.agentConfig) lastCfg = changes.agentConfig.newValue || {};
        if (changes.waHiddenSites) lastHiddenSites = changes.waHiddenSites.newValue || [];
        if (changes["webwright.theme"]) {
          const t = changes["webwright.theme"].newValue;
          if (t === "light" || t === "dark") applyWidgetTheme(t);
        }
        if (changes.agentConfig || changes.waHiddenSites) syncMount();
      });
    } catch (e) {
      // storage unavailable for some reason — default to showing the ball
      mount();
    }
  })();

  console.log("[WebWright] Content script v2 loaded on:", window.location.href);
})();
