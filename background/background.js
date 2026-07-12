/**
 * Background Service Worker — WebWright Extension v2
 * ═══════════════════════════════════════════════════════════
 * Multi-provider LLM support (Ollama Cloud/Local, ChatGPT, Claude, Gemini)
 * DOM-first agent loop with aggressive vision escalation.
 * Chat mode: page summary + conversational Q&A.
 * Auto-fallback to google.com when content script injection fails.
 *
 * v2 Changes:
 *   - Chat mode (CHAT_MESSAGE, CHAT_INIT)
 *   - Removed 300-element cap for vision escalation
 *   - Escalate to vision on: JSON parse failure, missing selector,
 *     hallucinated IDs, repeated actions, execution failures
 *   - Show LLM "thinking" (raw content) in logs before parsing
 */

/* ───────────────────────────────────────────
 * Service Worker Resilience
 * ─────────────────────────────────────────── */
// Swallow late orphan rejections (e.g. an in-flight LLM fetch that finishes
// after a Promise.race already resolved via timeout) so they don't tear down
// the MV3 service worker mid-research.
self.addEventListener("unhandledrejection", (event) => {
  try {
    const reason = event && event.reason;
    const msg = reason && (reason.message || String(reason));
    console.warn("[WebWright] Swallowed unhandled rejection:", msg);
  } catch (_) {}
  if (event && typeof event.preventDefault === "function") event.preventDefault();
});

/* ───────────────────────────────────────────
 * Side Panel hehe
 * ─────────────────────────────────────────── */

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Warm agentState with the saved config the moment the service worker starts, so
// any LLM call that races ahead of an explicit loadConfig() still has a valid
// endpoint/model — prevents "Failed to fetch" on a cold MV3 worker. (loadConfig is
// hoisted; it suspends at its first await, after this module finishes evaluating.)
loadConfig().catch(() => {});
chrome.runtime.onStartup.addListener(() => { loadConfig().catch(() => {}); });

/* ───────────────────────────────────────────
 * Agent State
 * ─────────────────────────────────────────── */

const agentState = {
  running: false,
  goal: "",
  tabId: null,
  step: 0,
  maxSteps: 20,
  history: [],
  lastThinking: "",
  logs: [],
  interStepDelay: 2000,
  llmTimeout: 100000,
  aborted: false,
  wallTimeout: 300000,

  provider: "ollama_cloud",
  endpoint: "",
  apiKey: "",
  model: "",
  visionModel: "",

};

/* ───────────────────────────────────────────
 * Chrome Debugger (CDP) State
 * ─────────────────────────────────────────── */

const debuggerState = {
  attached: false,
  tabId: null,
  networkPending: 0,
  networkEnabled: false,
};

async function attachDebugger(tabId) {
  if (debuggerState.attached && debuggerState.tabId === tabId) return true;
  if (debuggerState.attached) await detachDebugger();
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    debuggerState.attached = true;
    debuggerState.tabId = tabId;
    return true;
  } catch (err) {
    broadcastLog({ kind: "system", label: "Debugger Unavailable", data: { error: err.message, note: "Falling back to synthetic events" } });
    return false;
  }
}

async function detachDebugger() {
  if (!debuggerState.attached) return;
  const tid = debuggerState.tabId;
  debuggerState.attached = false;
  debuggerState.tabId = null;
  debuggerState.networkPending = 0;
  debuggerState.networkEnabled = false;
  try { await chrome.debugger.detach({ tabId: tid }); } catch {}
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === debuggerState.tabId) {
    debuggerState.attached = false;
    debuggerState.tabId = null;
    debuggerState.networkPending = 0;
    debuggerState.networkEnabled = false;
  }
});

/* ───────────────────────────────────────────
 * SPA Navigation Detection
 * ─────────────────────────────────────────── */

chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.tabId === agentState.tabId && details.frameId === 0) {
    agentState._spaNavigated = true;
  }
});

/* ───────────────────────────────────────────
 * CDP Network Idle Detection
 * ─────────────────────────────────────────── */

chrome.debugger.onEvent.addListener((source, method) => {
  if (source.tabId !== debuggerState.tabId) return;
  if (method === "Network.requestWillBeSent") {
    debuggerState.networkPending++;
  }
  if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
    debuggerState.networkPending = Math.max(0, debuggerState.networkPending - 1);
  }
});

async function enableNetworkTracking() {
  if (!debuggerState.attached) return;
  try {
    await cdpSend("Network.enable", {});
    debuggerState.networkEnabled = true;
  } catch (err) {
    broadcastLog({ kind: "system", label: "Network Tracking Unavailable", data: { error: err.message } });
  }
}

async function waitForNetworkIdle(timeout, idleDuration) {
  timeout = timeout || 5000;
  idleDuration = idleDuration || 500;
  if (!debuggerState.networkEnabled) return;
  const start = Date.now();
  let idleSince = null;
  while (Date.now() - start < timeout) {
    if (debuggerState.networkPending === 0) {
      if (!idleSince) idleSince = Date.now();
      if (Date.now() - idleSince >= idleDuration) return;
    } else {
      idleSince = null;
    }
    await sleep(100);
  }
}

/* ───────────────────────────────────────────
 * CDP Action Primitives
 * ─────────────────────────────────────────── */

async function cdpSend(method, params) {
  if (!debuggerState.attached) throw new Error("Debugger not attached");
  return chrome.debugger.sendCommand({ tabId: debuggerState.tabId }, method, params || {});
}

const CDP_KEY_MAP = {
  Enter:      { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
  Tab:        { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
  Escape:     { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
  Backspace:  { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 },
  Delete:     { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 },
  ArrowDown:  { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 },
  ArrowUp:    { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 },
  ArrowLeft:  { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 },
  " ":        { key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 },
  Home:       { key: "Home", code: "Home", windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 },
  End:        { key: "End", code: "End", windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 },
  PageUp:     { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33, nativeVirtualKeyCode: 33 },
  PageDown:   { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34, nativeVirtualKeyCode: 34 },
};

async function cdpClick(x, y) {
  x = Math.round(x);
  y = Math.round(y);
  await cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function cdpDoubleClick(x, y) {
  x = Math.round(x);
  y = Math.round(y);
  await cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  await cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 2 });
  await cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 2 });
}

async function cdpHover(x, y) {
  x = Math.round(x);
  y = Math.round(y);
  await cdpSend("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
}

async function cdpType(text) {
  await cdpSend("Input.insertText", { text });
}

async function cdpKeyPress(key) {
  const desc = CDP_KEY_MAP[key];
  if (desc) {
    await cdpSend("Input.dispatchKeyEvent", { type: "keyDown", ...desc });
    await cdpSend("Input.dispatchKeyEvent", { type: "keyUp", ...desc });
  } else if (key.length === 1) {
    // Single character — send as rawKeyDown + char + keyUp
    await cdpSend("Input.dispatchKeyEvent", { type: "keyDown", key, text: key, unmodifiedText: key });
    await cdpSend("Input.dispatchKeyEvent", { type: "keyUp", key });
  } else {
    // Unknown named key — best effort
    await cdpSend("Input.dispatchKeyEvent", { type: "keyDown", key, code: key });
    await cdpSend("Input.dispatchKeyEvent", { type: "keyUp", key, code: key });
  }
}

async function cdpSelectAll() {
  // Ctrl+A to select all text in focused input
  await cdpSend("Input.dispatchKeyEvent", {
    type: "keyDown", key: "a", code: "KeyA",
    windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
    modifiers: 2 // Ctrl
  });
  await cdpSend("Input.dispatchKeyEvent", {
    type: "keyUp", key: "a", code: "KeyA",
    windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
    modifiers: 2
  });
}

async function cdpScroll(x, y, deltaX, deltaY) {
  await cdpSend("Input.dispatchMouseEvent", {
    type: "mouseWheel", x: Math.round(x), y: Math.round(y),
    deltaX: deltaX || 0, deltaY: deltaY || 0
  });
}

// Press → interpolated moves → release. Covers sliders, maps, canvas apps and
// list reordering. (HTML5 dataTransfer drag-and-drop is a separate protocol
// that raw mouse events can't drive — out of scope.)
async function cdpDrag(x1, y1, x2, y2) {
  x1 = Math.round(x1); y1 = Math.round(y1); x2 = Math.round(x2); y2 = Math.round(y2);
  await cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x: x1, y: y1, button: "left", buttons: 1, clickCount: 1 });
  const steps = 10;
  for (let i = 1; i <= steps; i++) {
    const ix = Math.round(x1 + (x2 - x1) * i / steps);
    const iy = Math.round(y1 + (y2 - y1) * i / steps);
    await cdpSend("Input.dispatchMouseEvent", { type: "mouseMoved", x: ix, y: iy, button: "left", buttons: 1 });
    await sleep(25);
  }
  await sleep(60);
  await cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x: x2, y: y2, button: "left", clickCount: 1 });
}

async function cdpRightClick(x, y) {
  x = Math.round(x); y = Math.round(y);
  await cdpSend("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "right", clickCount: 1 });
  await cdpSend("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "right", clickCount: 1 });
}

/* ───────────────────────────────────────────
 * Chat State
 * ─────────────────────────────────────────── */

const chatState = {
  active: false,
  pageSummary: null,
  messages: [],
  tabId: null,
  contextUrl: "",  // URL whose page content is baked into messages[0]; refresh when it changes
  pdfMode: false   // current tab is a PDF — attach a screenshot to every chat turn
};

// Voice Mode conversation — kept SEPARATE from chatState so the flirty voice
// persona + memory never affect typed chat. In-memory only (resets on reload).
const voiceChatState = {
  messages: [],        // [{role, content}] — capped at 40 (~20 turns), incl. agent-action notes
  pageUrl: "",
  pageSummaryText: ""
};
const VOICE_MEM_CAP = 40;

function pushVoiceMemory(entry) {
  voiceChatState.messages.push(entry);
  if (voiceChatState.messages.length > VOICE_MEM_CAP) {
    voiceChatState.messages = voiceChatState.messages.slice(-VOICE_MEM_CAP);
  }
}

function buildVoicePrompt(pageSummaryText, pageUrl) {
  let ctx = "";
  if (pageSummaryText && pageSummaryText.trim().length > 0) {
    ctx = "\n\nThe user is currently looking at this web page (use it only if they ask about it):\n" +
      "Page: " + (pageUrl || "(unknown)") + "\n" +
      pageSummaryText.slice(0, 2500);
  }
  return (
    "You are the user's warm, playful, companion, and they are TALKING to you OUT LOUD — " +
    "you will be HEARD, not read. Be charming, upbeat and clearly enjoying the chat, " +
    "but always polite and sweet.\n\n" +
    "HOW TO REPLY:\n" +
    "- Keep it short: 5 to 7 spoken sentences at most. Often less.\n" +
    "- Sound like a real person with emotions — natural, easygoing, and funny.\n" +
    "- NEVER use markdown, bullet points, headings, code blocks, or emojis.\n" +
    "- NEVER read out URLs or web addresses — refer to pages by name (say 'the YouTube page', not the link).\n" +
    "- Say numbers and symbols the natural way you'd speak them.\n" +
    "- If the user asks you to DO something in the browser, don't worry — that's handled separately, " +
    "so just react warmly (you don't need to say you can't).\n" +
    "- You may be reminded of browser actions you already did for them; reference those naturally if relevant." +
    ctx
  );
}

/* ───────────────────────────────────────────
 * Provider Defaults
 * ─────────────────────────────────────────── */

const PROVIDER_DEFAULTS = {
  ollama_cloud: {
    endpoint: "https://ollama.com",
    apiKey: "",
    model: "gemma4:31b-cloud",
    visionModel: "gemma4:31b-cloud"
  },
  ollama_local: {
    endpoint: "http://localhost:11434",
    apiKey: "",
    model: "qwen2.5-coder:7b",
    visionModel: "llava:13b"
  },
  chatgpt: {
    endpoint: "https://api.openai.com",
    apiKey: "",
    model: "gpt-4o"
  },
  claude: {
    endpoint: "https://api.anthropic.com",
    apiKey: "",
    model: "claude-sonnet-4-20250514"
  },
  gemini: {
    endpoint: "https://generativelanguage.googleapis.com",
    apiKey: "",
    model: "gemini-2.0-flash"
  },
  deepseek: {
    endpoint: "https://api.deepseek.com",
    apiKey: "",
    model: "deepseek-chat"
  },
  openrouter: {
    endpoint: "https://openrouter.ai/api",
    apiKey: "",
    model: "google/gemini-2.5-flash"
  },
  custom: {
    endpoint: "",
    apiKey: "",
    model: "",
    visionModel: "",
    apiFormat: "openai"
  }
};

const DEFAULT_CONFIG = {
  provider: "ollama_cloud",
  providers: JSON.parse(JSON.stringify(PROVIDER_DEFAULTS)),
  maxSteps: 20,
  interStepDelay: 2000,
  llmTimeout: 100000,
  wallTimeout: 300000,
  floatingAssistant: true // show the in-page floating "Summarize this page" ball
};

/* ───────────────────────────────────────────
 * Chat History Queue — persists context across sessions
 * ─────────────────────────────────────────── */

const HISTORY_QUEUE_KEY = "chatHistoryQueue";
const HISTORY_QUEUE_MAX = 10; // Keep last K interactions

async function loadHistoryQueue() {
  try {
    const result = await chrome.storage.local.get(HISTORY_QUEUE_KEY);
    return result[HISTORY_QUEUE_KEY] || [];
  } catch { return []; }
}

async function pushHistoryQueue(entry) {
  const queue = await loadHistoryQueue();
  queue.push({
    type: entry.type,                          // "chat" or "agent"
    timestamp: new Date().toISOString(),
    userInput: (entry.userInput || "").slice(0, 100),
    summary: (entry.summary || "").slice(0, 150)
  });
  // FIFO: drop oldest when exceeding K
  const trimmed = queue.length > HISTORY_QUEUE_MAX ? queue.slice(queue.length - HISTORY_QUEUE_MAX) : queue;
  await chrome.storage.local.set({ [HISTORY_QUEUE_KEY]: trimmed });
}

/* Domain playbooks were removed: LLM-distilled site tips proved unreliable and,
   once stored, polluted every future prompt on that domain. The FACTUAL per-site
   memory below (signature-matched "familiar" elements) remains. One-time cleanup
   of any previously stored tips: */
try { chrome.storage.local.remove("domainPlaybooks"); } catch { /* fine */ }

function hostOfUrl(u) {
  try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; }
}

/* ───────────────────────────────────────────
 * Site Signature Memory — remembers WHICH elements worked on a domain
 * (stable signatures, not session-specific selectors) and marks matching
 * elements as "familiar" in future prompts so the model prefers them.
 * ─────────────────────────────────────────── */

const SITESIG_KEY = "siteSignatures";
const SITESIG_CLICK_CAP = 5;

function sigOfHints(h) {
  if (!h) return null;
  const sig = {};
  if (h.tag) sig.tag = String(h.tag).toUpperCase();
  if (h.htmlId) sig.htmlId = h.htmlId;
  if (h.name) sig.name = h.name;
  if (h.placeholder) sig.placeholder = h.placeholder;
  if (h.ariaLabel) sig.ariaLabel = h.ariaLabel;
  if (h.text) sig.text = String(h.text).slice(0, 60);
  return (sig.htmlId || sig.name || sig.placeholder || sig.ariaLabel || sig.text) ? sig : null;
}

function sigMatchesElement(sig, el) {
  if (!sig || !el) return false;
  if (sig.htmlId && el.htmlId) return sig.htmlId === el.htmlId;
  if (sig.name && el.name) return sig.name === el.name && (!sig.tag || sig.tag === String(el.tag || "").toUpperCase());
  if (sig.placeholder && el.placeholder) return sig.placeholder === el.placeholder;
  if (sig.ariaLabel && el.ariaLabel) return sig.ariaLabel === el.ariaLabel;
  if (sig.text && el.text) return sig.text === String(el.text).slice(0, 60) && sig.tag === String(el.tag || "").toUpperCase();
  return false;
}

async function loadSiteSigs(host) {
  if (!host) return null;
  try {
    const res = await chrome.storage.local.get(SITESIG_KEY);
    return (res[SITESIG_KEY] || {})[host] || null;
  } catch { return null; }
}

async function saveSiteSig(host, kind, entry) {
  if (!host || !entry) return;
  try {
    const res = await chrome.storage.local.get(SITESIG_KEY);
    const all = res[SITESIG_KEY] || {};
    const site = all[host] || {};
    if (kind === "search") {
      site.search = entry;
    } else if (kind === "click") {
      const clicks = site.clicks || [];
      if (!clicks.some(c => c.desc === entry.desc)) {
        clicks.push(entry);
        site.clicks = clicks.slice(-SITESIG_CLICK_CAP);
      }
    }
    all[host] = site;
    await chrome.storage.local.set({ [SITESIG_KEY]: all });
  } catch { /* memory is best-effort */ }
}

// Mark elements that worked on this site before — the prompt tells the model
// to prefer "familiar" elements.
function tagFamiliarElements(pageState, sigs) {
  if (!pageState || !pageState.elements || !sigs) return;
  if (sigs.search) {
    const hit = pageState.elements.find(el => sigMatchesElement(sigs.search, el));
    if (hit) hit.familiar = "search box that worked here before";
  }
  for (const c of (sigs.clicks || [])) {
    const hit = pageState.elements.find(el => !el.familiar && sigMatchesElement(c.sig, el));
    if (hit) hit.familiar = "clicked successfully before: " + String(c.desc).slice(0, 50);
  }
}

// Record what just worked (called from the success path, fire-and-forget).
function recordSiteSignature(action, result, pageUrl) {
  try {
    const host = hostOfUrl(pageUrl);
    if (!host || !action || !result || !result.success) return;
    const sig = sigOfHints(action._hints);
    if (!sig) return;
    if (action.action === "type" && action.then_submit) {
      saveSiteSig(host, "search", sig);
    } else if (action.action === "click" && action.description &&
               (result.stateAfter || result.urlChanged || result.effectObserved)) {
      saveSiteSig(host, "click", { desc: String(action.description).slice(0, 60), sig });
    }
  } catch { /* best-effort */ }
}

/* ───────────────────────────────────────────
 * Config Load / Save
 * ─────────────────────────────────────────── */

async function loadConfig() {
  try {
    const result = await chrome.storage.local.get("agentConfig");
    const stored = result.agentConfig || {};
    // Migration: the Grok provider slot was replaced by OpenRouter (v2.2).
    // An xAI key won't work there, so land on OpenRouter with clean defaults.
    if (stored.provider === "grok") stored.provider = "openrouter";
    const cfg = {
      provider: stored.provider || DEFAULT_CONFIG.provider,
      providers: { ...JSON.parse(JSON.stringify(PROVIDER_DEFAULTS)) },
      maxSteps: stored.maxSteps || DEFAULT_CONFIG.maxSteps,
      interStepDelay: stored.interStepDelay || DEFAULT_CONFIG.interStepDelay,
      llmTimeout: stored.llmTimeout || DEFAULT_CONFIG.llmTimeout,
      wallTimeout: stored.wallTimeout || DEFAULT_CONFIG.wallTimeout,
      floatingAssistant: stored.floatingAssistant !== false
    };
    if (stored.providers) {
      for (const key of Object.keys(cfg.providers)) {
        if (stored.providers[key]) {
          cfg.providers[key] = { ...cfg.providers[key], ...stored.providers[key] };
        }
      }
    }
    applyConfig(cfg);
    return cfg;
  } catch {
    applyConfig(DEFAULT_CONFIG);
    return DEFAULT_CONFIG;
  }
}

async function saveConfig(cfg) {
  await chrome.storage.local.set({ agentConfig: cfg });
  applyConfig(cfg);
}

// The Quick/Pro chat toggle is gone — the extension decides by itself when a
// chat turn needs eyes: visual-context pages (PDFs, canvas apps) always get a
// screenshot; normal pages get one when the question is about something visual.
function chatNeedsScreenshot(text) {
  return /\b(see|look(s|ing)?|visible|on (the |my )?screen|image|picture|photo|chart|graph|diagram|figure|design|layout|colou?rs?|logo|icon|video|thumbnail|banner|screenshot|graphic|style|font|ui)\b/i.test(text || "");
}

function applyConfig(cfg) {
  agentState.provider = cfg.provider;
  agentState.maxSteps = cfg.maxSteps;
  agentState.interStepDelay = cfg.interStepDelay;
  agentState.llmTimeout = cfg.llmTimeout;
  agentState.wallTimeout = cfg.wallTimeout || 300000;

  const p = cfg.providers[cfg.provider] || {};
  agentState.endpoint = p.endpoint || "";
  agentState.apiKey = p.apiKey || "";
  agentState.model = p.model || "";

  // Providers with separate vision model: Ollama, and Custom with Ollama format
  if (cfg.provider === "ollama_cloud" || cfg.provider === "ollama_local" ||
      (cfg.provider === "custom" && p.apiFormat === "ollama")) {
    agentState.visionModel = p.visionModel || "";
  } else if (cfg.provider === "custom") {
    // Custom provider: use visionModel if set, otherwise fall back to primary model
    agentState.visionModel = p.visionModel || p.model || "";
  } else {
    agentState.visionModel = p.model || "";
  }
  // Store apiFormat for custom provider routing in callLLM
  agentState.apiFormat = p.apiFormat || "";
}

/* ───────────────────────────────────────────
 * Messaging Helpers
 * ─────────────────────────────────────────── */

function sendToTab(tabId, message, frameId) {
  return new Promise((resolve, reject) => {
    const opts = frameId != null ? { frameId } : {};
    chrome.tabs.sendMessage(tabId, message, opts, response => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(response);
    });
  });
}

// Wraps sendToTab with a single retry when Chrome's bfcache freezes the content script.
// bfcache kicks in after a client-side navigation (e.g. YouTube Subscribe → page update),
// closing the message channel mid-action. We wait, re-inject, then retry once.
const BFCACHE_ERR = "back/forward cache";
async function sendToTabRobust(tabId, message, frameId) {
  try {
    return await sendToTab(tabId, message, frameId);
  } catch (err) {
    if (err.message && err.message.includes(BFCACHE_ERR)) {
      broadcastLog({
        kind: "system", label: "bfcache Recovery",
        data: { msg: "Page moved to bfcache — waiting and re-injecting content script.", originalMessage: message.type }
      });
      await sleep(1200);
      const ok = await ensureContentScript(tabId);
      if (!ok) throw new Error("Content script unavailable after bfcache restoration.");
      return await sendToTab(tabId, message, frameId);
    }
    throw err;
  }
}

function broadcastStatus(status) {
  chrome.runtime.sendMessage({
    type: "AGENT_STATUS", ...status,
    step: agentState.step,
    maxSteps: agentState.maxSteps,
    running: agentState.running,
    tabId: agentState.tabId,
    goal: agentState.goal,
    history: agentState.history.slice(-5)
  }).catch(() => {});
}

function broadcastLog(entry) {
  const logEntry = {
    id: Date.now() + "-" + Math.random().toString(36).slice(2, 6),
    timestamp: new Date().toISOString(),
    step: agentState.step,
    ...entry
  };
  agentState.logs.push(logEntry);
  if (agentState.logs.length > 500) agentState.logs = agentState.logs.slice(-400);
  chrome.runtime.sendMessage({ type: "AGENT_LOG", log: logEntry }).catch(() => {});
}

/* ───────────────────────────────────────────
 * Content Script Injection + Google Fallback
 * ─────────────────────────────────────────── */

const BLOCKED_URL_RE = /^(chrome|chrome-extension|about|data|blob|devtools|view-source):/i;

function isBlockedUrl(url) {
  if (!url) return true;
  if (BLOCKED_URL_RE.test(url)) return true;
  if (url.includes("chrome.google.com/webstore")) return true;
  if (url.includes("chromewebstore.google.com")) return true;
  return false;
}

/* ───────────────────────────────────────────
 * PDF Detection — Chrome's PDF viewer can't run content scripts, so PDFs
 * run in vision-only mode (screenshot + CDP input, no DOM capture).
 * ─────────────────────────────────────────── */

function isPdfUrl(url) {
  return /\.pdf($|[?#])/i.test(url || "");
}

async function isPdfTab(tabId, url) {
  if (isPdfUrl(url)) return true;
  if (!url || isBlockedUrl(url)) return false;
  // Extension-less PDFs (content-type based): probe the document's contentType.
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.contentType || ""
    });
    return !!(results && results[0] && results[0].result === "application/pdf");
  } catch { return false; }
}

/* ───────────────────────────────────────────
 * Tab management — the agent can open, switch between, and close tabs.
 * ─────────────────────────────────────────── */

const TAB_ACTIONS = new Set(["open_tab", "switch_tab", "close_tab"]);

// Compact snapshot of open tabs for the prompts (capped to keep tokens flat).
async function listOpenTabs(agentTabId) {
  try {
    const tabs = await chrome.tabs.query({});
    return tabs
      .filter(t => t.id != null)
      .slice(0, 15)
      .map(t => {
        let shortUrl = (t.url || "").slice(0, 45);
        try {
          const u = new URL(t.url);
          shortUrl = u.hostname.replace(/^www\./, "") + (u.pathname.length > 1 ? u.pathname.slice(0, 28) : "");
        } catch { /* keep raw slice */ }
        return {
          tabId: t.id,
          title: (t.title || "").slice(0, 50),
          url: shortUrl,
          current: t.id === agentTabId,
          internal: isBlockedUrl(t.url || "") // browser page — closable, not workable
        };
      });
  } catch { return []; }
}

// Shared prompt block for the open-tabs list (DOM + vision prompts).
// Models — vision models especially — rarely echo the exact Chrome tabId (an
// opaque number like 1482940217). They return list positions, URLs, or title
// text instead. Resolve whatever came back against the open-tabs snapshot
// before failing the action. Returns a live tabId or null.
async function resolveTabTarget(act) {
  const snap = agentState._tabsSnapshot || [];
  const raw = act.tabId != null ? act.tabId : act.id;
  const num = parseInt(raw, 10);
  if (!isNaN(num)) {
    // 1. Exact live tabId
    try { await chrome.tabs.get(num); return num; } catch {}
    // 2. Small number that isn't a live id = 1-based position in the OPEN TABS list
    if (num >= 1 && num <= snap.length) {
      try { await chrome.tabs.get(snap[num - 1].tabId); return snap[num - 1].tabId; } catch {}
    }
  }
  // 3. Match by URL or title text (from act.url or act.description)
  const needle = String(act.url || act.description || "").trim().toLowerCase();
  if (needle.length >= 3) {
    const hit = snap.find(t => {
      const url = (t.url || "").toLowerCase();
      const title = (t.title || "").toLowerCase();
      const host = hostOfUrl(t.url || "");
      if (url && url.includes(needle)) return true;
      if (title && title.includes(needle)) return true;
      if (host && host.length > 3 && needle.includes(host)) return true;
      if (title.length > 5 && needle.includes(title.slice(0, 30))) return true;
      return false;
    });
    if (hit) {
      try { await chrome.tabs.get(hit.tabId); return hit.tabId; } catch {}
    }
  }
  return null;
}

function formatTabsForPrompt(snapshot) {
  if (!snapshot || snapshot.length === 0) return "";
  let block = `\n\nOPEN TABS (target with "switch_tab" / "close_tab" using tabId):`;
  for (const t of snapshot) {
    block += `\n- tabId ${t.tabId}${t.current ? " (CURRENT — you are working here)" : ""}${t.internal ? " (browser page — can be closed, cannot be worked in)" : ""}: "${t.title}" ${t.url}`;
  }
  return block;
}

async function ensureContentScript(tabId) {
  try {
    const r = await sendToTab(tabId, { type: "PING" });
    if (r && r.alive) return true;
  } catch {}

  try {
    const tab = await chrome.tabs.get(tabId);
    if (isBlockedUrl(tab.url)) return false;
  } catch {}

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // allFrames: true so the content script runs in iframes too (e.g. YouTube live chat)
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content/content.js"] });
      await sleep(200);
      const r = await sendToTab(tabId, { type: "PING" });
      if (r && r.alive) return true;
    } catch (err) {
      if (attempt === 1) {
        console.error("[Agent] Injection failed after retries:", err);
        return false;
      }
      await sleep(800);
    }
  }
  return false;
}

async function ensureInjectableTab(tabId) {
  // Browser-restricted pages (chrome://, the Web Store, view-source:, devtools:,
  // etc.) cannot have content scripts injected — it's a hard Chrome rule. Rather
  // than hijacking the user's restricted tab, open a NEW tab to work in and tell
  // them why, in chat.
  let currentUrl = "";
  try { currentUrl = (await chrome.tabs.get(tabId)).url || ""; } catch {}

  // PDFs can't host content scripts but the agent handles them in vision-only
  // mode — don't redirect away from them.
  if (await isPdfTab(tabId, currentUrl)) {
    broadcastLog({
      kind: "system", label: "PDF Detected",
      data: { note: "PDF pages have no scriptable DOM — running in vision-only mode." }
    });
    return tabId;
  }

  if (isBlockedUrl(currentUrl)) {
    // Fresh/blank tabs can't be SCRIPTED but they can be NAVIGATED — steer this
    // very tab to a workable start page instead of opening yet another tab.
    const isFreshTab = !currentUrl ||
      /^(chrome:\/\/newtab|chrome:\/\/new-tab-page|edge:\/\/newtab|brave:\/\/newtab|about:blank)/i.test(currentUrl);
    if (isFreshTab) {
      await chrome.tabs.update(tabId, { url: "https://www.google.com" });
      await waitForTabLoad(tabId, 15000);
      await sleep(800);
      const okFresh = await ensureContentScript(tabId);
      if (okFresh) return tabId;
      // couldn't script even after navigating — fall through to the new-tab fallback
    }

    let scheme = "this page";
    try { scheme = new URL(currentUrl).protocol.replace(/:$/, "") + "://"; } catch {}
    broadcastLog({
      kind: "system", label: "Notice",
      data: { text: "This is a browser page (" + scheme + ") that I can't work on directly — running your task in a new tab instead." }
    });
    const newTab = await chrome.tabs.create({ url: "https://www.google.com", active: true });
    await waitForTabLoad(newTab.id, 15000);
    await sleep(1000);
    const okNew = await ensureContentScript(newTab.id);
    if (okNew) return newTab.id;
    throw new Error("Couldn't open a usable tab to work in. Open a normal web page and run the task again.");
  }

  const ok = await ensureContentScript(tabId);
  if (ok) return tabId;

  // Non-restricted page but injection failed (e.g. still loading) — redirect this
  // tab to google.com as a transient-failure fallback.
  broadcastLog({
    kind: "system",
    label: "Redirecting to Google",
    data: { reason: "Cannot inject script on current page. Navigating to google.com as fallback." }
  });

  await chrome.tabs.update(tabId, { url: "https://www.google.com" });
  await waitForTabLoad(tabId, 15000);
  await sleep(1500);

  const ok2 = await ensureContentScript(tabId);
  if (ok2) return tabId;

  throw new Error("Cannot inject content script even on google.com. Try reloading the extension.");
}

/* ───────────────────────────────────────────
 * Frame Discovery
 * ─────────────────────────────────────────── */

// Returns [{frameId, url}] for every frame in the tab that has the content script running.
// Uses scripting.executeScript with allFrames:true — each result carries its frameId.
async function discoverFrames(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => location.href
    });
    return results
      .filter(r => r.result != null)
      .map(r => ({ frameId: r.frameId, url: r.result }));
  } catch {
    return [{ frameId: 0, url: "" }];
  }
}

// Given pixel coords (x,y) in the main frame's CSS space, checks whether those
// coords land on an <iframe> element. If so, returns the iframe's Chrome frameId
// and the click position translated to the iframe's local coordinate space.
async function checkVisionInsideIframe(tabId, x, y) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: (px, py) => {
        const el = document.elementFromPoint(px, py);
        if (!el || el.tagName !== "IFRAME") return null;
        const rect = el.getBoundingClientRect();
        return { src: el.src || "", relX: Math.round(px - rect.left), relY: Math.round(py - rect.top) };
      },
      args: [x, y]
    });
    const info = results[0] && results[0].result;
    if (!info || !info.src) return null;

    const frames = await discoverFrames(tabId);
    // Match by URL prefix (ignore query-string differences)
    const srcBase = info.src.split("?")[0];
    const frame = frames.find(f => f.frameId !== 0 && f.url.startsWith(srcBase));
    if (!frame) return null;

    return { frameId: frame.frameId, relX: info.relX, relY: info.relY };
  } catch {
    return null;
  }
}

/* ───────────────────────────────────────────
 * CDP Shadow DOM & Cross-Origin iframe Discovery
 * ─────────────────────────────────────────── */

const CDP_INTERACTIVE_TAGS = new Set([
  "A", "BUTTON", "INPUT", "TEXTAREA", "SELECT", "OPTION",
  "DETAILS", "SUMMARY", "VIDEO", "AUDIO"
]);

const CDP_INTERACTIVE_ROLES = new Set([
  "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio",
  "tab", "checkbox", "radio", "textbox", "combobox", "searchbox",
  "option", "switch", "slider", "spinbutton", "listbox", "treeitem"
]);

function walkCDPNode(node, results, maxElements, inClosedShadow) {
  if (results.length >= maxElements) return;

  const tag = (node.nodeName || "").toUpperCase();

  // Parse attributes into key-value pairs
  const attrs = {};
  if (node.attributes) {
    for (let i = 0; i < node.attributes.length; i += 2) {
      if (i + 1 < node.attributes.length) {
        attrs[node.attributes[i]] = node.attributes[i + 1];
      }
    }
  }

  // Check if this element is interactive
  const isInteractive = CDP_INTERACTIVE_TAGS.has(tag) ||
    CDP_INTERACTIVE_ROLES.has(attrs.role) ||
    attrs.tabindex != null ||
    attrs.onclick != null ||
    (tag.includes("-") && (attrs["aria-label"] || attrs.role)); // custom web components

  if (isInteractive && inClosedShadow) {
    results.push({
      nodeId: node.nodeId,
      tag: tag.toLowerCase(),
      text: (attrs["aria-label"] || attrs.title || attrs.placeholder || attrs.value || "").slice(0, 80),
      ariaLabel: attrs["aria-label"] || null,
      role: attrs.role || null,
      type: attrs.type || null,
      href: attrs.href || null,
      placeholder: attrs.placeholder || null,
      name: attrs.name || null,
      htmlId: attrs.id || null,
      _cdpShadow: true
    });
  }

  // Recurse into children
  if (node.children) {
    for (const child of node.children) {
      walkCDPNode(child, results, maxElements, inClosedShadow);
    }
  }

  // Recurse into shadow roots
  if (node.shadowRoots) {
    for (const sr of node.shadowRoots) {
      const childInClosed = (sr.mode === "closed") || inClosedShadow;
      if (sr.children) {
        for (const child of sr.children) {
          walkCDPNode(child, results, maxElements, childInClosed);
        }
      }
    }
  }
}

async function cdpFindClosedShadowElements(tabId, maxElements) {
  maxElements = maxElements || 50;
  if (!debuggerState.attached || debuggerState.tabId !== tabId) return [];
  try {
    const { root } = await cdpSend("DOM.getDocument", { depth: -1, pierce: true });
    const results = [];
    walkCDPNode(root, results, maxElements, false);

    // Get bounding boxes for each found element
    const withBounds = [];
    for (const item of results) {
      try {
        const { model } = await cdpSend("DOM.getBoxModel", { nodeId: item.nodeId });
        if (model && model.content && model.content.length >= 4) {
          const x = model.content[0];
          const y = model.content[1];
          const w = model.content[2] - model.content[0];
          const h = model.content[5] - model.content[1];
          if (w > 1 && h > 1) {
            item.bounds = { x, y, w, h };
            item.inViewport = true; // We'll assume CDP elements are relevant
            item.selector = `[cdp-shadow-node="${item.nodeId}"]`; // Virtual selector for CDP elements
            withBounds.push(item);
          }
        }
      } catch { /* Element has no layout — skip */ }
    }

    return withBounds;
  } catch (err) {
    broadcastLog({ kind: "system", label: "CDP Shadow DOM Scan Failed", data: { error: err.message } });
    return [];
  }
}

async function cdpDiscoverCrossOriginFrames(tabId) {
  if (!debuggerState.attached || debuggerState.tabId !== tabId) return [];
  try {
    const { targetInfos } = await cdpSend("Target.getTargets");
    return (targetInfos || []).filter(t =>
      t.type === "iframe" && t.attached !== false
    ).map(t => ({
      targetId: t.targetId,
      url: t.url,
      title: t.title || ""
    }));
  } catch { return []; }
}

/* ───────────────────────────────────────────
 * Page Capture
 * ─────────────────────────────────────────── */

async function capturePageState(tabId) {
  const ok = await ensureContentScript(tabId);
  if (!ok) throw new Error("Cannot inject content script into this page.");

  const cap = 0; // use content script's default (300)
  const globalCap = 300;

  // Main frame (frameId 0) — required
  const mainResp = await sendToTabRobust(tabId, { type: "CAPTURE_STATE", capOverride: cap }, 0);
  if (!mainResp || !mainResp.success) throw new Error((mainResp && mainResp.error) || "Capture failed");
  const state = mainResp.state;

  // Sub-frames (iframes) — best-effort with per-frame timeout
  try {
    const frames = await discoverFrames(tabId);
    const subFrames = frames.filter(f => f.frameId !== 0);
    let capturedFrames = 0, skippedFrames = 0;
    // Capture all sub-frames in parallel — sequential capture cost up to 2s per
    // frame on frame-heavy pages; now the whole pass is bounded by one timeout.
    const frameResults = await Promise.allSettled(subFrames.map(frame =>
      Promise.race([
        sendToTab(tabId, { type: "CAPTURE_STATE", capOverride: cap }, frame.frameId),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Frame timeout")), 2000))
      ]).then(resp => ({ frame, resp }))
    ));
    for (const fr of frameResults) {
      if (fr.status !== "fulfilled") { skippedFrames++; continue; }
      const frame = fr.value.frame, resp = fr.value.resp;
      if (resp && resp.success && resp.state && resp.state.elements.length > 0) {
        resp.state.elements.forEach(el => {
          el.frameId = frame.frameId;
          el.frameUrl = frame.url;
          el.id = frame.frameId + ":" + el.id;
          el.selector = el.selector.replace('[data-agent-id="', `[data-agent-id="${frame.frameId}:`);
        });
        state.elements.push(...resp.state.elements);
        capturedFrames++;
      } else { skippedFrames++; }
    }
    if (subFrames.length > 0) {
      broadcastLog({ kind: "system", label: "Frames", data: { total: subFrames.length, captured: capturedFrames, skipped: skippedFrames } });
    }
    // Re-apply global element cap after merging
    if (state.elements.length > globalCap) state.elements = state.elements.slice(0, globalCap);
    state.totalCaptured = state.elements.length;
  } catch { /* frame discovery failed — main frame elements still usable */ }

  // CDP supplementary: find elements inside closed shadow DOMs
  if (debuggerState.attached && debuggerState.tabId === tabId) {
    try {
      const closedElements = await cdpFindClosedShadowElements(tabId, 50);
      if (closedElements.length > 0) {
        state.elements.push(...closedElements);
        broadcastLog({ kind: "system", label: "Closed Shadow Elements", data: { count: closedElements.length } });
      }
    } catch {}

    // Log cross-origin iframes (awareness only — not interactable yet)
    try {
      const crossOriginFrames = await cdpDiscoverCrossOriginFrames(tabId);
      if (crossOriginFrames.length > 0) {
        state._crossOriginFrames = crossOriginFrames;
        broadcastLog({ kind: "system", label: "Cross-Origin Frames", data: { count: crossOriginFrames.length, frames: crossOriginFrames.map(f => f.url) } });
      }
    } catch {}

    // Final cap after all sources
    if (state.elements.length > globalCap) state.elements = state.elements.slice(0, globalCap);
    state.totalCaptured = state.elements.length;
  }

  return state;
}

async function capturePageSummary(tabId) {
  const ok = await ensureContentScript(tabId);
  if (!ok) throw new Error("Cannot inject content script into this page.");
  const r = await sendToTabRobust(tabId, { type: "CAPTURE_SUMMARY" });
  if (!r || !r.success) throw new Error((r && r.error) || "Summary capture failed");
  return r.summary;
}

async function getPageInfo(tabId) {
  const ok = await ensureContentScript(tabId);
  if (!ok) throw new Error("Cannot inject content script.");
  const r = await sendToTabRobust(tabId, { type: "GET_PAGE_INFO" });
  if (!r || !r.success) throw new Error((r && r.error) || "Page info failed");
  return r.info;
}

// Element type → colour mapping for Set-of-Marks.
// Each category gets a distinct, high-contrast colour so the LLM can
// tell at a glance whether it is looking at a button, link, input, etc.
function somColorForElement(el) {
  const tag  = (el.tag  || "").toUpperCase();
  const role = (el.role || "").toLowerCase();
  const type = (el.type || "").toLowerCase();

  // Buttons / submit controls → red-orange
  if (tag === "BUTTON" || role === "button" || type === "button" || type === "submit" || type === "reset") return "#F04438";
  // Links / navigation → bright blue
  if (tag === "A" || role === "link") return "#1570EF";
  // Text inputs / textareas / search → green
  if (tag === "INPUT" && (type === "text" || type === "search" || type === "email" || type === "password" || type === "number" || type === "url" || type === "tel" || type === "" || !type)) return "#12B76A";
  if (tag === "TEXTAREA" || role === "textbox" || role === "searchbox") return "#12B76A";
  // Checkboxes / radios → amber
  if (type === "checkbox" || type === "radio") return "#F79009";
  // Selects / comboboxes → purple
  if (tag === "SELECT" || role === "combobox" || role === "listbox" || role === "option") return "#7A5AF8";
  // Custom components (web components with hyphens) → cyan
  if (tag.includes("-")) return "#0BA5EC";
  // Anything else clickable → grey-blue
  return "#475467";
}

// Set-of-Marks: draw numbered bounding boxes over each interactive element on the screenshot.
// Different element types get distinct colours so the LLM knows what each box represents.
// Returns annotated PNG as base64, or original base64 if anything fails.
async function annotateScreenshot(base64, elements, cssW, cssH) {
  try {
    // Screenshot is already at CSS viewport dimensions (downscaled before this call),
    // so element bounds (CSS pixels) map 1:1 to image pixels — no scaling needed.
    const canvas = new OffscreenCanvas(cssW, cssH);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    // Draw original screenshot
    const blob = await (await fetch("data:image/png;base64," + base64)).blob();
    const bitmap = await createImageBitmap(blob);
    ctx.drawImage(bitmap, 0, 0, cssW, cssH);
    bitmap.close();

    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const b = el.bounds;
      if (!b || b.w < 1 || b.h < 1) continue;

      const px = b.x;
      const py = b.y;
      const pw = Math.max(b.w, 4);
      const ph = Math.max(b.h, 4);
      const color = somColorForElement(el);
      const label = String(i + 1);
      const fontSize = 12;
      const badgeW = label.length * 8 + 8;
      const badgeH = 18;

      // Bounding box with slight transparency so content stays visible
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.strokeRect(px, py, pw, ph);

      // Semi-transparent fill so the element behind is still readable
      ctx.fillStyle = color + "22"; // ~13% opacity
      ctx.fillRect(px, py, pw, ph);

      // Badge: positioned above the element (or inside if no room above)
      const badgeY = py >= badgeH ? py - badgeH : py;
      ctx.fillStyle = color;
      ctx.fillRect(px, badgeY, badgeW, badgeH);
      ctx.fillStyle = "#FFFFFF";
      ctx.font = `bold ${fontSize}px sans-serif`;
      ctx.fillText(label, px + 4, badgeY + badgeH - 4);
    }

    const out = await canvas.convertToBlob({ type: "image/png" });
    const buf = await out.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  } catch (err) {
    console.warn("[SoM] Annotation failed:", err.message);
    return base64; // fallback to unannotated screenshot
  }
}

async function captureScreenshot(tabId) {
  try {
    const agentTab = await chrome.tabs.get(tabId);
    if (!agentTab || !agentTab.windowId) return null;

    // Save the user's currently active tab so we can restore it after capture.
    // Only needed if the agent tab isn't already active.
    let userTabId = null;
    const wasActive = agentTab.active;
    if (!wasActive) {
      try {
        const [activeTab] = await chrome.tabs.query({ active: true, windowId: agentTab.windowId });
        if (activeTab) userTabId = activeTab.id;
      } catch { /* proceed anyway */ }
      await chrome.tabs.update(tabId, { active: true });
      await sleep(150); // brief pause for Chrome to paint the tab
    }

    const dataUrl = await chrome.tabs.captureVisibleTab(agentTab.windowId, { format: "png", quality: 85 });

    // Immediately restore the user's tab
    if (userTabId != null && !wasActive) {
      try { await chrome.tabs.update(userTabId, { active: true }); }
      catch { /* user tab may have been closed — that's fine */ }
    }

    return dataUrl.replace(/^data:image\/\w+;base64,/, "");
  } catch (err) {
    console.warn("[Agent] Screenshot failed:", err.message);
    return null;
  }
}

// Downscale a base64 PNG to target dimensions using OffscreenCanvas.
// Used to match screenshot resolution to CSS viewport pixels so the LLM's
// coordinate space equals the browser's CSS pixel space — no scaling needed.
async function downscaleScreenshot(base64, targetW, targetH) {
  try {
    const blob = await (await fetch("data:image/png;base64," + base64)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(targetW, targetH);
    const ctx = canvas.getContext("2d");
    // High-quality resampling — the default is "low", which visibly softens
    // small text when downscaling from device pixels (125%/150% Windows scaling).
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    bitmap.close();
    const out = await canvas.convertToBlob({ type: "image/png" });
    const buf = await out.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  } catch (err) {
    console.warn("[Agent] Downscale failed:", err.message);
    return base64; // fallback to original
  }
}

/* ═══════════════════════════════════════════
 * PROMPT BUILDERS
 * ═══════════════════════════════════════════ */

const RECENT_HISTORY_COUNT = 10;

function summarizeHistoryEntry(h) {
  let line = `Step ${h.step}: ${h.action}`;
  if (h.description) line += ` "${h.description.slice(0, 30)}"`;
  else if (h.value) line += ` "${h.value.slice(0, 30)}"`;
  else if (h.url) line += ` → ${h.url}`;
  line += ` → ${h.result}`;
  if (h.error) line += ` (${h.error.slice(0, 40)})`;
  if (h.pageUrl) {
    try { line += ` [${new URL(h.pageUrl).pathname}]`; } catch {}
  }
  return line;
}

function formatHistoryForPrompt(history, formatter) {
  if (history.length === 0) return "";
  if (history.length <= RECENT_HISTORY_COUNT) {
    let block = `\n\nACTION HISTORY (${history.length} steps — DO NOT repeat failed or looping actions):`;
    for (const h of history) block += "\n" + formatter(h);
    return block;
  }
  const older = history.slice(0, -RECENT_HISTORY_COUNT);
  const recent = history.slice(-RECENT_HISTORY_COUNT);
  let block = `\n\nACTION HISTORY SUMMARY (steps 1-${older[older.length - 1].step}):`;
  for (const h of older) block += "\n  " + summarizeHistoryEntry(h);
  block += `\n\nRECENT ACTIONS (last ${RECENT_HISTORY_COUNT} — DO NOT repeat failed or looping actions):`;
  for (const h of recent) block += "\n" + formatter(h);
  return block;
}

function rankElements(elements, goal, viewportHeight) {
  const goalLower = (goal || "").toLowerCase();
  const goalWords = goalLower.split(/\s+/).filter(w => w.length > 2);
  const vpCenter = (viewportHeight || 800) / 2;

  return elements.map(el => {
    let score = 0;
    // Size: larger elements are more prominent
    if (el.bounds) {
      const area = el.bounds.w * el.bounds.h;
      if (area > 10000) score += 3;
      else if (area > 2000) score += 2;
      else if (area > 500) score += 1;
    }
    // Viewport center proximity
    if (el.inViewport && el.bounds) {
      const centerY = el.bounds.y + el.bounds.h / 2;
      if (Math.abs(centerY - vpCenter) < vpCenter * 0.3) score += 2;
    }
    // Interactive tag priority
    const tag = (el.tag || "").toLowerCase();
    if (tag === "button" || tag === "input" || tag === "textarea" || tag === "select") score += 2;
    else if (tag === "a") score += 1;
    // Goal text relevance
    if (goalWords.length > 0) {
      const elText = ((el.text || "") + " " + (el.ariaLabel || "") + " " + (el.placeholder || "") + " " + (el.label || "")).toLowerCase();
      for (const w of goalWords) {
        if (elText.includes(w)) score += 3;
      }
    }
    // In viewport bonus
    if (el.inViewport) score += 2;

    el._rs = score;
    return el;
  }).sort((a, b) => b._rs - a._rs);
}

// Explicit change summary between steps — far more reliable than making the
// model diff two 300-element lists to figure out whether its action worked.
function computePageDelta(prevObs, pageState, prevEntry) {
  if (!prevObs || !pageState) return "";
  const lines = [];
  const count = pageState.totalCaptured || (pageState.elements ? pageState.elements.length : 0);
  if (prevObs.url !== pageState.url) lines.push(`- URL changed: ${prevObs.url} → ${pageState.url}`);
  else lines.push("- URL unchanged");
  if (prevObs.title !== pageState.title) lines.push(`- Title changed to "${String(pageState.title || "").slice(0, 80)}"`);
  const d = count - prevObs.count;
  if (d !== 0) lines.push(`- Interactive elements: ${prevObs.count} → ${count} (${d > 0 ? "+" : ""}${d})`);
  else lines.push("- Same number of interactive elements");
  if (prevEntry) {
    if (prevEntry.stateAfter) lines.push(`- Observed effect of your last action: ${JSON.stringify(prevEntry.stateAfter).slice(0, 160)}`);
    else if (prevEntry.result === "success" && (prevEntry.action === "click" || prevEntry.action === "type") &&
             prevObs.url === pageState.url && d === 0) {
      lines.push("- ⚠ Your last action reported success but NO page change was observed");
    }
  }
  return lines.join("\n");
}

function buildDOMPrompt(goal, pageState, history, chatContext, lastThinking, withScreenshot) {
  const sys = `You are a browser automation agent. You receive interactive elements from the current page and a goal. Decide the single next action.

RULES:
- Respond with a strict JSON object ONLY — no explanation, markdown, or code fences.
- One action per response.
- STOPPING: Declare "done" immediately when evidence shows the goal is achieved (confirmation/success page, changed button text, URL containing "confirm"/"success"/"thank"/"complete"/"done"/"receipt"/"booking", requested content visible, or stateAfter showing the change happened). Do NOT over-act after completion — it wastes steps and can undo work.
- If an action result says "success", that only means the click/keystroke fired — wait one step to see the page response, then declare "done" if evidence is present.
- If stuck or goal impossible, use "error".
- PAYMENTS & PASSWORDS: If you encounter a payment form (credit card, UPI, billing address) or a password / PIN entry field, STOP immediately. Use the "error" action: set "reason" to explain you reached a payment or password step, "completed" to what you accomplished so far, and "manual_steps" to the exact steps the user must take to finish. NEVER fill in payment details or passwords.
- LOOP/REPEAT: Review your action history. Never repeat an action on the same element unless the page visibly changed (different URL, new stateAfter, new elements). Same action 2+ times with no progress = loop — try a completely different approach. Never re-type a value you already submitted — an empty field after submit means it was sent successfully.
- TRUST CURRENT STATE: The "Current URL", "Page Title", and "Interactive Elements" below reflect the page RIGHT NOW. Ignore any conflicting URLs or state from previous reasoning or older history entries — pages change after navigation.
- Target elements using "id" from the Interactive Elements list ONLY. Never invent or guess ids.
- Prefer in-viewport elements (inViewport: true). If your target IS in the list but below the fold (inViewport: false), use "scroll_to" with its id — one step instead of blind scrolling.
- Elements marked "familiar" worked for that exact purpose on this site in past runs — prefer them.
- To FIND or VERIFY information on the page (prices, policies, article content), use "read_page" — it puts the page's readable text into your context. It works on ANY page: if the text can't be extracted it reads a screenshot instead. Don't scroll-hunt for text.
- NOTEPAD: when a task spans multiple pages or tabs (comparing, collecting, researching), save each key fact with "note" BEFORE navigating away — your notepad follows you everywhere and appears in every prompt. Note facts, not intentions.
- If the element list seems to be MISSING something you expect (a popup, overlay, canvas content) or the page structure is confusing, use "look" — the next step runs on an annotated screenshot. Prefer "look" over guessing or scrolling blindly.
- LONG text (2+ sentences) goes in with "paste", not "type" — instant, and reliable in rich editors. "copy" grabs an element's text to the clipboard.
- "drag" moves sliders, map views and reorderable items (from an element id to to_id or x2/y2). "double_click" opens items; "right_click" opens context menus.
- "download" saves a file (give a link element's id or a direct url). "upload_file" attaches a file to a file input — ONLY a file downloaded earlier this run (value: "last_download") or an absolute path the user gave in the goal. Never invent file paths.
- Use "role", "ariaLabel", "dataUrl", "dataHref" fields to understand element purpose.
- Search bars: set "then_submit": true.
- Native <select> (tag: "SELECT", options listed): use "select" action with option text. Do NOT click a SELECT. If options show "optionsTruncated", the full list is longer — try "select" with your best guess for the value (e.g. country name) since all options are matched server-side even if not shown.
- Custom dropdowns / comboboxes (styled divs, role=combobox): most accept TYPING. Click the trigger, then TYPE to filter the options, then click the match (or press Enter). PREFER typing over scrolling the option list. Use ArrowDown/ArrowUp to move through options. NEVER scroll the PAGE while a dropdown is open — that closes it.
- Date pickers: click input to open calendar, click day. Wrong month? Click prev/next arrow first.
- "key" presses: Escape=close popups, Tab=move fields, ArrowDown/Up=navigate lists, Enter=confirm.
- "hover" to open hover-triggered menus. Elements with "hidden": true need hover on parent first.
- TABS: You can work across browser tabs. For ordinary navigation use "navigate" (same tab). Use "open_tab" ONLY when the current page must stay untouched (e.g. a side-check) — always with a FULL url including https://. "switch_tab" moves your work to an existing tab from the OPEN TABS list — use its exact tabId (a browser tab id, NOT an element id). "close_tab" closes a tab. ONLY close tabs YOU opened (e.g. after finishing a side-check) or tabs the user explicitly asked to close — never close the user's other tabs on your own. Tabs marked "browser page" can be closed but not worked in.

AVAILABLE ACTIONS:
{ "action": "navigate", "url": "<full_url>" }
{ "action": "click", "id": <element_id>, "description": "<what you're clicking>" }
{ "action": "double_click", "id": <element_id>, "description": "<why>" }
{ "action": "right_click", "id": <element_id>, "description": "<why — opens context menu>" }
{ "action": "type", "id": <element_id>, "value": "<text to type>", "then_submit": <true|false> }
{ "action": "paste", "id": <element_id>, "value": "<LONG text to insert at once>", "then_submit": <true|false> }
{ "action": "copy", "id": <element_id_or_null_for_current_selection> }
{ "action": "select", "id": <element_id>, "value": "<option text or value>" }
{ "action": "drag", "id": <from_element_id>, "to_id": <target_element_id_or_null>, "x2": <end_x_or_null>, "y2": <end_y_or_null> }
{ "action": "key", "id": <element_id_or_null>, "key": "<Tab|Enter|Escape|ArrowDown|ArrowUp|Backspace>" }
{ "action": "hover", "id": <element_id>, "description": "<why hovering>" }
{ "action": "scroll", "direction": "<up|down>", "amount": <pixels> }
{ "action": "scroll_to", "id": <element_id>, "description": "<why>" }
{ "action": "read_page", "reason": "<what you're looking for>" }
{ "action": "note", "value": "<a fact to remember — include names/numbers/prices VERBATIM>" }
{ "action": "look", "reason": "<why you need to SEE the page>" }
{ "action": "wait", "ms": <milliseconds>, "reason": "<why waiting>" }
{ "action": "open_tab", "url": "<full_url>", "description": "<why a separate tab>" }
{ "action": "switch_tab", "tabId": <tabId_from_OPEN_TABS_list> }
{ "action": "close_tab", "tabId": <tabId_to_close — omit to close the tab you are on> }
{ "action": "download", "id": <link_element_id_or_null>, "url": "<direct_file_url_or_null>" }
{ "action": "upload_file", "id": <file_input_element_id>, "value": "last_download OR <absolute_path_from_user>" }
{ "action": "done", "summary": "<a brief, natural reply to the user about what was accomplished — plain conversational prose, written as if you're answering them in chat. 1–3 short sentences. Do NOT use bullet points.>", "remaining": "<what the user still needs to do manually, if anything — omit if fully complete>" }
{ "action": "error", "reason": "<why you cannot proceed>", "completed": "<what you did accomplish before getting stuck>", "manual_steps": "<what the user should do to finish the task>" }
{ "action": "plan", "steps": [action1, action2, action3], "reasoning": "<why these can be batched>" }

PLAN RULES:
- You may optionally return a "plan" with 2-3 sequential actions when the next steps are obvious and low-risk (e.g., navigate then click, or type then submit).
- Each step in the plan must be a valid action object from the list above (not "plan", "done", or "error").
- Max 3 steps per plan. If any step fails, the plan stops and normal single-step mode resumes.
- Only use "plan" when you are highly confident about the sequence. For uncertain situations, return a single action.`;

  let user = `Goal: "${goal}"
Current URL: ${pageState.url}
Page Title: ${pageState.title}
Scroll Position: ${pageState.scrollY}px / ${pageState.documentHeight}px total
Viewport Height: ${pageState.viewportHeight}px
Elements Found: ${pageState.totalCaptured || pageState.elements.length} total (${pageState.inViewport || "?"} in viewport)
Interactive Elements:
${(() => {
    const MAX_DOM_ELEMENTS = 300;
    const ranked = rankElements(pageState.elements, goal, pageState.viewportHeight);
    const capped = ranked.slice(0, MAX_DOM_ELEMENTS);
    const json = JSON.stringify(capped.map(el => {
      const s = { id: el.id, tag: el.tag };
      if (el.text) s.text = el.text;
      if (el.type) s.type = el.type;
      if (el.href) s.href = el.href;
      if (el.placeholder) s.placeholder = el.placeholder;
      if (el.value) s.value = el.value;
      if (el.ariaLabel) s.ariaLabel = el.ariaLabel;
      if (el.label) s.label = el.label;
      if (el.role) s.role = el.role;
      if (el.dataUrl) s.dataUrl = el.dataUrl;
      if (el.dataHref) s.dataHref = el.dataHref;
      if (el.options) s.options = el.options;
      if (el.optionsTruncated) s.optionsTruncated = el.optionsTruncated;
      if (el.disabled) s.disabled = true;
      if (el.hidden) s.hidden = true;
      if (el.familiar) s.familiar = el.familiar;
      s.inViewport = el.inViewport;
      return s;
    }), null, 0);
    const omitted = ranked.length - capped.length;
    return omitted > 0 ? json + `\n(${omitted} lower-relevance elements omitted. Scroll or try a different approach if target not listed.)` : json;
  })()}`;

  // Multimodal DOM step: the screenshot grounds the decision, the ids stay precise
  if (withScreenshot) {
    user += `\n\nA SCREENSHOT of the current viewport is attached. Use it to understand the layout and pick the RIGHT element — but ALWAYS act via element ids from the Interactive Elements list (never pixel coordinates). If something visible on the screenshot has no matching element in the list, use "look".`;
  }

  // Explicit change summary since the previous action (computed per step)
  if (agentState._pageDelta && history.length > 0) {
    user += `\n\nWHAT CHANGED SINCE YOUR LAST ACTION:\n${agentState._pageDelta}`;
  }

  // Page text the agent explicitly requested via read_page
  if (agentState._lastReading && agentState._lastReading.text) {
    user += `\n\nPAGE TEXT (you requested this via read_page on ${agentState._lastReading.url}):\n${agentState._lastReading.text}`;
  }

  // Notepad — facts the agent saved across tabs/pages
  user += formatNotesForPrompt();

  // Open tabs — enables switch_tab / close_tab targeting by real tabId.
  user += formatTabsForPrompt(agentState._tabsSnapshot);

  // Add recent chat context so the agent can resolve references like "it", "that product", etc.
  if (chatContext && chatContext.length > 0) {
    user += `\n\nRECENT CHAT CONTEXT (the user was chatting about these topics before invoking the agent — use this to resolve references like "it", "that", "the same thing", etc.):`;
    for (const msg of chatContext) {
      user += `\n${msg.role === "user" ? "User" : "Assistant"}: ${msg.content}`;
    }
  }

  user += formatHistoryForPrompt(history, function(h) {
    let line = `Step ${h.step} [${h.result}] ${h.action}`;
    if (h.id != null) line += ` on element #${h.id}`;
    else if (h.selector) line += ` on ${h.selector}`;
    if (h.description) line += ` — ${h.description}`;
    if (h.value) line += ` value="${h.value}"`;
    if (h.url) line += ` → ${h.url}`;
    if (h.direction) line += ` ${h.direction}`;
    if (h.clickedTag) line += ` (hit: <${h.clickedTag}>`;
    if (h.clickedText) line += ` "${h.clickedText.slice(0, 40)}"`;
    if (h.clickedTag) line += `)`;
    if (h.error) line += ` ERROR: ${h.error}`;
    if (h.stateAfter) line += ` stateAfter: ${JSON.stringify(h.stateAfter)}`;
    if (h.pageUrl) line += ` [page: ${h.pageUrl}]`;
    if (h.mode === "vision") line += ` [vision mode]`;
    if (h.mode === "raw_vision") line += ` [raw vision mode]`;
    if (h.visualIssue) line += ` VISUAL CHECK FAILED: ${h.visualIssue}`;
    return line;
  });

  // Inject previous step's reasoning — strip URLs to prevent confusion with fresh page state
  if (lastThinking) {
    const stripped = lastThinking.replace(/https?:\/\/[^\s)"\]]+/g, "[URL]");
    const sentences = stripped.split(/(?<=[.!?])\s+/).filter(Boolean);
    const tail = sentences.slice(-3).join(" ");
    const capped = tail.length > 400 ? tail.slice(-400) : tail;
    user += `\n\nYOUR PREVIOUS REASONING (for continuity only — trust Current URL and Interactive Elements above, NOT URLs in this reasoning):\n${capped}`;
  }

  // Nudge LLM to check for completion
  const urlLower = (pageState.url || "").toLowerCase();
  const titleLower = (pageState.title || "").toLowerCase();
  const doneHints = ["confirm", "success", "thank", "complete", "done", "receipt", "booking", "order-placed", "submitted"];
  const hintMatch = doneHints.some(h => urlLower.includes(h) || titleLower.includes(h));
  if (hintMatch && history.length > 0) {
    user += `\n\n⚠️ The current URL or page title suggests the goal may already be achieved. If so, respond with {"action":"done","summary":"<what was accomplished>"}. Do NOT continue acting if the goal is complete.`;
  }


  // If starting from google.com on step 1, tell the agent to navigate directly
  if ((pageState.url || "").includes("google.com") && history.length === 0) {
    user += `\n\nIMPORTANT: You are on a starting page. Use the "navigate" action to go DIRECTLY to the most relevant website URL for the goal. Do NOT type into Google search — navigate to the actual site (e.g. weather.com, gmail.com, amazon.com, etc.).`;
  }

  user += `\n\nWhat is the single next action? Respond with JSON only.`;

  return [{ role: "system", content: sys }, { role: "user", content: user }];
}

function buildVisionPrompt(goal, pageInfo, history, escalationReason, somElements) {
  // Screenshot is downscaled to CSS viewport dimensions, so coordinates = CSS pixels.
  const screenshotW = pageInfo.viewportWidth;
  const screenshotH = pageInfo.viewportHeight;
  const hasSoM = somElements && somElements.length > 0;

  const sys = `You are a visual browser automation agent analyzing a screenshot to decide the next action.

${escalationReason ? "REASON FOR ESCALATION: " + escalationReason : "MODE: Vision-assisted — the page has many elements so a screenshot helps you navigate."}

RULES:
- Respond with a strict JSON object ONLY — no explanation, markdown, or code fences.
- One action per response.
${hasSoM ? `- The screenshot has NUMBERED BOXES with colour-coded borders:
  🔴 Red = Buttons  🔵 Blue = Links  🟢 Green = Inputs/Textareas  🟡 Amber = Checkboxes/Radios  🟣 Purple = Selects  🩵 Cyan = Custom components
- Only the ~60 MOST RELEVANT elements are numbered — many visible things are deliberately unnumbered.
- STRONGLY PREFER "element": <number> — numbered clicks are precise; coordinate clicks are estimates.
- The small DARK labels at the image edges (100, 200, 300…) are coordinate RULERS, not elements. Element numbers are inside COLOURED boxes only.
- If target is visible but NOT numbered, click it by raw x/y pixel coordinates read from the ruler gridlines.
- If you are NOT SURE of an exact pixel position, do NOT guess — pick the closest numbered element. A guessed coordinate clicks the wrong thing. (Scrolling to reveal the target is a last resort — and NEVER while a dropdown or menu is open, it closes them.)
- OPEN DROPDOWNS / autocomplete lists: do NOT scroll the page. TYPE into the focused box to filter the options, use ArrowDown + Enter, or click an option directly.
- NEVER return "error" just because an element is unnumbered — use coordinates instead.
${somElements && somElements.length > 40 ? `- Many numbered elements present. Scan the full list — target is very likely here.` : ""}` : `- Return EXACT pixel coordinates (x, y) of the CENTER of the target element for click/type actions.
- A red-labeled coordinate GRID (lines every 100 px) is drawn on the screenshot — read x and y from the nearest gridline labels.
- Coordinates are ABSOLUTE PIXELS in this image. Do NOT use normalized 0–1000 or 0–1 coordinates.
- Coordinates must be within the screenshot dimensions.`}
- STOP immediately when screenshot shows goal achieved (success/confirmation page, changed text, requested content visible). Do not over-act.
- If same coordinates/element clicked 2+ times with no visible change, you're in a loop — try a different element or approach.
- If truly stuck, use "error".
- PAYMENTS & PASSWORDS: If you encounter a payment form (credit card, UPI, billing address) or a password / PIN entry field, STOP immediately. Use the "error" action: set "reason" to explain you reached a payment or password step, "completed" to what you accomplished so far, and "manual_steps" to the exact steps the user must take to finish. NEVER fill in payment details or passwords.
- TABS: You can also manage browser tabs. For ordinary navigation use "navigate" (same tab). "open_tab" opens a NEW tab and continues there — always with a FULL url including https://. "switch_tab" moves your work to an existing tab from the OPEN TABS list — use its exact tabId (a browser tab id, NOT a numbered box); if unsure of the id, put the tab's title or URL in "description" and it will be matched for you. "close_tab" closes a tab. ONLY close tabs YOU opened (e.g. after finishing a side-check) or tabs the user explicitly asked to close.
- Never return a "selector" field.

SCREENSHOT SIZE: ${screenshotW}px wide × ${screenshotH}px tall
${hasSoM ? "" : `Coordinates: 0 ≤ x ≤ ${screenshotW}, 0 ≤ y ≤ ${screenshotH}`}
AVAILABLE ACTIONS:
${hasSoM ? `{ "action": "click", "element": <number>, "description": "<what you are clicking>" }
{ "action": "click", "x": <pixel_x>, "y": <pixel_y>, "description": "<unnumbered target>" }
{ "action": "type", "element": <number>, "value": "<text>", "then_submit": <true|false>, "description": "<field name>" }
{ "action": "type", "x": <pixel_x>, "y": <pixel_y>, "value": "<text>", "then_submit": <true|false>, "description": "<unnumbered field>" }` : `{ "action": "click", "x": <pixel_x>, "y": <pixel_y>, "description": "<what you see and are clicking>" }
{ "action": "type", "x": <pixel_x>, "y": <pixel_y>, "value": "<text>", "then_submit": <true|false>, "description": "<what field>" }`}
{ "action": "key", "x": <pixel_x_or_null>, "y": <pixel_y_or_null>, "key": "<Tab|Enter|Escape|ArrowDown|ArrowUp|Backspace>" }
{ "action": "hover", "x": <pixel_x>, "y": <pixel_y>, "description": "<why hovering>" }
{ "action": "double_click", "x": <pixel_x>, "y": <pixel_y>, "description": "<why>" }
{ "action": "right_click", "x": <pixel_x>, "y": <pixel_y>, "description": "<why — opens context menu>" }
{ "action": "drag", "x": <start_x>, "y": <start_y>, "x2": <end_x>, "y2": <end_y>, "description": "<what you're dragging>" }
{ "action": "scroll", "direction": "<up|down>", "amount": <pixels> }
{ "action": "navigate", "url": "<full_url>" }
{ "action": "open_tab", "url": "<full_url>", "description": "<why a separate tab>" }
{ "action": "switch_tab", "tabId": <tabId_from_OPEN_TABS_list>, "description": "<tab title or URL — used to find the tab if the tabId is wrong>" }
{ "action": "close_tab", "tabId": <tabId_to_close — omit to close the tab you are on> }
{ "action": "note", "value": "<a fact to remember — names/numbers/prices VERBATIM. Your notepad persists across tabs and pages.>" }
{ "action": "wait", "ms": <milliseconds>, "reason": "<why>" }
{ "action": "done", "summary": "<a brief, natural reply to the user about what was accomplished — plain conversational prose, written as if you're answering them in chat. 1–3 short sentences. Do NOT use bullet points.>", "remaining": "<what the user still needs to do manually, if anything — omit if fully complete>" }
{ "action": "error", "reason": "<why you cannot proceed>", "completed": "<what you did accomplish before getting stuck>", "manual_steps": "<what the user should do to finish the task>" }`;

  let user = `Goal: "${goal}"
Current URL: ${pageInfo.url}
Page Title: ${pageInfo.title}
Screenshot: ${screenshotW}px × ${screenshotH}px
Scroll: ${pageInfo.scrollY}px / ${pageInfo.documentHeight}px`;


  // Context parity with the DOM prompt — vision-heavy runs (PDFs, sticky
  // vision) must not lose the change diff, page text, or conversation context.
  if (agentState._pageDelta && history.length > 0) {
    user += `\n\nWHAT CHANGED SINCE YOUR LAST ACTION:\n${agentState._pageDelta}`;
  }
  if (agentState._lastReading && agentState._lastReading.text) {
    user += `\n\nPAGE TEXT (you requested this via read_page on ${agentState._lastReading.url}):\n${agentState._lastReading.text}`;
  }

  // Notepad — facts the agent saved across tabs/pages
  user += formatNotesForPrompt();

  // Open tabs — enables switch_tab / close_tab targeting by real tabId.
  user += formatTabsForPrompt(agentState._tabsSnapshot);

  // Recent chat context so the agent can resolve references like "it", "that product"
  if (agentState.chatContext && agentState.chatContext.length > 0) {
    user += `\n\nRECENT CHAT CONTEXT (the user was chatting about these topics before invoking the agent — use this to resolve references like "it", "that", "the same thing", etc.):`;
    for (const msg of agentState.chatContext) {
      user += `\n${msg.role === "user" ? "User" : "Assistant"}: ${msg.content}`;
    }
  }

  if (hasSoM) {
    user += `\n\nNUMBERED ELEMENTS (boxes drawn on screenshot):\n` + somElements.map((el, i) => {
      const parts = [`${i + 1}.`, el.tag];
      if (el.text)        parts.push(`"${el.text.slice(0, 60)}"`);
      if (el.ariaLabel && !el.text) parts.push(`aria:"${el.ariaLabel.slice(0, 40)}"`);
      if (el.placeholder) parts.push(`placeholder:"${el.placeholder}"`);
      if (el.label && !el.text && !el.ariaLabel && !el.placeholder) parts.push(`label:"${el.label.slice(0, 40)}"`);
      if (el.type)        parts.push(`type=${el.type}`);
      if (el.role)        parts.push(`role=${el.role}`);
      if (el.options) {
        parts.push(`options:[${el.options.map(o => o.text).join(",")}]`);
        if (el.optionsTruncated) parts.push(`(${el.optionsTruncated} total, showing first 50)`);
      }
      if (el.hidden)      parts.push("[hidden]");
      if (!el.inViewport) parts.push("[off-screen]");
      return parts.join(" ");
    }).join("\n");
  }

  user += formatHistoryForPrompt(history, function(h) {
    let line = `Step ${h.step} [${h.result}] ${h.action}`;
    if (h.description) line += ` — ${h.description}`;
    if (h.x != null) line += ` at (${h.x},${h.y})`;
    if (h.value) line += ` value="${h.value}"`;
    if (h.url) line += ` → ${h.url}`;
    if (h.clickedTag) line += ` (hit: <${h.clickedTag}>`;
    if (h.clickedText) line += ` "${h.clickedText.slice(0, 40)}"`;
    if (h.clickedTag) line += `)`;
    if (h.error) line += ` ERROR: ${h.error}`;
    if (h.stateAfter) line += ` stateAfter: ${JSON.stringify(h.stateAfter)}`;
    if (h.pageUrl) line += ` [page: ${h.pageUrl}]`;
    if (h.mode) line += ` [${h.mode}]`;
    return line;
  });

  // Previous step's reasoning — same continuity the DOM tier gets
  if (agentState.lastThinking) {
    const stripped = agentState.lastThinking.replace(/https?:\/\/[^\s)"\]]+/g, "[URL]");
    const sentences = stripped.split(/(?<=[.!?])\s+/).filter(Boolean);
    const tail = sentences.slice(-3).join(" ");
    const capped = tail.length > 400 ? tail.slice(-400) : tail;
    user += `\n\nYOUR PREVIOUS REASONING (for continuity only — trust the screenshot and Current URL above, NOT URLs in this reasoning):\n${capped}`;
  }

  // Nudge LLM to check for completion
  const urlLower = (pageInfo.url || "").toLowerCase();
  const titleLower = (pageInfo.title || "").toLowerCase();
  const doneHints = ["confirm", "success", "thank", "complete", "done", "receipt", "booking", "order-placed", "submitted"];
  const hintMatch = doneHints.some(h => urlLower.includes(h) || titleLower.includes(h));
  if (hintMatch && history.length > 0) {
    user += `\n\n⚠️ The current URL or page title suggests the goal may already be achieved. If so, respond with {"action":"done","summary":"<what was accomplished>"}. Do NOT continue acting if the goal is complete.`;
  }

  user += hasSoM
    ? `\n\nLook at the numbered boxes on the screenshot. Use "element": <number> to target elements. Return JSON only.`
    : `\n\nLook at the screenshot carefully. What is the single next action? Return JSON with pixel coordinates for click/type.`;

  return [
    { role: "system", content: sys },
    { role: "user", content: user }
  ];
}

/* ───────────────────────────────────────────
 * Chat Mode Prompt Builder
 * ─────────────────────────────────────────── */

function buildChatSystemPrompt(summary, historyQueue, openTabs) {
  let historySection = "";
  if (historyQueue && historyQueue.length > 0) {
    historySection = "\n\nRECENT CONVERSATION HISTORY (for context — the user may reference these):\n" +
      historyQueue.map(function(h) {
        return "- [" + h.type + "] User asked: \"" + h.userInput + "\" → " + h.summary;
      }).join("\n");
  }

  let tabsSection = "";
  if (openTabs && openTabs.length > 0) {
    tabsSection = "\n\nTHE USER'S OPEN BROWSER TABS (you can reference these; the Agent can switch to, work in, or close them):\n" +
      openTabs.map(function(t) {
        return "- " + (t.current ? "[current] " : "") + '"' + t.title + '" (' + t.url + ")";
      }).join("\n");
  }

  return `You are a helpful AI assistant embedded in a browser extension. The user is viewing a web page and wants to chat about it.

PAGE CONTEXT:
URL: ${summary.url}
Title: ${summary.title}

${summary.text}
${tabsSection}
${historySection}

RULES:
- Answer questions about the page content above.
- If the user asks about something not on the page, use your general knowledge.
- If the user references a previous interaction from the history above, use that context.
- IMPORTANT: This extension can also act as an Agent that interacts with the browser (click buttons, fill forms, navigate, search, book, add to cart, check email, like a video, etc.). If the user asks you to DO something that requires browser interaction, do NOT simulate or describe the steps in chat. Instead reply with ONE short sentence telling them you'll handle it, and you MUST include the exact phrase "switching to Agent mode" — for example: "That needs me to act in the browser — switching to Agent mode to do it for you now." The extension automatically detects that phrase and runs the task as an agent on the current tab. Do not mention buttons or keyboard shortcuts.
- Use PLAIN TEXT only. No markdown tables, no headings (#), no horizontal rules.
- You may use **bold** and *italic* for emphasis, and bullet points (- item) for short lists.
- Keep responses conversational and easy to read.
- Be direct and helpful. If you don't know something, say so honestly.`;
}

/* ───────────────────────────────────────────
 * Intent Classification (Chat vs Agent)
 * ─────────────────────────────────────────── */

// Massive action keyword set — if ANY of these appear in the first 4 words, it's agent mode.
// Everything else goes to LLM for classification (no chat keywords at all).
const ACTION_KEYWORDS = new Set([
  // Navigation
  "go", "navigate", "open", "visit", "browse", "load", "redirect", "goto",
  // Search & find
  "search", "find", "lookup", "locate", "discover", "explore", "query", "google",
  // Click / tap
  "click", "tap", "press", "hit", "select", "choose", "pick", "toggle",
  // Type / input
  "type", "enter", "input", "fill", "write", "submit", "send", "post",
  // Forms & transactions
  "book", "reserve", "schedule", "order", "purchase", "buy", "checkout",
  "register", "signup", "login", "signin", "logout", "signout",
  // Account actions
  "subscribe", "unsubscribe", "follow", "unfollow", "like", "dislike",
  "favorite", "unfavorite", "star", "unstar", "save", "unsave",
  "block", "unblock", "mute", "unmute", "report", "flag",
  // Media
  "play", "pause", "stop", "skip", "rewind", "forward", "seek",
  "download", "upload", "stream", "record", "capture", "screenshot",
  // Page manipulation
  "scroll", "refresh", "reload", "close", "minimize", "maximize",
  "resize", "zoom", "expand", "collapse", "hide", "show", "reveal",
  // CRUD
  "create", "make", "add", "new", "insert", "append",
  "edit", "modify", "change", "update", "rename", "replace",
  "delete", "remove", "clear", "erase", "destroy", "trash",
  "copy", "duplicate", "clone", "move", "drag", "drop", "transfer",
  // Settings
  "configure", "setup", "enable", "disable", "activate", "deactivate",
  "turn", "switch", "adjust", "customize", "personalize",
  // Communication
  "share", "reply", "respond", "compose", "draft",
  "message", "email", "text", "call", "contact", "invite",
  // Organization
  "pin", "unpin", "archive", "unarchive", "sort", "filter", "organize",
  "tag", "label", "categorize", "group", "merge", "split",
  // Approval / management
  "check", "verify", "confirm", "approve", "reject", "deny",
  "accept", "decline", "cancel", "revoke", "undo", "redo",
  // Install / sync
  "install", "uninstall", "upgrade", "downgrade",
  "connect", "disconnect", "sync", "import", "export", "backup",
  // E-commerce
  "cart", "wishlist", "compare", "review", "rate",
  
  "apply", "redeem", "claim", "use",
  // Navigation specific
  "back", "next", "previous", "first", "last", "top", "bottom",
  "home", "menu", "tab",
  // Misc actions
  "scan", "print", "translate", "convert", "generate", "run",
  "start", "launch", "execute", "trigger", "automate", "scrape",
  "extract", "monitor", "watch", "track", "subscribe",
  "pay", "tip", "donate", "bid", "sell", "list", "ship",
  "reset", "restore", "recover", "revert",
]);

// Multi-word action phrases that need regex matching
const MULTI_WORD_ACTIONS = [
  /\bsign\s*(up|in|out)\b/i,
  /\blog\s*(in|out|off)\b/i,
  /\bturn\s*(on|off)\b/i,
  /\bset\s*up\b/i,
  /\badd\s+to\b/i,
  /\bgo\s+to\b/i,
  /\bcheck\s+(my|the|this|those|that)\b/i,
  /\bin\s+(a\s+)?new\s+tab\b/i,
  /\bbackground\s+tab\b/i,
  /\bsearch\s+for\b/i,
  /\bfind\s+(me|and|the|a)\b/i,
  /\blook\s+up\b/i,
  /\bpick\s+up\b/i,
  /\bfill\s+(in|out)\b/i,
  /\bopt\s+(in|out)\b/i,
  /\bsign\s+me\b/i,
  /\bget\s+(me|my|the|a)\b/i,
  /\bshow\s+(me|my|the)\b/i,
  /\bbring\s+up\b/i,
  /\bpull\s+up\b/i,
];

/**
 * Returns the effective API format for the current provider.
 * "ollama" | "openai" | "claude" | "gemini"
 */
function getApiFormat(provider) {
  if (provider === "ollama_cloud" || provider === "ollama_local") return "ollama";
  if (provider === "chatgpt" || provider === "deepseek" || provider === "openrouter") return "openai";
  if (provider === "claude") return "claude";
  if (provider === "gemini") return "gemini";
  if (provider === "custom") return agentState.apiFormat || "openai";
  return "openai"; // safe default
}

function classifyIntent(text) {
  const lower = text.toLowerCase().trim();
  const words = lower.split(/\s+/);

  // Check first 4 words for action keywords (O(1) Set lookup)
  for (let i = 0; i < Math.min(words.length, 4); i++) {
    const word = words[i].replace(/[^a-z]/g, "");
    if (word && ACTION_KEYWORDS.has(word)) return { intent: "agent", confident: true };
  }

  // Check multi-word action patterns anywhere in the text
  for (const p of MULTI_WORD_ACTIONS) {
    if (p.test(lower)) return { intent: "agent", confident: true };
  }

  // No keyword match — let LLM decide (no chat keywords, no question-mark heuristic)
  return { intent: "agent", confident: false };
}

/**
 * LLM-based intent classification — only called when pattern matching isn't confident.
 * Makes a minimal, silent API call (no activity log pollution).
 */
async function classifyIntentViaLLM(text) {
  await loadConfig();
  const provider = agentState.provider;
  const endpoint = agentState.endpoint.replace(/\/$/, "");
  const apiKey = agentState.apiKey;
  const model = agentState.model;

  const sysPrompt = 'Classify the user\'s intent as either "chat" or "agent".\n- "chat": asking a question, wanting information, having a conversation, greeting, or anything that does NOT require interacting with a browser.\n- "agent": wants to perform a browser action — navigate to a site, click something, fill a form, check email, search the web, etc.\nIf you are unsure, default to "chat".\nRespond with ONLY the single word "chat" or "agent".';

  let url, headers, body;

  const fmt = getApiFormat(provider);

  if (fmt === "ollama") {
    url = endpoint + "/api/chat";
    headers = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = "Bearer " + apiKey;
    body = JSON.stringify({
      model, stream: false,
      messages: [{ role: "system", content: sysPrompt }, { role: "user", content: text }],
      options: { temperature: 0, num_predict: 10 }
    });
  } else if (fmt === "openai") {
    url = endpoint + "/v1/chat/completions";
    headers = { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey };
    body = JSON.stringify({
      model, temperature: 0, max_tokens: 10,
      messages: [{ role: "system", content: sysPrompt }, { role: "user", content: text }]
    });
  } else if (fmt === "claude") {
    url = endpoint + "/v1/messages";
    headers = { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
    body = JSON.stringify({
      model, system: sysPrompt, max_tokens: 10, temperature: 0,
      messages: [{ role: "user", content: text }]
    });
  } else if (fmt === "gemini") {
    url = endpoint + "/v1beta/models/" + model + ":generateContent?key=" + apiKey;
    headers = { "Content-Type": "application/json" };
    body = JSON.stringify({
      contents: [{ parts: [{ text: sysPrompt + "\n\nUser: " + text }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 10 }
    });
  } else {
    return "agent";
  }

  try {
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(url, { method: "POST", headers, body, signal: controller.signal });
    clearTimeout(timerId);
    if (!resp.ok) return "agent";
    const raw = await resp.json();

    let content = "";
    if (fmt === "ollama") {
      content = (raw.message && raw.message.content) || "";
    } else if (fmt === "openai") {
      content = (raw.choices && raw.choices[0] && raw.choices[0].message && raw.choices[0].message.content) || "";
    } else if (fmt === "claude") {
      content = (raw.content && Array.isArray(raw.content) && raw.content[0] && raw.content[0].text) || "";
    } else if (fmt === "gemini") {
      content = (raw.candidates && raw.candidates[0] && raw.candidates[0].content && raw.candidates[0].content.parts && raw.candidates[0].content.parts[0] && raw.candidates[0].content.parts[0].text) || "";
    }

    content = content.trim().toLowerCase();
    if (content.includes("chat")) return "chat";
    return "agent";
  } catch {
    return "agent"; // default on failure
  }
}

/**
 * Fire a minimal request against a provider config to verify endpoint/key/model.
 * Used by the Settings "Test" button — takes UNSAVED field values so the user
 * can validate before saving. Returns { success, error?, ms? }.
 */
async function testProviderConfig(provider, cfg) {
  cfg = cfg || {};
  const endpoint = (cfg.endpoint || "").replace(/\/$/, "");
  const apiKey = cfg.apiKey || "";
  const model = cfg.model || "";
  if (!endpoint) return { success: false, error: "No endpoint set." };
  if (!model) return { success: false, error: "No model set." };

  const fmt =
    (provider === "custom") ? (cfg.apiFormat || "openai") :
    (provider === "ollama_cloud" || provider === "ollama_local") ? "ollama" :
    (provider === "claude") ? "claude" :
    (provider === "gemini") ? "gemini" : "openai";

  const pingText = "Reply with the single word: ok";
  let url, headers, body;
  if (fmt === "ollama") {
    url = endpoint + "/api/chat";
    headers = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = "Bearer " + apiKey;
    body = JSON.stringify({ model, stream: false, messages: [{ role: "user", content: pingText }], options: { num_predict: 5 } });
  } else if (fmt === "openai") {
    url = endpoint + "/v1/chat/completions";
    headers = { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey };
    body = JSON.stringify({ model, max_tokens: 5, messages: [{ role: "user", content: pingText }] });
  } else if (fmt === "claude") {
    url = endpoint + "/v1/messages";
    headers = { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
    body = JSON.stringify({ model, max_tokens: 5, messages: [{ role: "user", content: pingText }] });
  } else if (fmt === "gemini") {
    url = endpoint + "/v1beta/models/" + model + ":generateContent";
    headers = { "Content-Type": "application/json", "x-goog-api-key": apiKey };
    body = JSON.stringify({ contents: [{ parts: [{ text: pingText }] }], generationConfig: { maxOutputTokens: 5 } });
  } else {
    return { success: false, error: "Unknown API format: " + fmt };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const t0 = performance.now();
  try {
    const resp = await fetch(url, { method: "POST", headers, body, signal: controller.signal });
    clearTimeout(timer);
    const ms = Math.round(performance.now() - t0);
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      let detail = "";
      try {
        const j = JSON.parse(errText);
        detail = (j.error && (j.error.message || (typeof j.error === "string" ? j.error : ""))) || "";
      } catch { /* not JSON */ }
      if (!detail) detail = errText.slice(0, 140);
      return { success: false, error: "HTTP " + resp.status + (detail ? ": " + detail : ""), ms };
    }
    return { success: true, ms };
  } catch (err) {
    clearTimeout(timer);
    if (err.name === "AbortError") return { success: false, error: "Timed out after 15s." };
    return { success: false, error: err.message };
  }
}

/**
 * Heuristic tab decision for an agent task: should it run on the CURRENT tab
 * or open a NEW one? Instant, no LLM. Used for keyword-confident agent tasks
 * and as the fallback for the LLM classifier.
 *  - "current": the task is about the page the user is already on
 *  - "new": the task targets a different destination (don't disrupt current page)
 */
function decideTabHeuristic(text, url) {
  const t = (text || "").toLowerCase();
  if (/\bnew tab\b|\bin a new tab\b|\banother tab\b/.test(t)) return "new";
  // Explicit references to the current page → current tab
  if (/\bhere\b|\bon this\b|\bthis (page|tab|form|site|article|video|post|screen)\b|\bcurrent (page|tab|site)\b|\bfill (this|out|the)\b/.test(t)) return "current";
  // Navigation / search-a-site verbs → new tab
  if (/\b(open|go to|goto|navigate to|visit|launch)\b/.test(t)) return "new";
  if (/\bsearch\b.*\b(on|in)\b/.test(t)) return "new";
  // If the current tab is blank / new-tab / a bare search homepage, just use it
  if (!url || /^(about:blank|chrome:\/\/newtab|edge:\/\/newtab|brave:\/\/newtab)/.test(url)) return "current";
  try {
    const u = new URL(url);
    const h = u.hostname.replace(/^www\./, "");
    if (/^google\.[a-z.]+$/.test(h) && (u.pathname === "/" || u.pathname === "")) return "current";
  } catch (e) {}
  // Default: open a new tab so the user's current page isn't disrupted
  return "new";
}

/**
 * Combined classifier: decides intent (chat vs agent) AND, for agent tasks,
 * which tab to use — considering the message, recent conversation, and the
 * current tab. Returns { intent, tab }. One LLM call; JSON response.
 */
async function classifyMessageViaLLM(text, ctx) {
  await loadConfig();
  const provider = agentState.provider;
  const endpoint = agentState.endpoint.replace(/\/$/, "");
  const apiKey = agentState.apiKey;
  const model = agentState.model;
  ctx = ctx || {};

  // Recent conversation for reference resolution (last couple of turns).
  let recent = "";
  try {
    const msgs = (chatState.messages || []).filter(m => m.role !== "system").slice(-4);
    if (msgs.length) {
      recent = "\nRecent conversation:\n" + msgs.map(m => (m.role === "user" ? "User: " : "Assistant: ") + (m.content || "").slice(0, 160)).join("\n");
    }
  } catch (e) {}

  const sysPrompt =
    'You classify a user message for a browser assistant. Decide two things and reply with ONLY a JSON object.\n' +
    '1. "intent": "chat" if the message is a question, conversation, or asks for information (about the current page or general knowledge); "agent" if it asks to perform a browser action (navigate, click, type, fill a form, search a site, book, buy, etc.).\n' +
    '2. "tab": only meaningful when intent is "agent". "current" if the task is about the page the user is currently on (e.g. "fill this form", "click login here", "summarize and reply on this page"). "new" if the task targets a different site/destination (e.g. "open YouTube", "search Amazon") so the user\'s current page is not disrupted.\n' +
    'If unsure about intent, choose "chat". If unsure about tab, choose "new".\n' +
    'Reply with ONLY: {"intent":"chat"|"agent","tab":"current"|"new"}';

  const userPrompt =
    'Current tab URL: ' + (ctx.tabUrl || "(none)") + '\n' +
    'Current tab title: ' + (ctx.tabTitle || "(none)") + recent + '\n\n' +
    'User message: "' + text + '"\n\nClassify now as JSON.';

  let url, headers, body;
  const fmt = getApiFormat(provider);

  if (fmt === "ollama") {
    url = endpoint + "/api/chat";
    headers = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = "Bearer " + apiKey;
    body = JSON.stringify({
      model, stream: false, format: "json",
      messages: [{ role: "system", content: sysPrompt }, { role: "user", content: userPrompt }],
      options: { temperature: 0, num_predict: 40 }
    });
  } else if (fmt === "openai") {
    url = endpoint + "/v1/chat/completions";
    headers = { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey };
    body = JSON.stringify({
      model, temperature: 0, max_tokens: 40, response_format: { type: "json_object" },
      messages: [{ role: "system", content: sysPrompt }, { role: "user", content: userPrompt }]
    });
  } else if (fmt === "claude") {
    url = endpoint + "/v1/messages";
    headers = { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
    body = JSON.stringify({
      model, system: sysPrompt, max_tokens: 40, temperature: 0,
      messages: [{ role: "user", content: userPrompt }]
    });
  } else if (fmt === "gemini") {
    url = endpoint + "/v1beta/models/" + model + ":generateContent?key=" + apiKey;
    headers = { "Content-Type": "application/json" };
    body = JSON.stringify({
      contents: [{ parts: [{ text: sysPrompt + "\n\n" + userPrompt }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 40, responseMimeType: "application/json" }
    });
  } else {
    return { intent: "chat", tab: decideTabHeuristic(text, ctx.tabUrl) };
  }

  try {
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(url, { method: "POST", headers, body, signal: controller.signal });
    clearTimeout(timerId);
    if (!resp.ok) return { intent: "chat", tab: decideTabHeuristic(text, ctx.tabUrl) };
    const raw = await resp.json();

    let content = "";
    if (fmt === "ollama") content = (raw.message && raw.message.content) || "";
    else if (fmt === "openai") content = (raw.choices && raw.choices[0] && raw.choices[0].message && raw.choices[0].message.content) || "";
    else if (fmt === "claude") content = (raw.content && raw.content[0] && raw.content[0].text) || "";
    else if (fmt === "gemini") content = (raw.candidates && raw.candidates[0] && raw.candidates[0].content && raw.candidates[0].content.parts && raw.candidates[0].content.parts[0] && raw.candidates[0].content.parts[0].text) || "";

    let parsed = null;
    try { parsed = JSON.parse(content); }
    catch (e) {
      const m = content.match(/\{[\s\S]*\}/);
      if (m) { try { parsed = JSON.parse(m[0]); } catch (e2) {} }
    }

    const intent = (parsed && parsed.intent === "agent") ? "agent" : "chat";
    let tab = (parsed && (parsed.tab === "current" || parsed.tab === "new")) ? parsed.tab : decideTabHeuristic(text, ctx.tabUrl);
    return { intent, tab };
  } catch {
    return { intent: "chat", tab: decideTabHeuristic(text, ctx.tabUrl) };
  }
}

/* ═══════════════════════════════════════════
 * MULTI-PROVIDER LLM CALL
 * ═══════════════════════════════════════════ */

// JSON schema for agent actions — used for structured outputs where the
// provider supports it (Ollama `format`, OpenAI `json_schema`, Claude forced
// tool use). Eliminates the T0 parse-failure escalation class at the source.
const ACTION_SCHEMA = (function () {
  const step = {
    type: "object",
    properties: {
      action: { type: "string", enum: ["click", "double_click", "right_click", "type", "paste", "copy", "select", "key", "hover", "drag", "scroll", "scroll_to", "read_page", "note", "look", "wait", "navigate", "open_tab", "switch_tab", "close_tab", "download", "upload_file", "done", "error"] },
      id: { type: "string", description: "Element id from the Interactive Elements list (e.g. \"12\" or \"3:7\")" },
      to_id: { type: "string", description: "Target element id for drag" },
      value: { type: "string" },
      url: { type: "string" },
      key: { type: "string" },
      direction: { type: "string" },
      amount: { type: "integer" },
      ms: { type: "integer" },
      then_submit: { type: "boolean" },
      description: { type: "string" },
      element: { type: "integer", description: "Numbered Set-of-Marks box (vision mode only)" },
      x: { type: "integer" },
      y: { type: "integer" },
      x2: { type: "integer", description: "Drag end x" },
      y2: { type: "integer", description: "Drag end y" },
      tabId: { type: "integer" },
      summary: { type: "string" },
      remaining: { type: "string" },
      reason: { type: "string" },
      completed: { type: "string" },
      manual_steps: { type: "string" }
    },
    required: ["action"]
  };
  const schema = JSON.parse(JSON.stringify(step));
  schema.properties.action.enum = step.properties.action.enum.concat(["plan"]);
  schema.properties.steps = { type: "array", items: step, description: "Only for action=plan: 2-3 low-risk sequential actions" };
  schema.properties.reasoning = { type: "string" };
  return schema;
})();

async function callLLM(messages, model, label, screenshotBase64, options) {
  options = options || {};
  const forceJson = options.forceJson !== false; // default true
  const provider = agentState.provider;
  const endpoint = agentState.endpoint.replace(/\/$/, "");
  const apiKey = agentState.apiKey;
  const timeout = options.timeout || agentState.llmTimeout;

  if (!endpoint || !model) {
    throw new Error("No AI model is set up yet. Open the WebAgent Labs side panel → Settings, choose a provider, and add your API key / model.");
  }

  broadcastLog({
    kind: "ollama_request",
    label: `LLM Request [${label}]`,
    data: {
      provider, model, timeout_ms: timeout,
      messages_count: messages.length,
      has_images: !!screenshotBase64,
      prompt_preview: (messages[messages.length - 1] ? messages[messages.length - 1].content || "" : "").slice(0, 500) + "…"
    }
  });

  let url, headers, body;
  const fmt = getApiFormat(provider);

  if (fmt === "ollama") {
    url = endpoint + "/api/chat";
    headers = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = "Bearer " + apiKey;

    const ollamaMsgs = messages.map((m, i) => {
      const msg = { role: m.role, content: m.content };
      if (i === messages.length - 1 && screenshotBase64) {
        msg.images = [screenshotBase64];
      }
      return msg;
    });

    const bodyObj = {
      model: model,
      messages: ollamaMsgs,
      stream: false,
      options: { temperature: 0.1, num_predict: 4096 }
    };
    // Structured outputs: Ollama accepts a full JSON schema in `format`
    if (forceJson) bodyObj.format = ACTION_SCHEMA;
    body = JSON.stringify(bodyObj);

  } else if (fmt === "openai") {
    url = endpoint + "/v1/chat/completions";
    headers = {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + apiKey
    };
    if (provider === "openrouter") {
      // Optional OpenRouter attribution headers — names the app in their dashboard
      headers["HTTP-Referer"] = "https://profoncode-debug.github.io/WebAgent_Labs/";
      headers["X-Title"] = "WebAgent Labs";
    }

    const gptMsgs = messages.map((m, i) => {
      if (i === messages.length - 1 && screenshotBase64) {
        return {
          role: m.role,
          content: [
            { type: "text", text: m.content },
            { type: "image_url", image_url: { url: "data:image/png;base64," + screenshotBase64, detail: "auto" } }
          ]
        };
      }
      return { role: m.role, content: m.content };
    });

    const bodyObj = {
      model: model,
      messages: gptMsgs,
      temperature: 0.1,
      max_tokens: 4096
    };
    if (forceJson) {
      // OpenAI proper supports full json_schema; DeepSeek/OpenRouter/custom
      // endpoints route to arbitrary models that may only accept json_object —
      // don't 400 them.
      bodyObj.response_format = (provider === "chatgpt")
        ? { type: "json_schema", json_schema: { name: "agent_action", schema: ACTION_SCHEMA } }
        : { type: "json_object" };
    }
    body = JSON.stringify(bodyObj);

  } else if (fmt === "claude") {
    url = endpoint + "/v1/messages";
    headers = {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    };

    const systemMsg = messages.find(m => m.role === "system");
    const nonSystem = messages.filter(m => m.role !== "system");

    const claudeMsgs = nonSystem.map((m, i) => {
      if (i === nonSystem.length - 1 && screenshotBase64) {
        return {
          role: m.role,
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: screenshotBase64 } },
            { type: "text", text: m.content }
          ]
        };
      }
      return { role: m.role, content: m.content };
    });

    let sysContent = systemMsg ? systemMsg.content : "";

    const claudeBody = {
      model: model,
      // Prompt caching: the system prompt is byte-identical across agent steps,
      // so cache it — up to ~90% cheaper input + faster TTFT on multi-step runs.
      system: [{ type: "text", text: sysContent, cache_control: { type: "ephemeral" } }],
      messages: claudeMsgs,
      max_tokens: 4096,
      temperature: 0.1
    };
    if (forceJson) {
      // Structured output via forced tool use — the reply arrives as a typed
      // tool_use block; no JSON parsing, no parse-failure escalations.
      claudeBody.tools = [{
        name: "emit_action",
        description: "Report the single next browser action to take.",
        input_schema: ACTION_SCHEMA
      }];
      claudeBody.tool_choice = { type: "tool", name: "emit_action" };
    }
    body = JSON.stringify(claudeBody);

  } else if (fmt === "gemini") {
    url = endpoint + "/v1beta/models/" + model + ":generateContent?key=" + apiKey;
    headers = { "Content-Type": "application/json" };

    const systemText = messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    const userText = messages.filter(m => m.role !== "system").map(m => m.content).join("\n");

    const parts = [];
    let combined = systemText + "\n\n" + userText;
    if (forceJson) combined += "\n\nRespond with a strict JSON object ONLY.";
    parts.push({ text: combined });
    if (screenshotBase64) {
      parts.push({ inline_data: { mime_type: "image/png", data: screenshotBase64 } });
    }

    const genConfig = {
      temperature: 0.1,
      maxOutputTokens: 4096
    };
    if (forceJson) genConfig.responseMimeType = "application/json";

    body = JSON.stringify({
      contents: [{ parts: parts }],
      generationConfig: genConfig
    });

  } else {
    throw new Error("Unknown provider / API format: " + provider + " (" + fmt + ")");
  }

  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeout);
  // Chain external abort signal (e.g. per-source research timeout) into our controller
  // so an outer cancel actually aborts the in-flight fetch.
  const externalSignal = options.signal;
  let externalAbortHandler = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalAbortHandler = () => controller.abort();
      externalSignal.addEventListener("abort", externalAbortHandler, { once: true });
    }
  }
  const t0 = performance.now();
  let resp;

  try {
    resp = await fetch(url, {
      method: "POST",
      headers: headers,
      body: body,
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(timerId);
    const ms = Math.round(performance.now() - t0);

    if (err.name === "AbortError") {
      broadcastLog({
        kind: "ollama_error",
        label: "LLM Timeout [" + label + "]",
        data: { timeout_ms: timeout, elapsed_ms: ms, model: model, provider: provider }
      });
      throw new Error("LLM did not respond within " + Math.round(timeout / 1000) + "s. Try a faster model or increase timeout.");
    }
    broadcastLog({
      kind: "ollama_error",
      label: "Network Error [" + label + "]",
      data: { error: err.message, elapsed_ms: ms, model: model, provider: provider }
    });
    throw new Error("Network error calling " + provider + "/" + model + ": " + err.message);
  }

  clearTimeout(timerId);
  const ms = Math.round(performance.now() - t0);

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    broadcastLog({
      kind: "ollama_error",
      label: "HTTP " + resp.status + " [" + label + "]",
      data: { status: resp.status, body: errText.slice(0, 500), elapsed_ms: ms, model: model, provider: provider }
    });
    if (resp.status === 403) {
      if (provider === "ollama_cloud") {
        throw new Error("Ollama Cloud rejected the request (403). Check that your API key is set correctly in Settings.");
      } else if (provider === "ollama_local") {
        throw new Error("Local Ollama rejected the request (403). Set OLLAMA_ORIGINS=* in your environment and restart Ollama.");
      }
    }
    throw new Error(provider + " " + resp.status + ": " + errText.slice(0, 200));
  }

  const raw = await resp.json();

  let content = "";
  let thinkingText = "";
  let structuredAction = null; // set when the provider returned a typed action (Claude tool use)

  if (fmt === "ollama") {
    content = (raw.message && raw.message.content) || "";
    // Ollama models (DeepSeek, Qwen etc.) put reasoning in message.thinking
    thinkingText = (raw.message && raw.message.thinking) || "";
    // Some models embed thinking in <think> tags inside content
    if (!thinkingText && content) {
      var thinkMatch = content.match(/<think>([\s\S]*?)<\/think>/);
      if (thinkMatch) {
        thinkingText = thinkMatch[1].trim();
        content = content.replace(/<think>[\s\S]*?<\/think>\s*/g, "").trim();
      }
    }
    broadcastLog({
      kind: "ollama_response",
      label: "LLM Response [" + label + "]",
      data: {
        raw: raw, elapsed_ms: ms,
        model: raw.model || model,
        provider: provider,
        eval_count: raw.eval_count,
        total_duration: raw.total_duration
      }
    });

  } else if (fmt === "openai") {
    content = (raw.choices && raw.choices[0] && raw.choices[0].message && raw.choices[0].message.content) || "";
    // OpenAI o-series / DeepSeek-R1 put reasoning in reasoning_content
    thinkingText = (raw.choices && raw.choices[0] && raw.choices[0].message && raw.choices[0].message.reasoning_content) || "";
    // DeepSeek models may also use <think> tags
    if (!thinkingText && content) {
      var thinkMatch2 = content.match(/<think>([\s\S]*?)<\/think>/);
      if (thinkMatch2) {
        thinkingText = thinkMatch2[1].trim();
        content = content.replace(/<think>[\s\S]*?<\/think>\s*/g, "").trim();
      }
    }
    broadcastLog({
      kind: "ollama_response",
      label: "LLM Response [" + label + "]",
      data: {
        raw: raw, elapsed_ms: ms,
        model: raw.model || model,
        provider: provider,
        usage: raw.usage
      }
    });

  } else if (fmt === "claude") {
    // Claude returns content array — thinking blocks have type "thinking"
    if (raw.content && Array.isArray(raw.content)) {
      // Forced tool use returns the action as a typed tool_use block
      const toolBlock = raw.content.find(b => b.type === "tool_use" && b.input);
      if (toolBlock && toolBlock.input && toolBlock.input.action) structuredAction = toolBlock.input;
      content = raw.content.filter(b => b.type === "text").map(b => b.text).join("");
      var thinkingBlocks = raw.content.filter(b => b.type === "thinking");
      if (thinkingBlocks.length > 0) {
        thinkingText = thinkingBlocks.map(b => b.thinking || "").join("\n\n");
      }
      // Fallback: if no text blocks, check thinking blocks for embedded JSON
      if (!content && thinkingBlocks.length > 0 && forceJson) {
        var thinkingJoin = thinkingBlocks.map(b => b.thinking || "").join("\n");
        var jsonInThinking = thinkingJoin.match(/\{[\s\S]*?"action"\s*:\s*"[\s\S]*?\}/);
        if (jsonInThinking) content = jsonInThinking[0];
      }
    }
    broadcastLog({
      kind: "ollama_response",
      label: "LLM Response [" + label + "]",
      data: {
        raw: raw, elapsed_ms: ms,
        model: raw.model || model,
        provider: provider,
        usage: raw.usage
      }
    });

  } else if (fmt === "gemini") {
    if (raw.candidates && raw.candidates[0] && raw.candidates[0].content && raw.candidates[0].content.parts) {
      content = raw.candidates[0].content.parts.map(p => p.text || "").join("");
    }
    // Gemini thinking models may have thoughtContent
    if (raw.candidates && raw.candidates[0] && raw.candidates[0].groundingMetadata && raw.candidates[0].groundingMetadata.searchEntryPoint) {
      // Not really thinking, but check for thought field
    }
    if (raw.candidates && raw.candidates[0] && raw.candidates[0].thoughtContent) {
      thinkingText = raw.candidates[0].thoughtContent;
    }
    broadcastLog({
      kind: "ollama_response",
      label: "LLM Response [" + label + "]",
      data: {
        raw: raw, elapsed_ms: ms,
        model: model,
        provider: provider,
        usage: raw.usageMetadata
      }
    });
  }

  // Broadcast thinking log if the model produced reasoning
  if (thinkingText && thinkingText.trim()) {
    broadcastLog({
      kind: "thinking",
      label: "LLM Reasoning [" + label + "]",
      data: { thinkingText: thinkingText.trim(), model: model, provider: provider, elapsed_ms: ms }
    });
  }

  // For chat mode, return raw content without JSON parsing
  if (!forceJson) {
    return { _rawContent: content };
  }

  // Warn if content is empty — helps diagnose provider-specific issues
  if (!content && !structuredAction && forceJson) {
    broadcastLog({ kind: "warn", label: "LLM Empty Response", data: { provider: fmt, rawKeys: Object.keys(raw || {}).join(","), rawError: raw && raw.error ? JSON.stringify(raw.error) : "none" } });
  }

  // Log the raw LLM output before parsing
  broadcastLog({
    kind: "llm_raw",
    label: "LLM Raw Output [" + label + "]",
    data: { rawContent: content, model: model, provider: provider }
  });

  const action = structuredAction || parseActionJSON(content);
  resolveActionSelector(action);
  if (thinkingText && thinkingText.trim()) {
    action._thinking = thinkingText.trim();
  }
  broadcastLog({ kind: "parsed_action", label: "Parsed Action [" + label + "]", data: action });
  return action;
}

/**
 * Streaming sibling of callLLM, used by the in-page assistant ("Summarize this page").
 * Streams plain-text deltas via onDelta(textChunk) and returns the full text.
 * Reuses the exact same provider resolution + image-attachment formatting as callLLM,
 * but sets stream:true, never forces JSON, and reads the response as a token stream.
 * Does NOT touch callLLM — the agent / vision / chat loops keep buffering as before.
 * Honors options.signal for cooperative abort (e.g. when the page navigates away).
 */
async function streamLLMText(messages, model, screenshotBase64, onDelta, options) {
  options = options || {};
  const provider = agentState.provider;
  const endpoint = agentState.endpoint.replace(/\/$/, "");
  const apiKey = agentState.apiKey;
  const fmt = getApiFormat(provider);

  if (!endpoint || !model) {
    throw new Error("No AI model is configured. Open the WebAgent Labs side panel → Settings and set up a provider first.");
  }

  let url, headers, body;

  if (fmt === "ollama") {
    url = endpoint + "/api/chat";
    headers = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = "Bearer " + apiKey;
    const ollamaMsgs = messages.map((m, i) => {
      const msg = { role: m.role, content: m.content };
      if (i === messages.length - 1 && screenshotBase64) msg.images = [screenshotBase64];
      return msg;
    });
    body = JSON.stringify({
      model: model, messages: ollamaMsgs, stream: true,
      options: { temperature: 0.2, num_predict: 1024 }
    });

  } else if (fmt === "openai") {
    url = endpoint + "/v1/chat/completions";
    headers = { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey };
    const gptMsgs = messages.map((m, i) => {
      if (i === messages.length - 1 && screenshotBase64) {
        return {
          role: m.role,
          content: [
            { type: "text", text: m.content },
            { type: "image_url", image_url: { url: "data:image/png;base64," + screenshotBase64, detail: "auto" } }
          ]
        };
      }
      return { role: m.role, content: m.content };
    });
    body = JSON.stringify({ model: model, messages: gptMsgs, temperature: 0.2, max_tokens: 1024, stream: true });

  } else if (fmt === "claude") {
    url = endpoint + "/v1/messages";
    headers = { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
    const systemMsg = messages.find(m => m.role === "system");
    const nonSystem = messages.filter(m => m.role !== "system");
    const claudeMsgs = nonSystem.map((m, i) => {
      if (i === nonSystem.length - 1 && screenshotBase64) {
        return {
          role: m.role,
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: screenshotBase64 } },
            { type: "text", text: m.content }
          ]
        };
      }
      return { role: m.role, content: m.content };
    });
    body = JSON.stringify({
      model: model,
      // Cache the stable system/context prefix across the conversation's turns
      system: [{ type: "text", text: systemMsg ? systemMsg.content : "", cache_control: { type: "ephemeral" } }],
      messages: claudeMsgs, max_tokens: 1024, temperature: 0.2, stream: true
    });

  } else if (fmt === "gemini") {
    url = endpoint + "/v1beta/models/" + model + ":streamGenerateContent?alt=sse&key=" + apiKey;
    headers = { "Content-Type": "application/json" };
    const systemText = messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    const userText = messages.filter(m => m.role !== "system").map(m => m.content).join("\n");
    const parts = [{ text: systemText + "\n\n" + userText }];
    if (screenshotBase64) parts.push({ inline_data: { mime_type: "image/png", data: screenshotBase64 } });
    body = JSON.stringify({ contents: [{ parts: parts }], generationConfig: { temperature: 0.2, maxOutputTokens: 1024 } });

  } else {
    throw new Error("Unknown provider / API format: " + provider + " (" + fmt + ")");
  }

  const controller = new AbortController();
  const externalSignal = options.signal;
  let externalAbortHandler = null;
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else { externalAbortHandler = () => controller.abort(); externalSignal.addEventListener("abort", externalAbortHandler, { once: true }); }
  }
  const timerId = setTimeout(() => controller.abort(), options.timeout || 120000);

  let resp;
  try {
    resp = await fetch(url, { method: "POST", headers: headers, body: body, signal: controller.signal });
  } catch (err) {
    clearTimeout(timerId);
    if (externalAbortHandler) externalSignal.removeEventListener("abort", externalAbortHandler);
    if (err.name === "AbortError") { const e = new Error("aborted"); e.aborted = true; throw e; }
    throw new Error("Network error calling " + provider + "/" + model + ": " + err.message);
  }

  if (!resp.ok) {
    clearTimeout(timerId);
    if (externalAbortHandler) externalSignal.removeEventListener("abort", externalAbortHandler);
    const errText = await resp.text().catch(() => "");
    const e = new Error(provider + " " + resp.status + ": " + errText.slice(0, 300));
    e.httpStatus = resp.status;
    throw e;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let total = "";

  // Parse a single SSE "data:" payload for the OpenAI/Claude/Gemini formats.
  // Returns false to signal the stream is finished.
  function handleSSEData(dataStr) {
    if (dataStr === "[DONE]") return false;
    let obj;
    try { obj = JSON.parse(dataStr); } catch { return true; }
    let piece = "";
    if (fmt === "openai") {
      piece = (obj.choices && obj.choices[0] && obj.choices[0].delta && obj.choices[0].delta.content) || "";
    } else if (fmt === "claude") {
      if (obj.type === "message_stop") return false;
      if (obj.type === "content_block_delta" && obj.delta && obj.delta.type === "text_delta") piece = obj.delta.text || "";
    } else if (fmt === "gemini") {
      if (obj.candidates && obj.candidates[0] && obj.candidates[0].content && obj.candidates[0].content.parts) {
        piece = obj.candidates[0].content.parts.map(p => p.text || "").join("");
      }
    }
    if (piece) { total += piece; onDelta(piece); }
    return true;
  }

  try {
    let streaming = true;
    while (streaming) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (fmt === "ollama") {
          let obj; try { obj = JSON.parse(trimmed); } catch { continue; }
          const piece = (obj.message && obj.message.content) || "";
          if (piece) { total += piece; onDelta(piece); }
          if (obj.done) { streaming = false; break; }
        } else {
          if (!trimmed.startsWith("data:")) continue;
          const dataStr = trimmed.slice(5).trim();
          if (!handleSSEData(dataStr)) { streaming = false; break; }
        }
      }
    }
    // Flush a trailing line that arrived without a final newline.
    const tail = buffer.trim();
    if (tail) {
      if (fmt === "ollama") {
        try { const obj = JSON.parse(tail); const piece = (obj.message && obj.message.content) || ""; if (piece) { total += piece; onDelta(piece); } } catch {}
      } else if (tail.startsWith("data:")) {
        handleSSEData(tail.slice(5).trim());
      }
    }
  } finally {
    clearTimeout(timerId);
    if (externalAbortHandler) externalSignal.removeEventListener("abort", externalAbortHandler);
    try { reader.releaseLock(); } catch {}
  }

  return total;
}

/* ═══════════════════════════════════════════
 * IN-PAGE ASSISTANT — streaming actions over a long-lived Port
 * The floating ball in content.js opens a port named "wa-assistant" and posts
 * { type:"TASK_START", mode, ... }. Supported modes: summarize | ask | translate
 * | ocr. We stream back TASK_DELTA / TASK_DONE / TASK_ERROR.
 * ═══════════════════════════════════════════ */

const SUMMARIZE_SYSTEM_PROMPT =
  "You are a concise reading assistant embedded in the user's browser. " +
  "Summarize the web page the user is currently viewing. Start with a single short " +
  "overview sentence, then give 3–6 tight bullet points covering the key information. " +
  "Be faithful to the page — never invent facts. Ignore navigation, ads, cookie banners " +
  "and boilerplate. Use plain markdown only (- bullets, **bold** for key terms). " +
  "Keep the whole answer under 180 words.";

function buildAssistantTask(mode, ctx) {
  // Returns { messages, model, needShot, requireShot } for the given mode.
  const pageCtx =
    "Page title: " + ctx.title + "\nURL: " + ctx.url +
    "\n\n--- PAGE TEXT (extracted) ---\n" + (ctx.pageText || "(no readable text found)");

  if (mode === "translate") {
    const lang = (ctx.lang || "English").slice(0, 40);
    return {
      messages: [
        { role: "system", content: "You are a translation engine. Translate the user's web page content into " + lang + ". Preserve meaning, tone, headings and list structure. Output ONLY the translated text — no notes, no transliteration, no original text." },
        { role: "user", content: pageCtx }
      ],
      model: agentState.model, needShot: false, requireShot: false
    };
  }
  if (mode === "ask") {
    const history = Array.isArray(ctx.history)
      ? ctx.history.filter(h => h && (h.role === "user" || h.role === "assistant") && typeof h.content === "string").slice(-12)
      : [];
    const sys =
      "You are a helpful assistant answering the user's questions about the web page they are viewing. " +
      "Use the page content below as your primary source. If the answer is not on the page, say so briefly, " +
      "then answer from general knowledge if you can. Be concise and use markdown.\n\n" + pageCtx;
    const convo = history.length ? history : [{ role: "user", content: "What is this page about?" }];
    return {
      messages: [{ role: "system", content: sys }].concat(convo),
      model: agentState.model,
      needShot: history.length <= 1, // attach a screenshot on the first question only
      requireShot: false
    };
  }
  if (mode === "ocr") {
    return {
      messages: [
        { role: "system", content: "You are an OCR engine. Transcribe ALL text visible in the screenshot exactly as it appears, preserving reading order and line breaks. Do not describe the image or add commentary — output only the transcribed text. If there is no readable text, output exactly: (no text found)." },
        { role: "user", content: "Transcribe all text visible in this screenshot of the page \"" + ctx.title + "\"." }
      ],
      model: agentState.visionModel || agentState.model,
      needShot: true, requireShot: true
    };
  }
  // default: summarize
  return {
    messages: [
      { role: "system", content: SUMMARIZE_SYSTEM_PROMPT },
      { role: "user", content: pageCtx }
    ],
    model: agentState.model, needShot: true, requireShot: false
  };
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "wa-assistant") return;

  const ac = new AbortController();
  let finished = false;
  let handled = false;

  port.onDisconnect.addListener(() => { if (!finished) ac.abort(); });

  port.onMessage.addListener(async (msg) => {
    if (!msg || msg.type !== "TASK_START" || handled) return;
    handled = true; // one task per port

    const post = (m) => { try { port.postMessage(m); } catch { /* port closed */ } };

    // The MV3 service worker may have cold-started since the last call, leaving
    // agentState at empty defaults (no endpoint/model). Load config first so the
    // request targets the user's configured provider — otherwise fetch() hits a
    // relative URL and dies with "Failed to fetch".
    try { await loadConfig(); } catch {}
    if (!agentState.endpoint || !agentState.model) {
      post({ type: "TASK_ERROR", error: "No AI provider is configured yet. Open the WebAgent Labs side panel → Settings and set up a model first." });
      finished = true;
      return;
    }

    const tabId = (port.sender && port.sender.tab) ? port.sender.tab.id : null;
    const mode = msg.mode || "summarize";
    const ctx = {
      pageText: (msg.text || "").slice(0, 8000),
      title: msg.title || "",
      url: msg.url || "",
      lang: msg.lang,
      history: msg.history
    };

    const task = buildAssistantTask(mode, ctx);
    if (!task.model) {
      post({ type: "TASK_ERROR", error: "No model is configured for this action." });
      finished = true;
      return;
    }

    let shot = null;
    if (task.needShot && tabId != null) { try { shot = await captureScreenshot(tabId); } catch { shot = null; } }
    if (task.requireShot && !shot) {
      post({ type: "TASK_ERROR", error: "Couldn't capture the screen for OCR. Make sure the tab is visible and try again." });
      finished = true;
      return;
    }

    let streamedAny = false;
    const onDelta = (d) => { streamedAny = true; post({ type: "TASK_DELTA", delta: d }); };

    try {
      await streamLLMText(task.messages, task.model, shot, onDelta, { signal: ac.signal });
      finished = true;
      post({ type: "TASK_DONE" });
    } catch (err) {
      if (ac.signal.aborted || err.aborted) { finished = true; return; }
      // If a text-only model rejected the (optional) image before any tokens streamed,
      // retry once without it. Never do this for OCR, where the image is essential.
      const imageMaybeRejected = shot && !task.requireShot && !streamedAny &&
        (err.httpStatus === 400 || /image|vision|multimodal|unsupported|not\s*support/i.test(err.message || ""));
      if (imageMaybeRejected) {
        try {
          await streamLLMText(task.messages, task.model, null, onDelta, { signal: ac.signal });
          finished = true;
          post({ type: "TASK_DONE" });
          return;
        } catch (err2) {
          if (ac.signal.aborted || err2.aborted) { finished = true; return; }
          finished = true;
          post({ type: "TASK_ERROR", error: String((err2 && err2.message) || err2) });
          return;
        }
      }
      finished = true;
      post({ type: "TASK_ERROR", error: String((err && err.message) || err) });
    }
  });
});

/* ═══════════════════════════════════════════
 * SIDE PANEL CHAT — streaming over a long-lived Port
 * Mirrors CHAT_SEND (init/refresh page context, optional pro screenshot, chatState
 * memory) but streams the reply token-by-token via streamLLMText instead of
 * buffering it. The panel opens a "wa-chat" port and posts { type:"CHAT_STREAM" }.
 * ═══════════════════════════════════════════ */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "wa-chat") return;

  const ac = new AbortController();
  let finished = false;
  let handled = false;

  port.onDisconnect.addListener(() => { if (!finished) ac.abort(); });

  port.onMessage.addListener(async (msg) => {
    if (!msg || msg.type !== "CHAT_STREAM" || handled) return;
    handled = true; // one turn per port

    const post = (m) => { try { port.postMessage(m); } catch { /* port closed */ } };
    const text = msg.text;
    const tabId = (msg.tabId != null) ? msg.tabId : null;

    if (!text) { post({ type: "CHAT_ERROR", error: "Empty message." }); finished = true; return; }

    try {
      await loadConfig();
      if (!agentState.endpoint || !agentState.model) {
        post({ type: "CHAT_ERROR", error: "No AI provider is configured yet. Open Settings and set up a model first." });
        finished = true; return;
      }

      // Same context handling as CHAT_SEND: init on first turn, else refresh if the
      // user navigated or switched tabs (keeps the conversation intact).
      if (!chatState.active) {
        const initResult = await initChat(tabId);
        if (!initResult.success) { post({ type: "CHAT_ERROR", error: initResult.error || "Couldn't read this page." }); finished = true; return; }
      } else {
        await refreshChatContextIfChanged(tabId);
      }

      let screenshot = null;
      // Auto: visual pages (PDF/canvas) always need one; otherwise attach when
      // the question itself is about something visual.
      if ((chatState.pdfMode || chatNeedsScreenshot(text)) && tabId != null) {
        try { screenshot = await captureScreenshot(tabId); } catch { screenshot = null; }
      }

      chatState.messages.push({ role: "user", content: text });

      let streamedAny = false;
      const onDelta = (d) => { streamedAny = true; post({ type: "CHAT_DELTA", delta: d }); };

      let full = "";
      try {
        full = await streamLLMText(chatState.messages, agentState.model, screenshot, onDelta, { signal: ac.signal });
      } catch (err) {
        if (ac.signal.aborted || err.aborted) { finished = true; return; }
        // Text-only model rejected the pro screenshot before any tokens → retry text-only.
        const imageMaybeRejected = screenshot && !streamedAny &&
          (err.httpStatus === 400 || /image|vision|multimodal|unsupported|not\s*support/i.test(err.message || ""));
        if (imageMaybeRejected) {
          full = await streamLLMText(chatState.messages, agentState.model, null, onDelta, { signal: ac.signal });
        } else {
          finished = true;
          post({ type: "CHAT_ERROR", error: String((err && err.message) || err) });
          return;
        }
      }

      chatState.messages.push({ role: "assistant", content: full });
      if (chatState.messages.length > 21) {
        const system = chatState.messages[0];
        chatState.messages = [system, ...chatState.messages.slice(-20)];
      }
      pushHistoryQueue({ type: "chat", userInput: text, summary: full });

      finished = true;
      post({ type: "CHAT_DONE", content: full });
    } catch (err) {
      if (ac.signal.aborted) { finished = true; return; }
      finished = true;
      post({ type: "CHAT_ERROR", error: String((err && err.message) || err) });
    }
  });
});

// LLMs frequently emit scheme-less URLs ("youtube.com") — chrome.tabs.create/update
// resolve those relative to the extension origin and throw. Prepend https://.
function normalizeNavUrl(url) {
  if (!url) return url;
  const u = String(url).trim();
  if (/^(https?|file|ftp|chrome|edge|brave|about):/i.test(u)) return u;
  if (/^[\w-]+(\.[\w-]+)+/.test(u)) return "https://" + u;
  return u;
}

// Reconstruct selector from id + normalize URLs for LLM-produced actions
function resolveActionSelector(action) {
  if (!action) return;
  // Tab actions take a real browser tabId — models sometimes put it in "id",
  // which would otherwise collide with the element-id machinery below.
  if (TAB_ACTIONS.has(action.action)) {
    if (action.tabId == null && action.id != null) action.tabId = action.id;
    delete action.id;
  }
  if (action.id != null && !action.selector) {
    action.selector = `[data-agent-id="${action.id}"]`;
  }
  if (action.url) action.url = normalizeNavUrl(action.url);
  if (action.action === "plan" && Array.isArray(action.steps)) {
    action.steps.forEach(step => {
      if (step.id != null && !step.selector) {
        step.selector = `[data-agent-id="${step.id}"]`;
      }
      if (step.url) step.url = normalizeNavUrl(step.url);
    });
  }
}

function parseActionJSON(raw) {
  // Try direct parse
  try {
    const p = JSON.parse(raw);
    if (p.action) return p;
  } catch {}

  // Strip markdown fences if present
  const stripped = raw.replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim();
  try {
    const p = JSON.parse(stripped);
    if (p.action) return p;
  } catch {}

  // Regex extract — find the outermost balanced braces containing "action"
  const m = raw.match(/\{[\s\S]*?"action"\s*:\s*"[\s\S]*?\}/);
  if (m) {
    try {
      const p = JSON.parse(m[0]);
      if (p.action) return p;
    } catch {}
  }

  // FAILED: return a special marker so we can escalate to vision
  return { _parseFailed: true, _rawContent: raw };
}

/* ═══════════════════════════════════════════
 * ESCALATION DETECTION (v2 — more aggressive, no 300 cap)
 * ═══════════════════════════════════════════ */

function checkEscalation(action, result, prevEntry, pageState) {
  // T0: JSON parse failure — LLM returned garbage
  if (action._parseFailed) {
    return { should: true, reason: "DOM LLM returned unparseable response. Switching to vision. Raw: " + (action._rawContent || "").slice(0, 100) };
  }

  // T1: LLM explicitly confused — but a DELIBERATE stop (payment/password wall,
  // explicit manual steps for the user) is the agent following its safety rules:
  // let it through so the run terminates gracefully instead of re-asking vision.
  if (action.action === "error" && !isDeliberateStop(action)) {
    return { should: true, reason: 'DOM LLM gave up: "' + (action.reason || "unknown") + '". Trying vision.' };
  }

  // T2: Execution failed (selector not found, element missing, etc.)
  if (result && !result.success) {
    return { should: true, reason: 'Action "' + action.action + '" failed: ' + (result.error || "unknown") + ". Switching to vision." };
  }

  // T3: Hallucinated id — id doesn't match any known element
  // (tab actions carry a browser tabId, not an element id — exempt)
  if (action.id != null && !TAB_ACTIONS.has(action.action) && pageState && pageState.elements) {
    const idExists = pageState.elements.some(el => String(el.id) === String(action.id));
    if (!idExists) {
      return { should: true, reason: "LLM used non-existent element id: " + action.id + ". Likely hallucinating. Switching to vision." };
    }
  }

  // T4: Repeated identical action — scan last 4 entries (not just prev)
  // Catches patterns like: type "X" → key Enter → type "X" (duplicate separated by Enter)
  if (agentState.history.length > 0) {
    const recentEntries = agentState.history.slice(-4);
    for (let ri = recentEntries.length - 1; ri >= 0; ri--) {
      const pe = recentEntries[ri];
      const same = pe.action === action.action;
      const sameSel = (action.id != null && String(pe.id) === String(action.id)) || (action.selector && pe.selector === action.selector);
      const sameUrl = action.url && pe.url === action.url;
      const sameVal = action.value && pe.value === action.value && action.action === "type";
      const sameDir = action.direction && pe.direction === action.direction && action.action === "scroll";
      const sameCoords = pe.mode === "vision" && action.x != null && pe.x != null &&
        Math.abs(action.x - pe.x) < 10 && Math.abs(action.y - pe.y) < 10;
      // Typing a DIFFERENT value into the same field is legitimate (e.g. a second
      // search in the same box) — only count "type" as a repeat if the value matches.
      const typeValOk = action.action !== "type" || pe.value === action.value;

      if (same && ((sameSel && typeValOk) || sameUrl || sameVal || (sameCoords && typeValOk))) {
        return { should: true, reason: "Agent repeated: " + action.action + (action.id != null ? " on element #" + action.id : sameCoords ? " at (" + action.x + "," + action.y + ")" : "") + " (matched step " + pe.step + "). Likely stuck. Switching to vision." };
      }
    }
    // Scroll direction check (3+ same-direction scrolls)
    if (prevEntry && prevEntry.action === "scroll" && action.action === "scroll" &&
        prevEntry.direction === action.direction && prevEntry.result === "success") {
      const lastTwo = agentState.history.slice(-2);
      if (lastTwo.length >= 2 && lastTwo.every(h => h.action === "scroll" && h.direction === action.direction)) {
        return { should: true, reason: "Scrolled " + action.direction + " 3+ times — content might not be scrollable or goal element not found. Switching to vision." };
      }
    }
  }

  // T4b: Window-based cycle detection — same action+target appeared 2+ times in last 6 steps.
  // Catches A-B-A oscillation and A-B-C-A-B-A patterns that T4 misses.
  const last6 = agentState.history.slice(-6);
  // For "type", the value is part of the identity — retyping a DIFFERENT value
  // into the same field (a second search) is not a cycle.
  const cycleKey = (a) => a.action + "|" +
    (a.id != null ? String(a.id) : a.selector || a.url || (a.value ? a.value.slice(0, 30) : "") || "") +
    (a.action === "type" ? "|" + String(a.value || "").slice(0, 30) : "") +
    // Tab actions must be keyed by WHICH tab — otherwise switching between two
    // different tabs (a legit compare workflow) false-positives as a cycle.
    (TAB_ACTIONS.has(a.action) ? "|" + String(a.tabId != null ? a.tabId : (a.tabTarget != null ? a.tabTarget : "")) : "");
  const currentKey = cycleKey(action);
  const repeatCount = last6.filter(h => cycleKey(h) === currentKey).length;
  // read_page/copy are informational and self-guarded at dispatch — their keys
  // carry no target, so the window check would false-positive on legit re-use.
  const cycleExempt = action.action === "read_page" || action.action === "copy";
  if (!cycleExempt && (repeatCount >= 2 || (repeatCount >= 1 && action.action === "type"))) {
    return { should: true, reason: '"' + action.action + '" on same target repeated ' + (repeatCount + 1) + '\u00d7 in last ' + (last6.length + 1) + ' steps \u2014 cycle detected. Switching to vision.' };
  }

  // T4c: No-progress detection — 5+ successful click/type actions but zero stateAfter changes.
  // Catches silent loops where the agent keeps clicking the wrong elements.
  const last5 = agentState.history.slice(-5);
  if (last5.length >= 5 &&
      last5.every(h => (h.action === "click" || h.action === "type") &&
                       h.result === "success" && !h.stateAfter && !h.effectObserved)) {
    return { should: true, reason: "5 consecutive actions with no observable effect \u2014 silent loop detected. Switching to vision." };
  }

  // T4d: URL stagnation — same URL for 5+ steps with no state changes at all.
  if (agentState.history.length >= 5) {
    const recent5 = agentState.history.slice(-5);
    const urls = recent5.map(h => h.pageUrl).filter(Boolean);
    const allSameUrl = urls.length >= 5 && urls.every(u => u === urls[0]);
    const noChanges = recent5.every(h => !h.stateAfter && !h.effectObserved && !h.urlChanged);
    if (allSameUrl && noChanges) {
      return { should: true, reason: "URL unchanged for 5+ steps with no observable changes \u2014 agent appears stuck." };
    }
  }

  // T4e: Selector oscillation — cycling through ≤3 selectors in 6+ click/type actions.
  if (agentState.history.length >= 6) {
    const last8 = agentState.history.slice(-8);
    const clickTypes = last8.filter(h => h.action === "click" || h.action === "type");
    if (clickTypes.length >= 6) {
      const targets = new Set(clickTypes.map(h => h.id != null ? String(h.id) : h.selector).filter(Boolean));
      if (targets.size <= 3 && targets.size > 0) {
        return { should: true, reason: "Cycling through " + targets.size + " elements in last " + clickTypes.length + " actions \u2014 oscillation detected." };
      }
    }
  }

  return { should: false, reason: "" };
}

// Deliberate stops (payment/password/OTP walls, explicit manual steps) are the
// agent obeying its safety rules — they must terminate the run gracefully, not
// trigger a vision escalation that re-asks the same question three more times.
function isDeliberateStop(action) {
  if (!action || action.action !== "error") return false;
  if (action.manual_steps) return true;
  return /payment|password|pin\b|card|upi|billing|otp|captcha|2fa|verification code|sign.?in required|log.?in required/i.test(action.reason || "");
}

function stepFailed(action, result) {
  if (!action || action._parseFailed) return true;
  if (action.action === "error") return true;
  if (action.action === "done") return false;
  if (result && !result.success) return true;
  if (!result) return true;
  return false;
}

function validateVisionAction(action, hasSoM) {
  if (action.action === "drag") {
    const nums = [action.x, action.y, action.x2, action.y2];
    if (!nums.every(v => typeof v === "number" && isFinite(v))) {
      return 'Vision "drag" needs numeric x, y, x2 and y2.';
    }
    return null;
  }
  if (action.action === "click" || action.action === "type" ||
      action.action === "double_click" || action.action === "right_click") {
    const hasElement = action.element != null;
    const hasCoords  = action.x != null && action.y != null;
    if (hasSoM && !hasElement && !hasCoords) {
      return 'SoM is active — use an element number or provide x/y coordinates for unnumbered targets.';
    }
    if (!hasElement && !hasCoords) {
      return 'Vision model returned "' + action.action + '" without element number or x/y coordinates.';
    }
    if (hasCoords && !hasElement) {
      if (typeof action.x !== "number" || typeof action.y !== "number") {
        return "Non-numeric coordinates: x=" + action.x + ", y=" + action.y;
      }
      if (action.x < 0 || action.y < 0) {
        return "Negative coordinates: (" + action.x + ", " + action.y + ")";
      }
    }
  }
  if (action.action === "type" && !action.value) {
    return 'Vision "type" action has no value.';
  }
  if ((action.action === "click" || action.action === "type") && action.selector && action.x == null && action.element == null) {
    return 'Vision model returned selector "' + action.selector + '" instead of element number or coordinates.';
  }
  return null;
}

/* ═══════════════════════════════════════════
 * CDP ACTION DISPATCH (trusted events)
 * ═══════════════════════════════════════════ */

async function getElementCenter(tabId, selector, hints, frameId) {
  const ok = await ensureContentScript(tabId);
  if (!ok) throw new Error("Content script not available for bounds query.");
  const resp = await sendToTabRobust(tabId, { type: "GET_ELEMENT_BOUNDS", selector, hints: hints || {} }, frameId || 0);
  if (!resp || !resp.success) throw new Error((resp && resp.error) || "Could not get element bounds");
  const b = resp.bounds;
  return {
    x: b.x + b.w / 2,
    y: b.y + b.h / 2,
    bounds: b,
    tag: resp.tag,
    isInput: resp.isInput,
    isSelect: resp.isSelect,
    isContentEditable: resp.isContentEditable,
    isMedia: resp.isMedia,
    hasForm: resp.hasForm,
    type: resp.type
  };
}

async function getElementSnapshotAfter(tabId, selector, hints, frameId) {
  try {
    const resp = await sendToTabRobust(tabId, { type: "GET_ELEMENT_SNAPSHOT", selector, hints: hints || {} }, frameId || 0);
    return resp && resp.success ? resp : null;
  } catch { return null; }
}

// Read back a field's current value so we can VERIFY typed text actually stuck
// (React-controlled inputs and autocompletes routinely swallow inserted text).
async function readFieldValue(tabId, selector, hints, frameId) {
  try {
    const r = await sendToTab(tabId, { type: "READ_VALUE", selector: selector || null, hints: hints || null }, frameId || 0);
    return (r && r.success) ? r.value : null;
  } catch { return null; }
}

function valuesMatch(fieldValue, typed) {
  // Compare CONTENT only. Sites reformat while you type — phone masks insert
  // spaces, card fields insert dashes, autocompletes append " (XYZ)". Those
  // are NOT typing failures, so strip everything but letters/digits.
  const norm = s => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const t = norm(typed);
  if (!t) return true; // nothing comparable to verify (punctuation-only value)
  return norm(fieldValue).includes(t);
}

// Fallback typing: real per-character key events for inputs that ignore insertText
// Ask the content script to snap an approximate vision coordinate onto the
// interactive element beneath it. Returns null when unavailable (PDFs, iframes).
async function snapPoint(tabId, x, y, forInput) {
  try {
    const r = await sendToTab(tabId, { type: "SNAP_POINT", x: x, y: y, forInput: !!forInput }, 0);
    return (r && r.success) ? r : null;
  } catch { return null; }
}

async function cdpTypePerChar(text) {
  for (const ch of String(text)) {
    await cdpKeyPress(ch);
    await sleep(18);
  }
}

async function dispatchDOMActionCDP(tabId, action) {
  if (action.action === "navigate") {
    await chrome.tabs.update(tabId, { url: action.url });
    await waitForTabLoad(tabId);
    return { success: true, action: "navigate", url: action.url };
  }
  if (action.action === "done" || action.action === "error") {
    return { success: true, action: action.action };
  }
  if (action.action === "wait") {
    await sleep(action.ms || 1000);
    return { success: true, action: "wait" };
  }

  // For selector-based actions, resolve frameId for iframe elements
  let frameId = 0;
  let selector = action.selector;
  if (selector) {
    const m = selector.match(/\[data-agent-id="(\d+):(\d+)"\]/);
    if (m) {
      frameId = parseInt(m[1], 10);
      selector = `[data-agent-id="${m[2]}"]`;
    }
  }

  // Iframe elements: getElementCenter reports FRAME-local coordinates, but CDP
  // input events use MAIN-viewport coordinates — a CDP click would silently land
  // in the wrong place. Throw so the caller falls back to the synthetic path,
  // which dispatches events INSIDE the correct frame.
  if (frameId !== 0 && action.action !== "scroll") {
    throw new Error("iframe element — using in-frame dispatch");
  }

  // CDP shadow DOM elements — use stored bounds directly
  const isCDPShadow = selector && selector.startsWith("[cdp-shadow-node=");

  switch (action.action) {

    case "click": {
      let cx, cy;
      if (isCDPShadow) {
        // Get bounds from the element hints (attached by attachHints)
        const h = action._hints || {};
        if (h.bounds) { cx = h.bounds.x + h.bounds.w / 2; cy = h.bounds.y + h.bounds.h / 2; }
        else throw new Error("CDP shadow element has no bounds");
      } else {
        const info = await getElementCenter(tabId, selector, action._hints, frameId);
        cx = info.x; cy = info.y;
        // Media elements: still use content script for play/pause toggle (CDP click doesn't help with media API)
        if (info.isMedia) {
          return await sendToTabRobust(tabId, { type: "EXECUTE_ACTION", action: Object.assign({}, action, { selector }) }, frameId);
        }
      }
      await cdpHover(cx, cy);
      await sleep(50);
      await cdpClick(cx, cy);
      await sleep(100);
      const res = { success: true, action: "click", selector: action.selector, description: action.description || "" };
      if (!isCDPShadow) {
        const after = await getElementSnapshotAfter(tabId, selector, action._hints, frameId);
        if (after && after.snapshot) res.stateAfter = after.snapshot;
      }
      res.effectObserved = true;
      return res;
    }

    case "type": {
      const info = await getElementCenter(tabId, selector, action._hints, frameId);
      // ContentEditable: fall back to content script (execCommand is simpler)
      if (info.isContentEditable) {
        return await sendToTabRobust(tabId, { type: "EXECUTE_ACTION", action: Object.assign({}, action, { selector }) }, frameId);
      }
      // Click to focus
      await cdpClick(info.x, info.y);
      await sleep(150);
      // Select all existing text and delete it
      await cdpSelectAll();
      await sleep(50);
      await cdpKeyPress("Backspace");
      await sleep(50);
      // Type the value
      await cdpType(action.value);
      await sleep(80);

      // VERIFY the text stuck; retry once with real per-character keystrokes
      let readBack = await readFieldValue(tabId, selector, action._hints, frameId);
      if (readBack != null && !valuesMatch(readBack, action.value)) {
        // Framework-controlled inputs settle their value a tick later —
        // re-read once before doing anything destructive.
        await sleep(250);
        readBack = await readFieldValue(tabId, selector, action._hints, frameId);
      }
      if (readBack != null && !valuesMatch(readBack, action.value)) {
        await cdpSelectAll(); await sleep(40);
        await cdpKeyPress("Backspace"); await sleep(40);
        await cdpTypePerChar(action.value);
        await sleep(80);
        readBack = await readFieldValue(tabId, selector, action._hints, frameId);
        if (readBack != null && !valuesMatch(readBack, action.value)) {
          return { success: false, action: "type", selector: action.selector, value: action.value,
                   error: "Typed text did not stick in the field (value mismatch after keystroke retry)." };
        }
      }

      // Submit if requested
      if (action.then_submit) {
        await sleep(100);
        await cdpKeyPress("Enter");
      }
      await sleep(100);
      const typeRes = { success: true, action: "type", selector: action.selector, value: action.value };
      if (readBack != null) { typeRes.effectObserved = true; typeRes.stateAfter = { fieldValueVerified: true }; }
      return typeRes;
    }

    case "select": {
      // Native SELECT: fall back to content script (CDP doesn't help with select dropdowns)
      const info = await getElementCenter(tabId, selector, action._hints, frameId);
      if (info.isSelect) {
        return await sendToTabRobust(tabId, { type: "EXECUTE_ACTION", action: Object.assign({}, action, { selector }) }, frameId);
      }
      // Custom dropdown: click to open
      await cdpClick(info.x, info.y);
      await sleep(300);
      return { success: true, action: "select", selector: action.selector, note: "Clicked custom dropdown to open." };
    }

    case "double_click": {
      const info = await getElementCenter(tabId, selector, action._hints, frameId);
      await cdpHover(info.x, info.y);
      await sleep(50);
      await cdpDoubleClick(info.x, info.y);
      await sleep(100);
      const dcRes = { success: true, action: "double_click", selector: action.selector, description: action.description || "" };
      const dcAfter = await getElementSnapshotAfter(tabId, selector, action._hints, frameId);
      if (dcAfter && dcAfter.snapshot) dcRes.stateAfter = dcAfter.snapshot;
      return dcRes;
    }

    case "right_click": {
      const info = await getElementCenter(tabId, selector, action._hints, frameId);
      await cdpHover(info.x, info.y);
      await sleep(50);
      await cdpRightClick(info.x, info.y);
      await sleep(150);
      return { success: true, action: "right_click", selector: action.selector, description: action.description || "" };
    }

    case "paste": {
      // Bulk text insert — one operation instead of keystrokes. Rich editors
      // (contenteditable) go through the content script's execCommand path.
      const info = await getElementCenter(tabId, selector, action._hints, frameId);
      if (info.isContentEditable) {
        return await sendToTabRobust(tabId, { type: "EXECUTE_ACTION", action: Object.assign({}, action, { selector }) }, frameId);
      }
      await cdpClick(info.x, info.y);
      await sleep(150);
      await cdpSelectAll();
      await sleep(50);
      await cdpKeyPress("Backspace");
      await sleep(50);
      await cdpType(action.value); // Input.insertText — instant bulk insert
      await sleep(80);
      const pReadBack = await readFieldValue(tabId, selector, action._hints, frameId);
      const pNorm = s => String(s == null ? "" : s).replace(/\s+/g, " ").trim().toLowerCase();
      if (pReadBack != null && !pNorm(pReadBack).includes(pNorm(action.value).slice(0, 60))) {
        // Didn't stick — let the content script's insertText path try instead
        return await sendToTabRobust(tabId, { type: "EXECUTE_ACTION", action: Object.assign({}, action, { selector }) }, frameId);
      }
      if (action.then_submit) { await sleep(100); await cdpKeyPress("Enter"); }
      return { success: true, action: "paste", selector: action.selector, value: action.value, effectObserved: pReadBack != null };
    }

    case "drag": {
      const from = await getElementCenter(tabId, selector, action._hints, frameId);
      let tx = action.x2, ty = action.y2;
      if (action.to_id != null) {
        const toInfo = await getElementCenter(tabId, `[data-agent-id="${action.to_id}"]`, null, frameId);
        tx = toInfo.x; ty = toInfo.y;
      }
      if (tx == null || ty == null) throw new Error("drag needs to_id or x2/y2 target coordinates");
      await cdpDrag(from.x, from.y, tx, ty);
      await sleep(200);
      return { success: true, action: "drag", selector: action.selector, description: action.description || "", stateAfter: { draggedTo: Math.round(tx) + "," + Math.round(ty) } };
    }

    case "key": {
      if (selector) {
        const info = await getElementCenter(tabId, selector, action._hints, frameId);
        await cdpClick(info.x, info.y);
        await sleep(50);
      }
      await cdpKeyPress(action.key);
      return { success: true, action: "key", key: action.key };
    }

    case "hover": {
      const info = await getElementCenter(tabId, selector, action._hints, frameId);
      await cdpHover(info.x, info.y);
      await sleep(200);
      return { success: true, action: "hover", selector: action.selector };
    }

    case "scroll": {
      const dir = action.direction || "down";
      const amt = action.amount || 400;
      const pageInfo = await getPageInfo(tabId);
      const cx = pageInfo.viewportWidth / 2;
      const cy = pageInfo.viewportHeight / 2;
      const deltaY = (dir === "up") ? -amt : (dir === "down") ? amt : 0;
      const deltaX = (dir === "left") ? -amt : (dir === "right") ? amt : 0;
      await cdpScroll(cx, cy, deltaX, deltaY);
      await sleep(300);
      return { success: true, action: "scroll", direction: dir };
    }

    default:
      throw new Error("Unsupported CDP action: " + action.action);
  }
}

async function dispatchVisionActionCDP(tabId, action) {
  if (action.action === "navigate") {
    await chrome.tabs.update(tabId, { url: action.url });
    await waitForTabLoad(tabId);
    return { success: true, action: "navigate", url: action.url };
  }
  if (action.action === "done" || action.action === "error") {
    return { success: true, action: action.action };
  }
  if (action.action === "wait") {
    await sleep(action.ms || 1000);
    return { success: true, action: "wait" };
  }

  // SoM-resolved actions (have _somSelector) — use DOM CDP path
  if (action._somSelector) {
    const domAction = { action: action.action, selector: action._somSelector, _hints: {} };
    if (action.value != null) domAction.value = action.value;
    if (action.then_submit) domAction.then_submit = action.then_submit;
    if (action.description) domAction.description = action.description;
    try {
      return await dispatchDOMActionCDP(tabId, domAction);
    } catch (err) {
      // SoM selector stale — fall through to coordinate click
      if (action._somFallbackX != null) {
        broadcastLog({ kind: "system", label: "CDP SoM Fallback → coords", data: { x: action._somFallbackX, y: action._somFallbackY } });
      } else {
        throw err;
      }
    }
  }

  // Coordinate-based actions
  switch (action.action) {
    case "click": {
      let x = action._somFallbackX != null ? action._somFallbackX : action.x;
      let y = action._somFallbackY != null ? action._somFallbackY : action.y;
      if (x == null || y == null) throw new Error("No coordinates for vision click");
      // Snap the model's approximate point to the interactive element under it,
      // and learn WHAT we're about to hit for the history feedback.
      const snap = await snapPoint(tabId, x, y, false);
      if (snap && snap.snapped) { x = snap.x; y = snap.y; }
      await cdpHover(x, y);
      await sleep(50);
      await cdpClick(x, y);
      const res = { success: true, action: "click", x, y, description: action.description || "" };
      // Knowing WHAT we hit is target feedback, NOT evidence the click had an
      // effect — never set effectObserved here or loop detectors go blind.
      if (snap && snap.tag) { res.clickedTag = snap.tag; res.clickedText = snap.text || ""; }
      return res;
    }
    case "type": {
      let x = action._somFallbackX != null ? action._somFallbackX : action.x;
      let y = action._somFallbackY != null ? action._somFallbackY : action.y;
      if (x == null || y == null) throw new Error("No coordinates for vision type");
      // Snap onto the actual input element near the model's point
      const tSnap = await snapPoint(tabId, x, y, true);
      if (tSnap && tSnap.snapped) { x = tSnap.x; y = tSnap.y; }

      // Click to focus the input
      await cdpClick(x, y);
      await sleep(150);

      // Verify an editable element is focused before Ctrl+A (prevents selecting entire page)
      var focusCheck;
      try { focusCheck = await sendToTabRobust(tabId, { type: "CHECK_FOCUS" }); } catch { focusCheck = null; }

      if (focusCheck && focusCheck.editable) {
        await cdpSelectAll();
        await sleep(50);
        await cdpKeyPress("Backspace");
        await sleep(50);
      } else {
        // Click missed the input — retry
        broadcastLog({ kind: "warn", label: "Vision Type: Focus Miss", data: { x, y, focused: focusCheck } });
        await cdpClick(x, y);
        await sleep(150);
        try { focusCheck = await sendToTabRobust(tabId, { type: "CHECK_FOCUS" }); } catch { focusCheck = null; }
        if (focusCheck && focusCheck.editable) {
          await cdpSelectAll();
          await sleep(50);
          await cdpKeyPress("Backspace");
          await sleep(50);
        }
        // If still not focused, type anyway (best effort)
      }

      await cdpType(action.value);
      await sleep(80);

      // VERIFY against the focused element; retry once with real keystrokes
      let vReadBack = await readFieldValue(tabId, null, null, 0);
      if (vReadBack != null && !valuesMatch(vReadBack, action.value)) {
        await sleep(250); // controlled inputs settle a tick later — re-read first
        vReadBack = await readFieldValue(tabId, null, null, 0);
      }
      if (vReadBack != null && !valuesMatch(vReadBack, action.value)) {
        await cdpSelectAll(); await sleep(40);
        await cdpKeyPress("Backspace"); await sleep(40);
        await cdpTypePerChar(action.value);
        await sleep(80);
        vReadBack = await readFieldValue(tabId, null, null, 0);
        if (vReadBack != null && !valuesMatch(vReadBack, action.value)) {
          return { success: false, action: "type", x, y, value: action.value,
                   error: "Typed text did not stick in the focused field (value mismatch after retry)." };
        }
      }

      if (action.then_submit) {
        await sleep(100);
        await cdpKeyPress("Enter");
      }
      return { success: true, action: "type", x, y, value: action.value, description: action.description || "",
               effectObserved: vReadBack != null };
    }
    case "key": {
      await cdpKeyPress(action.key);
      return { success: true, action: "key", key: action.key };
    }
    case "hover": {
      const x = action.x != null ? action.x : 0;
      const y = action.y != null ? action.y : 0;
      await cdpHover(x, y);
      return { success: true, action: "hover", x, y };
    }
    case "double_click": {
      let x = action.x, y = action.y;
      if (x == null || y == null) throw new Error("No coordinates for vision double_click");
      const dSnap = await snapPoint(tabId, x, y, false);
      if (dSnap && dSnap.snapped) { x = dSnap.x; y = dSnap.y; }
      await cdpHover(x, y);
      await sleep(50);
      await cdpDoubleClick(x, y);
      const dRes = { success: true, action: "double_click", x, y, description: action.description || "" };
      if (dSnap && dSnap.tag) { dRes.clickedTag = dSnap.tag; dRes.clickedText = dSnap.text || ""; }
      return dRes;
    }
    case "right_click": {
      let x = action.x, y = action.y;
      if (x == null || y == null) throw new Error("No coordinates for vision right_click");
      const rSnap = await snapPoint(tabId, x, y, false);
      if (rSnap && rSnap.snapped) { x = rSnap.x; y = rSnap.y; }
      await cdpRightClick(x, y);
      const rRes = { success: true, action: "right_click", x, y, description: action.description || "" };
      if (rSnap && rSnap.tag) { rRes.clickedTag = rSnap.tag; rRes.clickedText = rSnap.text || ""; }
      return rRes;
    }
    case "drag": {
      if (action.x == null || action.y == null || action.x2 == null || action.y2 == null) {
        throw new Error("Vision drag needs x, y, x2 and y2");
      }
      // Snap only the START point (grab handles are small); the end is a position
      let sx = action.x, sy = action.y;
      const gSnap = await snapPoint(tabId, sx, sy, false);
      if (gSnap && gSnap.snapped) { sx = gSnap.x; sy = gSnap.y; }
      await cdpDrag(sx, sy, action.x2, action.y2);
      await sleep(200);
      return { success: true, action: "drag", x: sx, y: sy, stateAfter: { draggedTo: action.x2 + "," + action.y2 } };
    }
    case "scroll": {
      let cx = 400, cy = 300;
      try {
        const pageInfo = await getPageInfo(tabId);
        cx = pageInfo.viewportWidth / 2;
        cy = pageInfo.viewportHeight / 2;
      } catch {
        // No content script (e.g. PDF viewer) — use the tab's own dimensions.
        try {
          const tab = await chrome.tabs.get(tabId);
          cx = (tab.width || 800) / 2;
          cy = (tab.height || 600) / 2;
        } catch { /* keep defaults */ }
      }
      const dir = action.direction || "down";
      const amt = action.amount || 400;
      const deltaY = (dir === "up") ? -amt : (dir === "down") ? amt : 0;
      const deltaX = (dir === "left") ? -amt : (dir === "right") ? amt : 0;
      await cdpScroll(cx, cy, deltaX, deltaY);
      return { success: true, action: "scroll", direction: dir };
    }
    default:
      throw new Error("Unsupported CDP vision action: " + action.action);
  }
}

/* ═══════════════════════════════════════════
 * ACTION DISPATCH (synthetic fallback)
 * ═══════════════════════════════════════════ */

// ── Agent notepad: run-scoped working memory. Notes survive tab switches,
// navigations, and tier changes; they're injected into every prompt. ──
function saveAgentNote(action) {
  const txt = String(action.value || action.text || action.reason || "").trim().slice(0, 300);
  if (!txt) return { success: false, action: "note", error: 'note needs a "value" — the fact to remember.' };
  agentState._notes = agentState._notes || [];
  if (agentState._notes.indexOf(txt) === -1) agentState._notes.push(txt);
  if (agentState._notes.length > 15) agentState._notes = agentState._notes.slice(-15);
  return { success: true, action: "note", stateAfter: { noted: txt.slice(0, 80), totalNotes: agentState._notes.length }, effectObserved: true };
}

function formatNotesForPrompt() {
  const notes = agentState._notes || [];
  if (notes.length === 0) return "";
  let block = "\n\nYOUR NOTEPAD (facts you saved with \"note\" — they persist across tabs and pages; use them for comparisons and your final summary):";
  for (let i = 0; i < notes.length; i++) block += "\n" + (i + 1) + ". " + notes[i];
  return block;
}

async function dispatchDOMAction(tabId, action) {
  // ── note: pure state op, touches no page ──
  if (action.action === "note") return saveAgentNote(action);

  // ── read_page: put the page's content into the agent's context ──
  // BOTH sources, always: DOM text extraction (whole page, free) AND a vision
  // transcription of the visible screenshot (catches canvas/PDF/image content,
  // layout state, and anything extraction misses). Combined into one PAGE TEXT
  // block for the next prompts.
  if (action.action === "read_page") {
    let curUrl = "";
    try { curUrl = (await chrome.tabs.get(tabId)).url || ""; } catch {}
    // Reads include a viewport screenshot — re-reading after a scroll is
    // legit, so only refuse an exact repeat at the same scroll position.
    let scrollNow = -1;
    try { scrollNow = (await getPageInfo(tabId)).scrollY; } catch {}
    if (agentState._lastReading && agentState._lastReading.url === curUrl &&
        agentState._lastReading.scrollY === scrollNow) {
      return { success: false, action: "read_page", error: "You already read this page at this scroll position — its text is in the PAGE TEXT section of your context. Scroll first to read new content." };
    }

    // Source 1: extracted DOM text (whole page)
    let text = "";
    let srcUrl = curUrl;
    try {
      const summary = await capturePageSummary(tabId);
      text = String((summary && summary.text) || "").trim();
      if (summary && summary.url) srcUrl = summary.url;
    } catch { text = ""; }

    // Source 2: vision transcription of the visible screenshot
    let visText = "";
    const vm = agentState._visionUnsupported ? "" : (agentState.visionModel || "").trim();
    if (vm) {
      try {
        const shot = await captureScreenshot(tabId);
        if (shot) {
          let dsShot = shot;
          try {
            const pi = await getPageInfo(tabId);
            dsShot = await downscaleScreenshot(shot, pi.viewportWidth, pi.viewportHeight);
          } catch {
            try {
              const tab = await chrome.tabs.get(tabId);
              if (tab.width) dsShot = await downscaleScreenshot(shot, tab.width, tab.height || 800);
            } catch { /* full-res shot is fine too */ }
          }
          const focus = action.reason || agentState.goal || "";
          const read = await callLLM([
            { role: "system", content: "You read web pages from screenshots. Transcribe the visible information as plain text — names, numbers, prices, dates and labels VERBATIM. Ignore ads, cookie banners and browser chrome." + (focus ? " Pay special attention to anything related to: " + focus : "") },
            { role: "user", content: "Read this screenshot and report what the page says." }
          ], vm, "ReadPage-Vision", dsShot, { forceJson: false, timeout: 60000 });
          visText = String((read && read._rawContent) || "").trim();
        }
      } catch (e) {
        if (isImageRejectionError(e.message)) agentState._visionUnsupported = true;
      }
    }

    if (!text && !visText) throw new Error("Could not read this page — no extractable text and no visual read available.");

    // Combine: screenshot transcription first (it reflects what's actually on
    // screen right now), extracted text after (full-page depth).
    let combined = "";
    if (visText) combined += "[WHAT THE VISIBLE SCREEN SHOWS — vision transcription]\n" + visText.slice(0, 1800);
    if (text) combined += (combined ? "\n\n[FULL PAGE TEXT — extracted]\n" : "") + text.slice(0, combined ? 2200 : 3500);
    agentState._lastReading = { url: srcUrl || curUrl, text: combined, scrollY: scrollNow };
    return {
      success: true, action: "read_page",
      stateAfter: { readChars: combined.length, note: "page content added to your context (screenshot transcription + extracted text). Scroll and read_page again for content below the fold." },
      effectObserved: true
    };
  }

  // ── download: save a file via the browser's download manager ──
  if (action.action === "download") {
    let url = action.url || (action._hints && action._hints.href) || "";
    if (!url) { try { url = (await chrome.tabs.get(tabId)).url || ""; } catch {} }
    if (!url || !/^https?:/i.test(url)) return { success: false, action: "download", error: "No downloadable URL — give a direct file url or the id of a link element." };
    const dlId = await new Promise((resolve, reject) => {
      chrome.downloads.download({ url }, id => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(id);
      });
    });
    // Poll up to 20s for completion (don't block the run forever on big files)
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      const [item] = await chrome.downloads.search({ id: dlId });
      if (item && item.state === "complete") {
        agentState._lastDownloadPath = item.filename || "";
        const shortName = (item.filename || "").split(/[\\/]/).pop();
        return { success: true, action: "download", stateAfter: { downloaded: shortName }, effectObserved: true };
      }
      if (item && item.state === "interrupted") {
        return { success: false, action: "download", error: "Download interrupted: " + (item.error || "unknown") };
      }
    }
    return { success: true, action: "download", stateAfter: { downloading: "still in progress in the background" } };
  }

  // ── upload_file: defeat the native file picker via CDP setFileInputFiles ──
  if (action.action === "upload_file") {
    if (!debuggerState.attached || debuggerState.tabId !== tabId) {
      return { success: false, action: "upload_file", error: "File upload needs the debugger attached." };
    }
    let path = action.value || "";
    if (!path || /^last_download$/i.test(path)) path = agentState._lastDownloadPath || "";
    if (!path) return { success: false, action: "upload_file", error: "No file available — download a file first in this run, or the user must provide an absolute path in the goal." };
    if (!action.selector || /"\d+:\d+"/.test(action.selector)) {
      return { success: false, action: "upload_file", error: "upload_file needs the id of a file input on the main page (iframe inputs unsupported)." };
    }
    const { root } = await cdpSend("DOM.getDocument", { depth: 1 });
    const { nodeId } = await cdpSend("DOM.querySelector", { nodeId: root.nodeId, selector: action.selector });
    if (!nodeId) return { success: false, action: "upload_file", error: "File input not found: " + action.selector };
    await cdpSend("DOM.setFileInputFiles", { files: [path], nodeId: nodeId });
    const shortName = path.split(/[\\/]/).pop();
    return { success: true, action: "upload_file", stateAfter: { attachedFile: shortName }, effectObserved: true };
  }

  // scroll_to needs no trusted events — direct content-script path
  if (action.action === "scroll_to") {
    const okS = await ensureContentScript(tabId);
    if (!okS) throw new Error("Content script not available.");
    let sFrame = 0, sAction = action;
    if (action.selector) {
      const sm = action.selector.match(/\[data-agent-id="(\d+):(\d+)"\]/);
      if (sm) { sFrame = parseInt(sm[1], 10); sAction = Object.assign({}, action, { selector: `[data-agent-id="${sm[2]}"]` }); }
    }
    return await sendToTabRobust(tabId, { type: "EXECUTE_ACTION", action: sAction }, sFrame);
  }

  // Try CDP path first for trusted events
  if (debuggerState.attached && debuggerState.tabId === tabId) {
    try {
      return await dispatchDOMActionCDP(tabId, action);
    } catch (err) {
      broadcastLog({ kind: "system", label: "CDP Fallback", data: { error: err.message, action: action.action, fallback: "synthetic" } });
    }
  }
  // ── Synthetic event fallback (original code) ──
  if (action.action === "navigate") {
    await chrome.tabs.update(tabId, { url: action.url });
    await waitForTabLoad(tabId);
    return { success: true, action: "navigate", url: action.url };
  }
  if (action.action === "done" || action.action === "error") {
    return { success: true, action: action.action };
  }
  const ok = await ensureContentScript(tabId);
  if (!ok) throw new Error("Content script not available.");

  // Selectors for iframe elements are encoded as [data-agent-id="<frameId>:<agentId>"].
  // Parse out the frameId and strip the prefix before sending to the content script.
  let frameId = 0;
  let resolvedAction = action;
  if (action.selector) {
    const m = action.selector.match(/\[data-agent-id="(\d+):(\d+)"\]/);
    if (m) {
      frameId = parseInt(m[1], 10);
      resolvedAction = Object.assign({}, action, { selector: `[data-agent-id="${m[2]}"]` });
    }
  }

  return await sendToTabRobust(tabId, { type: "EXECUTE_ACTION", action: resolvedAction }, frameId);
}

async function dispatchVisionAction(tabId, action) {
  // note is a pure state op — no page interaction, works on any tier
  if (action.action === "note") return saveAgentNote(action);
  // "look" at the vision tier is a no-op — it's already looking at a screenshot
  if (action.action === "look") {
    return { success: true, action: "look", stateAfter: { note: "Already on the visual tier — the screenshot IS the look. Pick a concrete action." } };
  }
  // Try CDP path first for trusted events
  if (debuggerState.attached && debuggerState.tabId === tabId) {
    try {
      return await dispatchVisionActionCDP(tabId, action);
    } catch (err) {
      broadcastLog({ kind: "system", label: "CDP Vision Fallback", data: { error: err.message, action: action.action, fallback: "synthetic" } });
    }
  }
  // ── Synthetic event fallback (original code) ──
  if (action.action === "navigate") {
    await chrome.tabs.update(tabId, { url: action.url });
    await waitForTabLoad(tabId);
    return { success: true, action: "navigate", url: action.url };
  }
  if (action.action === "scroll" || action.action === "wait") {
    const ok = await ensureContentScript(tabId);
    if (!ok) throw new Error("Content script not available.");
    return await sendToTabRobust(tabId, { type: "EXECUTE_ACTION", action: action }, 0);
  }
  if (action.action === "done" || action.action === "error") {
    return { success: true, action: action.action };
  }
  if ((action.action === "click" || action.action === "type") && action._somSelector) {
    // SoM element number was resolved to a selector — use DOM dispatch (precise, scroll-safe).
    const ok = await ensureContentScript(tabId);
    if (!ok) throw new Error("Content script not available.");
    const domAction = { action: action.action, selector: action._somSelector };
    if (action.value != null) domAction.value = action.value;
    if (action.then_submit) domAction.then_submit = action.then_submit;
    if (action.description) domAction.description = action.description;
    const domResult = await sendToTabRobust(tabId, { type: "EXECUTE_ACTION", action: domAction }, 0);
    // If selector is stale (element re-rendered) fall back to stored center coords immediately.
    if (!domResult.success && action._somFallbackX != null) {
      broadcastLog({ kind: "system", label: "SoM Selector Fallback", data: { selector: action._somSelector, x: action._somFallbackX, y: action._somFallbackY } });
      const fallbackAction = Object.assign({}, action, { x: action._somFallbackX, y: action._somFallbackY });
      const iframeInfo = await checkVisionInsideIframe(tabId, fallbackAction.x, fallbackAction.y);
      const frameId = iframeInfo ? iframeInfo.frameId : 0;
      const frameAction = iframeInfo ? Object.assign({}, fallbackAction, { x: iframeInfo.relX, y: iframeInfo.relY }) : fallbackAction;
      return await sendToTabRobust(tabId, { type: "EXECUTE_VISION_ACTION", action: frameAction }, frameId);
    }
    return domResult;
  }
  if (action.action === "click" || action.action === "type") {
    const ok = await ensureContentScript(tabId);
    if (!ok) throw new Error("Content script not available.");

    // Check if the click/type coords land inside an iframe — if so, route to that frame
    // with coordinates translated to the iframe's local coordinate space.
    let targetFrameId = 0;
    let targetAction = action;
    const iframeInfo = await checkVisionInsideIframe(tabId, action.x, action.y);
    if (iframeInfo) {
      targetFrameId = iframeInfo.frameId;
      targetAction = Object.assign({}, action, { x: iframeInfo.relX, y: iframeInfo.relY });
      broadcastLog({ kind: "system", label: "Vision → iframe", data: { frameId: targetFrameId, relX: iframeInfo.relX, relY: iframeInfo.relY } });
    }

    return await sendToTabRobust(tabId, { type: "EXECUTE_VISION_ACTION", action: targetAction }, targetFrameId);
  }
  // key and hover: no iframe routing needed — dispatch to main frame
  if (action.action === "key" || action.action === "hover" ||
      action.action === "double_click" || action.action === "right_click") {
    const ok = await ensureContentScript(tabId);
    if (!ok) throw new Error("Content script not available.");
    return await sendToTabRobust(tabId, { type: "EXECUTE_VISION_ACTION", action }, 0);
  }
  if (action.action === "drag") {
    return { success: false, error: "Drag needs the debugger (CDP) — it isn't available right now." };
  }
  return { success: false, error: "Unknown vision action: " + action.action };
}

function waitForTabLoad(tabId, timeout) {
  timeout = timeout || 15000;
  return new Promise(resolve => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); resolve(); }, timeout);
    function fn(id, info) {
      if (id === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(fn);
        setTimeout(resolve, 400);
      }
    }
    chrome.tabs.onUpdated.addListener(fn);
  });
}

/* ═══════════════════════════════════════════
 * VISION — single attempt with configurable SoM cap
 * ═══════════════════════════════════════════ */

// Vision models frequently answer in NORMALIZED coordinate spaces — 0–1
// fractions or the Qwen/Gemini-style 0–1000 grid — no matter what the prompt
// says. Detect and rescale instead of clicking a "random" top-left point.
function normalizeVisionCoords(action, cssW, cssH) {
  const xs = [action.x, action.x2].filter(v => v != null).map(Number);
  const ys = [action.y, action.y2].filter(v => v != null).map(Number);
  if (xs.length === 0 || ys.length === 0) return action;
  const all = xs.concat(ys);
  if (!all.every(v => isFinite(v))) return action;

  let space = null;
  let fx = 1, fy = 1;
  const allFractional = all.every(v => v >= 0 && v <= 1) && all.some(v => v % 1 !== 0);
  const outOfBounds = xs.some(v => v > cssW) || ys.some(v => v > cssH);
  const fits1000 = all.every(v => v <= 1000);
  if (allFractional) {
    fx = cssW; fy = cssH; space = "0-1 fractions";
  } else if (outOfBounds && fits1000) {
    fx = cssW / 1000; fy = cssH / 1000; space = "0-1000 grid";
  }

  const clampX = v => Math.max(1, Math.min(Math.round(v), cssW - 2));
  const clampY = v => Math.max(1, Math.min(Math.round(v), cssH - 2));
  const upd = {};
  if (action.x != null) upd.x = clampX(Number(action.x) * fx);
  if (action.y != null) upd.y = clampY(Number(action.y) * fy);
  if (action.x2 != null) upd.x2 = clampX(Number(action.x2) * fx);
  if (action.y2 != null) upd.y2 = clampY(Number(action.y2) * fy);

  if (space) {
    broadcastLog({ kind: "system", label: "Vision Coords Rescaled", data: { from: { x: action.x, y: action.y, x2: action.x2, y2: action.y2 }, to: upd, detected: space, viewport: cssW + "x" + cssH } });
  }
  return Object.assign({}, action, upd);
}

// Ruler grid for the raw-coordinate tier: pixel estimates improve dramatically
// when the image carries its own labeled coordinate system.
async function drawCoordinateGrid(base64, w, h) {
  try {
    const blob = await (await fetch("data:image/png;base64," + base64)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    // Neutral dark ruler labels — deliberately NOT any SoM badge colour, so the
    // model can't mistake a ruler number (100, 200, …) for an element number.
    ctx.font = "bold 10px sans-serif";
    for (let gx = 100; gx < w; gx += 100) {
      ctx.fillStyle = "rgba(0,0,0,.14)";      ctx.fillRect(gx, 0, 1, h);
      ctx.fillStyle = "rgba(255,255,255,.20)"; ctx.fillRect(gx + 1, 0, 1, h);
      ctx.fillStyle = "rgba(15,23,42,0.82)"; ctx.fillRect(gx - 15, 2, 30, 13);
      ctx.fillStyle = "#E2E8F0"; ctx.textAlign = "center"; ctx.fillText(String(gx), gx, 12);
    }
    for (let gy = 100; gy < h; gy += 100) {
      ctx.fillStyle = "rgba(0,0,0,.14)";      ctx.fillRect(0, gy, w, 1);
      ctx.fillStyle = "rgba(255,255,255,.20)"; ctx.fillRect(0, gy + 1, w, 1);
      ctx.fillStyle = "rgba(15,23,42,0.82)"; ctx.fillRect(2, gy - 6, 32, 13);
      ctx.fillStyle = "#E2E8F0"; ctx.textAlign = "left"; ctx.fillText(String(gy), 5, gy + 4);
    }
    const out = await canvas.convertToBlob({ type: "image/png" });
    const buf = await out.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  } catch (e) {
    return base64; // grid is an enhancement — never block on it
  }
}

// HTTP error from a model that can't take image input (e.g. deepseek-chat,
// text-only OpenRouter/Ollama models). Retrying is futile — disable vision
// for the rest of the run and tell the user what to configure.
function isImageRejectionError(msg) {
  return /\b(4\d\d|500)\b/.test(msg || "") && /image|vision|multimodal/i.test(msg || "");
}

async function _attemptVisionOnce(tabId, goal, reason, vm, somCap = 60, preShot = null) {
  agentState._escalations = (agentState._escalations || 0) + 1;
  broadcastLog({ kind: "system", label: "Escalating to Vision", data: { reason: reason, visionModel: vm, provider: agentState.provider } });
  broadcastStatus({ status: "capturing", message: "Step " + agentState.step + ": Capturing screenshot…" });

  // A speculative screenshot may have been captured in parallel with the DOM
  // tier — use it when fresh, otherwise capture now.
  let rawScreenshot = null;
  if (preShot) { try { rawScreenshot = await preShot; } catch { rawScreenshot = null; } }
  if (!rawScreenshot) rawScreenshot = await captureScreenshot(tabId);
  if (!rawScreenshot) {
    broadcastLog({ kind: "error", label: "Vision Escalation Failed", data: { error: "Screenshot returned null" } });
    return null;
  }

  let pageInfo;
  try { pageInfo = await getPageInfo(tabId); }
  catch (err) {
    // No content script (PDF viewer / unscriptable page) — fall back to the
    // tab's own metadata so vision-only mode still works.
    try {
      const tab = await chrome.tabs.get(tabId);
      pageInfo = {
        url: tab.url || "", title: tab.title || "",
        viewportWidth: tab.width || 1280, viewportHeight: tab.height || 800,
        scrollY: 0, documentHeight: 0
      };
      broadcastLog({ kind: "system", label: "Vision (no content script)", data: { note: "Using tab dimensions for the coordinate space.", w: pageInfo.viewportWidth, h: pageInfo.viewportHeight } });
    } catch (e2) {
      broadcastLog({ kind: "error", label: "Vision Escalation Failed", data: { error: err.message } });
      return null;
    }
  }

  // Downscale screenshot to CSS viewport dimensions so image pixels = CSS pixels.
  const cssW = pageInfo.viewportWidth;
  const cssH = pageInfo.viewportHeight;
  const screenshot = await downscaleScreenshot(rawScreenshot, cssW, cssH);

  // Cache the clean shot: if this attempt fails WITHOUT dispatching anything
  // (parse failure, loop guard, resolve error), the page is unchanged and the
  // next tier can reuse it instead of re-capturing (captureVisibleTab is
  // rate-limited). Invalidated the moment an action is dispatched.
  agentState._visionShotCache = { shot: screenshot, url: pageInfo.url, t: Date.now() };

  broadcastLog({
    kind: "page_state",
    label: "Page Info (Vision)",
    data: {
      url: pageInfo.url, title: pageInfo.title,
      viewport: cssW + "x" + cssH,
      scroll: pageInfo.scrollY + "/" + pageInfo.documentHeight,
      mode: "vision — screenshot (CSS-scaled)"
    }
  });

  // ── Set-of-Marks: capture in-viewport elements and annotate the screenshot ──
  // The ruler grid goes on EVERY vision shot: numbered boxes cover only the
  // top-ranked elements, so unnumbered targets are clicked by raw coordinates
  // — the grid gives those clicks a reference frame.
  let somElements = [];
  let somTotal = 0;
  let visionScreenshot = await drawCoordinateGrid(screenshot, cssW, cssH);
  try {
    const pageState = await capturePageState(tabId);
    // Keep the WHAT CHANGED diff fresh on vision-only steps (sticky vision /
    // PDF paths skip the DOM tier, which normally computes it).
    const prevEntry = agentState.history.length > 0 ? agentState.history[agentState.history.length - 1] : null;
    agentState._pageDelta = computePageDelta(agentState._lastObs, pageState, prevEntry);
    agentState._lastObs = {
      url: pageState.url,
      title: pageState.title,
      count: pageState.totalCaptured || pageState.elements.length
    };
    // Exclude iframe elements: their bounds are in the IFRAME's coordinate
    // space, so numbered boxes would land in the wrong place on the main-frame
    // screenshot. Raw x/y clicks still reach iframes via coordinate translation.
    var viewportElements = (pageState.elements || []).filter(el => el.inViewport && el.bounds && !el.frameId);
    somTotal = viewportElements.length;
    somElements = rankElements(viewportElements, goal, cssH).slice(0, somCap);
    if (somElements.length > 0) {
      // Boxes go ON TOP of the gridded image so both reference systems coexist
      visionScreenshot = await annotateScreenshot(visionScreenshot, somElements, cssW, cssH);
      broadcastLog({ kind: "system", label: "Set-of-Marks", data: { elements: somElements.length, of: somTotal } });
    }
  } catch (err) {
    agentState._pageDelta = ""; // can't diff an uncapturable page — don't show a stale one
    broadcastLog({ kind: "system", label: "SoM Skipped", data: { error: err.message } });
  }

  // Send a small thumbnail of what the agent sees to the side panel (not stored
  // in agentState.logs — broadcast only, to keep memory flat).
  try {
    // 720px keeps the log preview actually inspectable (badge numbers and page
    // text stay readable) while staying well under message-size limits. The
    // MODEL gets the full-resolution visionScreenshot, not this copy.
    const thumbW = Math.min(720, cssW);
    const thumbH = Math.max(1, Math.round(cssH * (thumbW / cssW)));
    const thumb = await downscaleScreenshot(visionScreenshot, thumbW, thumbH);
    chrome.runtime.sendMessage({ type: "AGENT_VISION_SHOT", thumb: thumb, step: agentState.step }).catch(() => {});
  } catch { /* thumbnail is best-effort */ }

  // Refresh the open-tabs list — on PDF / sticky-vision paths the DOM tier
  // (which normally refreshes it) never ran this step.
  try { agentState._tabsSnapshot = await listOpenTabs(tabId); } catch { agentState._tabsSnapshot = []; }

  const msgs = buildVisionPrompt(goal, pageInfo, agentState.history, reason, somElements.length > 0 ? somElements : null);

  broadcastStatus({ status: "thinking", message: "Step " + agentState.step + ": Vision model (" + vm + ") analyzing…" });

  let action;
  try {
    action = await callLLM(msgs, vm, "Vision", visionScreenshot, { timeout: 125000 });
  } catch (err) {
    if (isImageRejectionError(err.message)) {
      agentState._visionUnsupported = true;
      broadcastLog({
        kind: "error", label: "Vision Model Rejected Image",
        data: { error: err.message, note: 'The model "' + vm + '" doesn\'t accept image input. Vision is disabled for the rest of this run — set a vision-capable model in Settings.' }
      });
      return null;
    }
    broadcastLog({ kind: "error", label: "Vision LLM Failed", data: { error: err.message } });
    return null;
  }

  // Handle parse failure — retry once before giving up
  if (action._parseFailed) {
    broadcastLog({ kind: "warn", label: "Vision Parse Failed, Retrying", data: { raw: action._rawContent } });
    try {
      action = await callLLM(msgs, vm, "Vision-Retry", visionScreenshot, { timeout: 60000 });
    } catch (retryErr) {
      broadcastLog({ kind: "error", label: "Vision Retry Also Failed", data: { error: retryErr.message } });
      return null;
    }
  }
  if (!action || action._parseFailed) {
    broadcastLog({ kind: "error", label: "Vision Response Unparseable", data: { raw: action ? action._rawContent : "" } });
    return null;
  }

  // Persist this step's reasoning — the next step (DOM or vision) reads it
  // as YOUR PREVIOUS REASONING, same continuity the DOM tier maintains.
  if (action._thinking) agentState.lastThinking = action._thinking;

  // Browser-level tab actions can't be dispatched as vision input events —
  // hand them back to the loop, which owns tab re-binding and the debugger.
  if (TAB_ACTIONS.has(action.action)) {
    return { action: action, result: null, historyEntry: null, _tabAction: true };
  }

  // Models frequently emit numbers as strings ("x": "512") — coerce before
  // validating so a stringly-typed but perfectly good action isn't rejected.
  for (const nk of ["x", "y", "x2", "y2", "element", "ms", "amount", "tabId"]) {
    if (typeof action[nk] === "string" && action[nk].trim() !== "" && isFinite(Number(action[nk]))) {
      action[nk] = Number(action[nk]);
    }
  }

  const validErr = validateVisionAction(action, somElements.length > 0);
  if (validErr) {
    broadcastLog({ kind: "error", label: "Vision Response Invalid", data: { error: validErr, action: action } });
    return null;
  }

  // Raw tier: an element number with no coordinates is meaningless (there are
  // no numbered boxes) — fail with a correctable message instead of throwing.
  if (action.element != null && somElements.length === 0 && action.x == null && action.y == null) {
    action = Object.assign({}, action, {
      _resolveError: "There are no numbered boxes on this screenshot — use x/y pixel coordinates read from the red grid labels."
    });
  }

  // ── Resolve element number → selector (preferred) or CSS coords fallback ──
  if (action.element != null && somElements.length > 0) {
    const el = somElements[action.element - 1];
    if (el) {
      if (el.selector) {
        const fbX = el.bounds ? Math.round(el.bounds.x + el.bounds.w / 2) : null;
        const fbY = el.bounds ? Math.round(el.bounds.y + el.bounds.h / 2) : null;
        action = Object.assign({}, action, { _somSelector: el.selector, _somFallbackX: fbX, _somFallbackY: fbY });
        broadcastLog({ kind: "system", label: "SoM Resolved (selector)", data: { element: action.element, selector: el.selector, text: el.text } });
      } else if (el.bounds) {
        action = Object.assign({}, action, {
          x: Math.round(el.bounds.x + el.bounds.w / 2),
          y: Math.round(el.bounds.y + el.bounds.h / 2)
        });
        broadcastLog({ kind: "system", label: "SoM Resolved (coords)", data: { element: action.element, cssX: action.x, cssY: action.y, text: el.text } });
      }
    } else if (action.x == null || action.y == null) {
      // Hallucinated / out-of-range box number with no coordinate fallback —
      // fail fast with a correctable message instead of dispatching NaN coords.
      broadcastLog({ kind: "warn", label: "SoM Element Out of Range", data: { element: action.element, max: somElements.length } });
      action = Object.assign({}, action, {
        _resolveError: "Element number " + action.element + " is not on the screenshot (valid: 1-" + somElements.length + "). Pick a number from the NUMBERED ELEMENTS list, or use x/y pixel coordinates."
      });
    }
  }
  // Raw x/y from the LLM: detect normalized coordinate spaces (0–1 / 0–1000)
  // and rescale to real viewport pixels, then clamp into bounds.
  if (!action._somSelector && (action.x != null || action.y != null)) {
    action = normalizeVisionCoords(action, cssW, cssH);
  }

  // ── Loop guard ──
  // Vision steps bypass the DOM tier's escalation detectors, so a click that
  // "succeeds" without doing anything could repeat at this tier forever. If the
  // PREVIOUS step was the same vision action on the same target, on the same
  // URL, with no observed effect — fail this attempt WITHOUT dispatching. The
  // loop then falls through to the next tier (SoM → raw coordinates), or ends
  // with a graceful progress report instead of burning steps.
  const prevVis = agentState.history.length > 0 ? agentState.history[agentState.history.length - 1] : null;
  if (prevVis && prevVis.mode === "vision" && prevVis.result === "success" &&
      prevVis.action === action.action && prevVis.pageUrl === pageInfo.url &&
      !prevVis.stateAfter && !prevVis.urlChanged) {
    const sameCoords = action.x != null && prevVis.x != null &&
      Math.abs(action.x - prevVis.x) < 12 && Math.abs(action.y - prevVis.y) < 12;
    const sameDesc = !!(action.description && prevVis.description &&
      String(action.description).trim().toLowerCase() === String(prevVis.description).trim().toLowerCase());
    const sameVal = action.action === "type" && !!action.value && prevVis.value === action.value;
    if (sameCoords || sameDesc || sameVal) {
      broadcastLog({
        kind: "system", label: "Vision Repeat Blocked",
        data: { action: action.action, target: action.description || (action.x != null ? "(" + action.x + "," + action.y + ")" : ""), note: "Same vision action on the same target as last step, with no visible effect — demoting to the next tier." }
      });
      return {
        action: action,
        result: { success: false, error: "Repeated the same vision action on the same target with no effect." },
        historyEntry: null
      };
    }
  }

  broadcastStatus({
    status: "acting",
    message: "Step " + agentState.step + ": Vision → " + action.action +
      (action.element != null ? " elem#" + action.element : "") +
      (action.x != null ? " at (" + action.x + "," + action.y + ") [CSS px]" : "")
  });

  let result;
  if (action._resolveError) {
    result = { success: false, error: action._resolveError };
  } else {
    agentState._visionShotCache = null; // about to act — the cached shot is stale
    try { result = await dispatchVisionAction(tabId, action); }
    catch (err) { result = { success: false, error: err.message }; }
  }

  broadcastLog({
    kind: "execution",
    label: "Vision Action: " + action.action + (action.x != null ? " @ (" + action.x + "," + action.y + ")" : ""),
    data: { action: action, result: result, mode: "vision_escalation" }
  });

  const entry = {
    step: agentState.step, action: action.action,
    result: result.success ? "success" : "failed",
    mode: "vision",
    pageUrl: pageInfo.url,
    pageTitle: pageInfo.title
  };
  if (action.x != null) { entry.x = action.x; entry.y = action.y; }
  if (action.description) entry.description = action.description;
  if (action.value) entry.value = action.value;
  if (action.url) entry.url = action.url;
  if (action.summary) entry.summary = action.summary;
  if (action.reason) entry.reason = action.reason;
  if (action.remaining) entry.remaining = action.remaining;
  if (action.completed) entry.completed = action.completed;
  if (action.manual_steps) entry.manual_steps = action.manual_steps;
  if (result.error) entry.error = result.error;
  if (result.clickedTag) entry.clickedTag = result.clickedTag;
  if (result.clickedText) entry.clickedText = result.clickedText;

  return { action: action, result: result, historyEntry: entry, somUsed: somElements.length, somTotal: somTotal };
}

/* ═══════════════════════════════════════════
 * CHAT MODE
 * ═══════════════════════════════════════════ */

// Capture the current page and build the chat system prompt for a tab.
// Returns { systemPrompt, summary, tabUrl, pageTitle, pageUrl, preview }.
// `summary` is null on Chrome-restricted pages (new tab, chrome://, etc.).
// Throws if a normal page's content can't be captured.
async function buildChatContextForTab(tabId) {
  let tabUrl = "";
  let tabTitle = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    tabUrl = tab.url || "";
    tabTitle = tab.title || "";
  } catch {}

  const historyQueue = await loadHistoryQueue();
  const openTabs = await listOpenTabs(tabId);

  // PDF — no extractable DOM text; chat runs on screenshots of the visible page.
  if (await isPdfTab(tabId, tabUrl)) {
    const summary = {
      url: tabUrl,
      title: tabTitle || "PDF document",
      text: "(This page is a PDF document. Its text cannot be extracted directly — instead, a screenshot of the currently visible part is attached to each user message. Answer from the screenshot. If the user asks about a part that isn't visible, ask them to scroll to it and ask again.)"
    };
    return {
      systemPrompt: buildChatSystemPrompt(summary, historyQueue, openTabs),
      summary,
      tabUrl,
      pageTitle: summary.title,
      pageUrl: tabUrl,
      preview: "PDF document — answering from screenshots",
      pdfMode: true
    };
  }

  // Chrome-restricted page — chat works without page context.
  if (isBlockedUrl(tabUrl)) {
    const systemPrompt = `You are a helpful AI assistant embedded in a browser extension. The user is on a browser internal page (like a new tab) with no web content to analyse — just answer as a general-purpose assistant.\n\nRULES:\n- Be conversational, direct, and helpful.\n- You may use **bold** and *italic* for emphasis, and bullet points (- item) for short lists.\n- This extension also has an "Agent mode" that can interact with websites. If the user asks you to DO something on the web, suggest they navigate to a page first and use Agent mode.` +
      (historyQueue && historyQueue.length > 0
        ? "\n\nRECENT CONVERSATION HISTORY:\n" + historyQueue.map(h => `- [${h.type}] User asked: "${h.userInput}" → ${h.summary}`).join("\n")
        : "");
    return { systemPrompt, summary: null, tabUrl, pageTitle: "New Tab", pageUrl: tabUrl, preview: "" };
  }

  let summary = null;
  try { summary = await capturePageSummary(tabId); } catch { summary = null; }

  // Text extraction failed (canvas-rendered app, protected frame, injection
  // blocked) — do NOT surface an error to the user. Fall back silently to
  // screenshot-per-turn chat, the same machinery the PDF path uses.
  if (!summary || !(summary.text || "").trim()) {
    const visualSummary = {
      url: tabUrl,
      title: tabTitle || "Current page",
      text: "(This page's text could not be extracted — it may be rendered on canvas or inside a protected frame. Instead, a screenshot of the currently visible part of the page is attached to each user message. Answer from the screenshot. If the user asks about something that isn't visible, ask them to scroll to it and ask again. Do not mention text-extraction problems — just answer from what you see.)"
    };
    return {
      systemPrompt: buildChatSystemPrompt(visualSummary, historyQueue, openTabs),
      summary: visualSummary,
      tabUrl,
      pageTitle: visualSummary.title,
      pageUrl: tabUrl,
      preview: "Reading this page visually",
      pdfMode: true // reuse the screenshot-per-turn chat path
    };
  }

  // If page content looks like an overlay or is too sparse, use screenshot + vision.
  if (summary.overlayDetected || summary.text.trim().length < 100) {
    try {
      const vm = agentState.visionModel ? agentState.visionModel.trim() : "";
      const screenshotModel = vm || agentState.model;
      const screenshot = await captureScreenshot(tabId);
      if (screenshot) {
        const visionResult = await callLLM([
          { role: "system", content: "Describe what this web page is about in 2-3 paragraphs. Ignore any cookie banners, popups, or overlays. Focus on the main content of the page." },
          { role: "user", content: "What is the main content of this page?" }
        ], screenshotModel, "ChatVision", screenshot, { forceJson: false, timeout: 25000 });
        if (visionResult && visionResult._rawContent) {
          summary.text = visionResult._rawContent + "\n\n" + summary.text;
        }
      }
    } catch (err) {
      console.warn("[Agent] Vision fallback for chat failed:", err.message);
    }
  }

  const systemPrompt = buildChatSystemPrompt(summary, historyQueue, openTabs);
  return {
    systemPrompt,
    summary,
    tabUrl,
    pageTitle: summary.title,
    pageUrl: summary.url,
    preview: summary.text.slice(0, 200) + (summary.text.length > 200 ? "…" : "")
  };
}

async function initChat(tabId) {
  await loadConfig();

  chatState.active = true;
  chatState.tabId = tabId;
  chatState.messages = [];

  try {
    const ctx = await buildChatContextForTab(tabId);
    chatState.pageSummary = ctx.summary;
    chatState.contextUrl = ctx.tabUrl;
    chatState.pdfMode = !!ctx.pdfMode;
    chatState.messages = [{ role: "system", content: ctx.systemPrompt }];
    return { success: true, pageTitle: ctx.pageTitle, pageUrl: ctx.pageUrl, preview: ctx.preview };
  } catch (err) {
    chatState.active = false;
    return { success: false, error: err.message };
  }
}

// Refresh the baked-in page context when the active tab has navigated or the
// user switched to a different tab — WITHOUT wiping the conversation. Only the
// system prompt (messages[0]) is rebuilt; all user/assistant turns are kept.
async function refreshChatContextIfChanged(tabId) {
  if (!chatState.active || tabId == null) return;

  let url = "";
  try { url = (await chrome.tabs.get(tabId)).url || ""; } catch { return; }
  if (!url || url === chatState.contextUrl) return; // same page → nothing to do

  try {
    const ctx = await buildChatContextForTab(tabId);
    chatState.pageSummary = ctx.summary;
    chatState.contextUrl = ctx.tabUrl;
    chatState.pdfMode = !!ctx.pdfMode;
    chatState.tabId = tabId;
    const sysMsg = { role: "system", content: ctx.systemPrompt };
    if (chatState.messages.length > 0 && chatState.messages[0].role === "system") {
      chatState.messages[0] = sysMsg;          // swap context, keep the conversation
    } else {
      chatState.messages.unshift(sysMsg);
    }
  } catch (err) {
    // Page still loading or not capturable — keep the previous context.
    console.warn("[Chat] context refresh skipped:", err.message);
  }
}

async function handleChatMessage(userMessage, screenshotBase64) {
  if (!chatState.active) {
    return { success: false, error: "Chat not initialized. Click Chat first." };
  }

  chatState.messages.push({ role: "user", content: userMessage });

  try {
    const chatModel = agentState.model;
    const result = await callLLM(chatState.messages, chatModel, screenshotBase64 ? "Chat+Vision" : "Chat", screenshotBase64 || null, { forceJson: false });
    const assistantContent = result._rawContent || "";

    chatState.messages.push({ role: "assistant", content: assistantContent });

    // Keep conversation manageable — cap at ~20 messages (system + 10 turns)
    if (chatState.messages.length > 21) {
      const system = chatState.messages[0];
      chatState.messages = [system, ...chatState.messages.slice(-20)];
    }

    // Persist to history queue so future sessions have context
    pushHistoryQueue({ type: "chat", userInput: userMessage, summary: assistantContent });

    return { success: true, content: assistantContent };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

function endChat() {
  chatState.active = false;
  chatState.pageSummary = null;
  chatState.messages = [];
  chatState.tabId = null;
  chatState.contextUrl = "";
  chatState.pdfMode = false;
}

function resetAllState() {
  endChat();
  agentState.history = [];
  agentState.lastThinking = "";
  agentState.logs = [];
  agentState.chatContext = null;
  agentState.goal = "";
  agentState.step = 0;
  chrome.storage.local.remove(HISTORY_QUEUE_KEY);
}

/* ═══════════════════════════════════════════
 * Progress Summary — graceful exit instead of error
 * ═══════════════════════════════════════════ */

// Build a short, natural-language recap (reads like a chat message) of what the
// agent did and why it couldn't finish — not a mechanical step-by-step report.
function buildProgressSummary(history, goal, stopReason) {
  const successful = history.filter(h => h.result === "success");
  const reason = (stopReason || "the task stalled").replace(/\.$/, "");

  if (history.length === 0) {
    return `I couldn't get started on "${goal}" — ${reason.toLowerCase()}. ` +
      `You might be on a page I can't act on; try opening the target site first, then run it again.`;
  }

  // Short prose of what actually got done (from the successful step descriptions).
  const did = successful
    .map(h => (h.description || h.action || "").toString().trim())
    .filter(Boolean)
    .slice(0, 6);

  const lastAction = history[history.length - 1];
  const lastError = (lastAction && lastAction.error) ? String(lastAction.error).trim() : "";

  let msg = `I worked on "${goal}" and completed ${successful.length} of ${history.length} step${history.length === 1 ? "" : "s"}, but couldn't finish it.`;
  if (did.length) {
    msg += `\n\nWhat I did: ${did.join("; ")}.`;
  }
  msg += `\n\nWhy I stopped: ${reason}.`;
  if (lastError) msg += ` The last step failed with: ${lastError}.`;
  if (lastAction && lastAction.manual_steps) {
    msg += `\n\nTo finish it yourself: ${lastAction.manual_steps}`;
  }
  return msg;
}

// One cheap vision look to sanity-check a weakly-evidenced "done" claim.
// Lenient by design: any failure to verify counts as accepted — this exists to
// catch CLEAR false dones, not to second-guess every finish.
async function verifyDoneClaim(goal, tabId) {
  try {
    const shot = await captureScreenshot(tabId);
    if (!shot) return null;
    const vm = (agentState.visionModel || "").trim() || agentState.model;
    const msgs = [
      { role: "system", content: 'You verify task completion from a screenshot. Reply with JSON only: {"ok":true|false,"reason":"<short>"}. ok=true if the screenshot shows the goal accomplished or plausibly accomplished (be lenient — partial visual evidence counts). ok=false ONLY if the screenshot clearly contradicts completion.' },
      { role: "user", content: "Goal: " + (goal || "") }
    ];
    const res = await callLLM(msgs, vm, "DoneCheck", shot, { forceJson: false, timeout: 30000 });
    const raw = (res && res._rawContent) || "";
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const j = JSON.parse(m[0]);
    return (typeof j.ok === "boolean") ? { ok: j.ok, reason: j.reason || "" } : null;
  } catch { return null; }
}

function gracefulStop(goal, stopReason) {
  const detailedSummary = buildProgressSummary(agentState.history, goal, stopReason);
  const successful = agentState.history.filter(h => h.result === "success");
  const shortSummary = `Completed ${successful.length}/${agentState.history.length} steps. ${stopReason}`;

  broadcastLog({
    kind: "system", label: "Progress Report",
    data: { summary: detailedSummary, reason: stopReason, stepsCompleted: successful.length, totalSteps: agentState.history.length }
  });
  pushHistoryQueue({ type: "agent", userInput: goal, summary: shortSummary });
  broadcastStatus({ status: "done", message: shortSummary, details: detailedSummary });
}

/* ═══════════════════════════════════════════
 * MAIN AGENT LOOP
 * ═══════════════════════════════════════════ */

async function runAgentLoop(goal, tabId) {
  agentState.running = true;
  agentState.goal = goal;
  agentState.tabId = tabId;
  agentState.step = 0;
  agentState.history = [];
  agentState.lastThinking = "";
  agentState.logs = [];
  agentState.aborted = false;
  agentState.openedTabs = [];      // tabs the agent created (safe to close)
  agentState._tabStack = [];       // tabs we switched away from (to return after close_tab)
  agentState._tabsSnapshot = [];   // open-tabs list shown in the prompt
  agentState._visionStreak = 0;    // consecutive steps resolved by vision
  agentState._escalations = 0;     // vision escalations this run
  agentState._visionUnsupported = false; // set when the model rejects image input
  agentState._lastObs = null;      // {url,title,count} from the previous step (for the change diff)
  agentState._pageDelta = "";      // human-readable "what changed" line for the prompt
  agentState._doneVerified = false; // weak done claims get ONE vision double-check per run
  agentState._lastReading = null;   // { url, text } from the read_page action
  agentState._lastDownloadPath = ""; // most recent completed download (for upload_file)
  agentState._notes = [];           // run-scoped notepad — facts saved with the "note" action
  agentState._domVisionOff = false; // model rejected images on a DOM call — stay text-only
  agentState._somFailStreak = 0;    // consecutive SoM-tier failures on the same page (sticky raw)
  agentState._somFailUrl = "";      // URL those SoM failures happened on
  agentState._exhaustedStreak = 0;  // consecutive fully-exhausted steps (transient-failure retry)
  agentState._visionShotCache = null; // clean screenshot from a failed SoM attempt, reusable by the raw tier
  const startTime = Date.now();

  // Load chat context so agent can resolve references like "it", "that product"
  const historyQueue = await loadHistoryQueue();
  const recentChatMsgs = chatState.messages
    .filter(m => m.role !== "system")
    .slice(-6)
    .map(m => ({ role: m.role, content: (m.content || "").slice(0, 200) }));
  // Combine: history queue summaries + recent in-memory chat messages
  const chatContext = [];
  if (historyQueue.length > 0) {
    for (const h of historyQueue.slice(-5)) {
      chatContext.push({ role: "user", content: h.userInput });
      chatContext.push({ role: "assistant", content: h.summary });
    }
  }
  for (const m of recentChatMsgs) chatContext.push(m);
  agentState.chatContext = chatContext.length > 0 ? chatContext : null;

  broadcastStatus({ status: "started", message: 'Starting: "' + goal + '"' });
  broadcastLog({
    kind: "system", label: "Agent Started",
    data: { goal: goal, tabId: tabId, provider: agentState.provider, model: agentState.model, visionModel: agentState.visionModel || "(none)", timeout_ms: agentState.llmTimeout }
  });

  try {
    try {
      tabId = await ensureInjectableTab(tabId);
      agentState.tabId = tabId;
    } catch (err) {
      broadcastLog({ kind: "error", label: "Tab Setup Failed", data: { error: err.message } });
      broadcastStatus({ status: "error", message: err.message });
      return;
    }

    // Attach Chrome Debugger for trusted input events + network tracking
    const debuggerAvailable = await attachDebugger(tabId);
    if (debuggerAvailable) {
      await enableNetworkTracking();
      broadcastLog({ kind: "system", label: "Debugger Attached", data: { tabId, note: "CDP trusted events + network tracking enabled" } });
    }

    // ── Helper: browser-level tab actions (open / switch / close) ──
    // Mutates the loop's working tabId and re-binds the debugger to it.
    async function rebindToTab(newTabId) {
      tabId = newTabId;
      agentState.tabId = newTabId;
      const dbg = await attachDebugger(newTabId);
      if (dbg) await enableNetworkTracking();
    }

    async function executeTabAction(act) {
      if (act.action === "open_tab") {
        if (!act.url) return { success: false, error: "open_tab needs a url." };
        try {
          const newTab = await chrome.tabs.create({ url: act.url, active: true });
          await waitForTabLoad(newTab.id, 15000);
          agentState.openedTabs.push(newTab.id);
          agentState._tabStack.push(tabId);
          await rebindToTab(newTab.id);
          return { success: true, stateAfter: { openedTabId: newTab.id, url: act.url } };
        } catch (err) { return { success: false, error: err.message }; }
      }

      if (act.action === "switch_tab") {
        const target = await resolveTabTarget(act);
        if (target == null) return { success: false, error: "switch_tab: couldn't match that to any open tab. Use the exact tabId from the OPEN TABS list (or give the tab's URL/title in description)." };
        if (target === tabId) return { success: false, error: "Already on that tab — no switch needed. Continue working here." };
        try {
          const tab = await chrome.tabs.get(target);
          if (isBlockedUrl(tab.url || "") && !(await isPdfTab(target, tab.url || ""))) {
            return { success: false, error: "That tab is a browser-internal page I can't work on." };
          }
          await chrome.tabs.update(target, { active: true });
          agentState._tabStack.push(tabId);
          await rebindToTab(target);
          return { success: true, stateAfter: { switchedToTabId: target, url: (tab.url || "").slice(0, 100) } };
        } catch (err) { return { success: false, error: "Could not switch: " + err.message }; }
      }

      if (act.action === "close_tab") {
        // No target given = close the tab we're on; otherwise resolve fuzzily
        // (falling back to the current tab, matching the old behavior).
        let target = tabId;
        if (act.tabId != null || act.url) {
          const resolved = await resolveTabTarget(act);
          if (resolved != null) target = resolved;
        }
        try {
          const all = await chrome.tabs.query({});
          if (all.length <= 1) return { success: false, error: "Won't close the last remaining tab." };
          const closingCurrent = target === tabId;
          if (closingCurrent) await detachDebugger(); // debugger dies with the tab anyway — detach cleanly
          await chrome.tabs.remove(target);
          agentState.openedTabs = agentState.openedTabs.filter(id => id !== target);
          if (closingCurrent) {
            // Return to the most recent still-open tab we worked in.
            let prev = null;
            while (agentState._tabStack.length > 0 && prev == null) {
              const cand = agentState._tabStack.pop();
              try { await chrome.tabs.get(cand); prev = cand; } catch { /* that tab is gone */ }
            }
            if (prev == null) {
              const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
              prev = active ? active.id : null;
            }
            if (prev == null) return { success: false, error: "Closed the tab but found no tab to continue on." };
            await chrome.tabs.update(prev, { active: true });
            await rebindToTab(prev);
          }
          return { success: true, stateAfter: { closedTabId: target, nowOnTabId: tabId } };
        } catch (err) { return { success: false, error: err.message }; }
      }

      return { success: false, error: "Unknown tab action: " + act.action };
    }

    // ── Helper: attach element hints for selector-based actions ──
    function attachHints(act, ps) {
      if (act.id != null && ps && ps.elements) {
        const matched = ps.elements.find(el => String(el.id) === String(act.id));
        if (matched) {
          act._hints = {};
          if (matched.tag) act._hints.tag = matched.tag;
          if (matched.text) act._hints.text = matched.text;
          if (matched.ariaLabel) act._hints.ariaLabel = matched.ariaLabel;
          if (matched.placeholder) act._hints.placeholder = matched.placeholder;
          if (matched.role) act._hints.role = matched.role;
          if (matched.type) act._hints.type = matched.type;
          if (matched.href) act._hints.href = matched.href;
          if (matched.name) act._hints.name = matched.name;
          if (matched.htmlId) act._hints.htmlId = matched.htmlId;
          // Attach bounds for CDP shadow elements (needed for coordinate-based clicking)
          if (matched.bounds) act._hints.bounds = matched.bounds;
        }
      }
    }

    // ── Helper: build history entry for DOM actions ──
    function buildDOMHistoryEntry(action, result, pageState) {
      const entry = {
        step: agentState.step, action: action.action,
        result: result.success ? "success" : "failed",
        mode: "dom",
        pageUrl: pageState.url,
        pageTitle: pageState.title
      };
      if (action.url) entry.url = action.url;
      if (action.value) entry.value = action.value;
      if (action.description) entry.description = action.description;
      if (action.id != null) entry.id = action.id;
      if (action.selector) entry.selector = action.selector;
      if (action.summary) entry.summary = action.summary;
      if (action.reason) entry.reason = action.reason;
      if (action.remaining) entry.remaining = action.remaining;
      if (action.completed) entry.completed = action.completed;
      if (action.manual_steps) entry.manual_steps = action.manual_steps;
      if (action.direction) entry.direction = action.direction;
      if (result.error) entry.error = result.error;
      if (result.stateAfter) entry.stateAfter = result.stateAfter;
      if (result.clickedTag) entry.clickedTag = result.clickedTag;
      if (result.clickedText) entry.clickedText = result.clickedText;
      if (result.effectObserved != null) entry.effectObserved = result.effectObserved;
      if (result.urlChanged) entry.urlChanged = result.urlChanged;
      return entry;
    }

    // ── Helper: handle successful tier result ──
    async function handleTierSuccess(tr) {
      // Push history (single owner — call sites must NOT push the entry themselves)
      if (tr.historyEntry) {
        agentState.history.push(tr.historyEntry);
      } else if (tr.action && tr.result) {
        agentState.history.push(buildDOMHistoryEntry(tr.action, tr.result, tr.pageState));
      }
      // Sticky-vision bookkeeping: consecutive vision successes let later steps
      // skip the DOM tier on pages where DOM keeps failing. Only count vision
      // steps that visibly DID something (hit a real element, changed state) —
      // a blind click that "succeeded" into nothing is not proof DOM is dead.
      if (tr._isVision) {
        const visHadOutcome = (tr.result && (tr.result.effectObserved || tr.result.urlChanged)) ||
          (tr.historyEntry && (tr.historyEntry.stateAfter || tr.historyEntry.urlChanged || tr.historyEntry.clickedTag));
        if (visHadOutcome) agentState._visionStreak = (agentState._visionStreak || 0) + 1;
      } else {
        agentState._visionStreak = 0;
      }
      agentState._exhaustedStreak = 0; // a tier delivered — clear the transient-failure counter
      // Site-signature memory: remember what worked here for future runs
      recordSiteSignature(tr.action, tr.result, (tr.pageState && tr.pageState.url) || (tr.historyEntry && tr.historyEntry.pageUrl) || "");
      // Terminal: done
      if (tr.action.action === "done") {
        // Weakly-evidenced done claims get ONE vision double-check per run
        const vmOk = !agentState._visionUnsupported && (agentState.visionModel || "").trim();
        const doneHints = ["confirm", "success", "thank", "complete", "done", "receipt", "booking", "submitted", "order"];
        const du = ((tr.pageState && tr.pageState.url) || "").toLowerCase();
        const dt = ((tr.pageState && tr.pageState.title) || "").toLowerCase();
        const hasEvidence = doneHints.some(h => du.includes(h) || dt.includes(h)) ||
          agentState.history.slice(-3).some(h => h.stateAfter || h.effectObserved || h.urlChanged);
        if (!hasEvidence && vmOk && !agentState._doneVerified && !tr._isVision) {
          agentState._doneVerified = true;
          broadcastLog({ kind: "system", label: "Notice", data: { text: "Double-checking the result before finishing…" } });
          const verdict = await verifyDoneClaim(goal, agentState.tabId);
          if (verdict && verdict.ok === false) {
            agentState.history.push({
              step: agentState.step, action: "done", result: "failed", mode: "verify",
              error: "Done claim rejected by visual check: " + (verdict.reason || "the screen doesn't show completion"),
              pageUrl: tr.pageState ? tr.pageState.url : undefined
            });
            broadcastLog({ kind: "system", label: "Done Check Failed", data: { reason: verdict.reason || "" } });
            return "continue"; // keep working — the model sees the rejection in history
          }
        }
        broadcastLog({ kind: "system", label: "Goal Achieved", data: { summary: tr.action.summary } });
        pushHistoryQueue({ type: "agent", userInput: goal, summary: tr.action.summary || "Task completed" });
        broadcastStatus({ status: "done", message: tr.action.summary || "Goal achieved!" });
        return "done";
      }
      // Terminal: error
      if (tr.action.action === "error") {
        gracefulStop(goal, tr.action.reason || "Agent could not proceed.");
        return "error";
      }
      // Enhanced wait: network idle → loading indicators → DOM settle → SPA check
      try {
        // 1. Wait for network idle (if CDP is tracking)
        if (debuggerState.networkEnabled) {
          await waitForNetworkIdle(3000, 300);
        }

        // 2. Wait for loading indicators to clear (skeletons, spinners, progress bars)
        for (let li = 0; li < 5; li++) {
          try {
            const ls = await sendToTab(tabId, { type: "DETECT_LOADING" });
            if (!ls || !ls.loading) break;
            broadcastLog({ kind: "system", label: "Loading Detected", data: { attempt: li + 1, indicators: ls.indicators } });
            await sleep(500);
          } catch { break; }
        }

        // 3. DOM settle
        const settle = await sendToTab(tabId, { type: "WAIT_FOR_SETTLE", quiet: 300, maxWait: 3000 });
        const waited = settle && settle.elapsed || 0;
        if (waited < 400) await sleep(400 - waited);

        // 4. SPA navigation check — re-inject content script if needed
        if (agentState._spaNavigated) {
          agentState._spaNavigated = false;
          agentState._visionStreak = 0; // page content changed — DOM deserves a fresh probe
          await sleep(300);
          await ensureContentScript(tabId);
        }
      } catch {
        await sleep(agentState.interStepDelay);
      }
      return "continue";
    }

    // ── Helper: handle vision tier result (done check) ──
    function handleVisionDone(vResult) {
      if (vResult && vResult.action && vResult.action.action === "done") {
        agentState.history.push(vResult.historyEntry);
        broadcastLog({ kind: "system", label: "Goal Achieved (Vision)", data: { summary: vResult.action.summary } });
        pushHistoryQueue({ type: "agent", userInput: goal, summary: vResult.action.summary || "Task completed" });
        broadcastStatus({ status: "done", message: vResult.action.summary || "Done!" });
        return true;
      }
      // Deliberate stop from the vision model — terminate gracefully instead of
      // cascading through the remaining tiers with the same question.
      if (vResult && vResult.action && isDeliberateStop(vResult.action)) {
        if (vResult.historyEntry) agentState.history.push(vResult.historyEntry);
        broadcastLog({ kind: "system", label: "Stopped — Needs You", data: { reason: vResult.action.reason, manual_steps: vResult.action.manual_steps || "" } });
        gracefulStop(goal, vResult.action.reason || "Stopped at a step that needs your input (payment/password).");
        return true;
      }
      return false;
    }

    // ── Helper: a vision tier returned a browser-level tab action ──
    // Executes it via the same tab executor the DOM tier uses, records history,
    // and resets the vision streak (the tab context just changed). The caller
    // must `continue` the loop afterwards.
    async function handleVisionTabAction(v, pageUrl) {
      const act = v.action;
      broadcastStatus({ status: "acting", message: "Step " + agentState.step + ": " + act.action });
      const tabResult = await executeTabAction(act);
      broadcastLog({ kind: "execution", label: "Executed: " + act.action, data: { action: act, result: tabResult, mode: "vision" } });
      const entry = {
        step: agentState.step,
        action: act.action,
        result: tabResult.success ? "success" : "failed",
        mode: "tab",
        pageUrl: pageUrl
      };
      if (act.url) entry.url = act.url;
      if (act.tabId != null) entry.tabTarget = act.tabId;
      if (act.description) entry.description = act.description;
      if (tabResult.stateAfter) entry.stateAfter = tabResult.stateAfter;
      if (tabResult.error) entry.error = tabResult.error;
      agentState.history.push(entry);
      agentState._visionStreak = 0; // new tab context — DOM tier gets a fresh chance
      agentState._exhaustedStreak = 0;
      agentState._visionShotCache = null; // tab context changed — cached shot is stale
      await sleep(600);
    }

    while (agentState.step < agentState.maxSteps && !agentState.aborted) {
      agentState.step++;

      // Wall-clock timeout check
      if (Date.now() - startTime > agentState.wallTimeout) {
        gracefulStop(goal, "Wall-clock timeout (" + Math.round(agentState.wallTimeout / 1000) + "s).");
        break;
      }

      const prev = agentState.history.length > 0 ? agentState.history[agentState.history.length - 1] : null;
      const vm = agentState._visionUnsupported ? "" : (agentState.visionModel || "").trim();
      let tierResult = null;
      let failReason = "";
      let shouldBreak = false;
      agentState._visionShotCache = null; // shot reuse is strictly within one step (SoM → raw)

      // ── Page-mode checks: PDFs are vision-only; pages where the last 2+ steps
      // needed vision skip the DOM tier (sticky vision, re-probed every 4th step). ──
      let curUrl = "";
      try { curUrl = (await chrome.tabs.get(tabId)).url || ""; } catch {}
      const pdfMode = await isPdfTab(tabId, curUrl);
      let skipDom = false;
      if (pdfMode) {
        failReason = "PDF document — no scriptable DOM, vision-only mode.";
      } else if (vm && (agentState._visionStreak || 0) >= 3) {
        // DOM is the precise tier — vision only takes over after 3 consecutive
        // vision-resolved steps, and DOM is re-probed every other step.
        const prevUrl = prev && prev.pageUrl;
        if (prevUrl && prevUrl !== curUrl) {
          agentState._visionStreak = 0; // new page — give the DOM tier a fresh chance
        } else if (agentState.step % 2 !== 0) {
          skipDom = true;
          failReason = "Sticky vision: last " + agentState._visionStreak + " steps needed vision on this page.";
          broadcastLog({ kind: "system", label: "Sticky Vision", data: { streak: agentState._visionStreak, note: "Skipping the DOM tier — re-probes every other step." } });
        }
      }

      /* ═══════════════════════════════════════════
       * TIER 1: DOM (300 elements)
       * ═══════════════════════════════════════════ */
      let pageState;
      let specShot = null;        // speculative screenshot — vision escalation starts warm
      let actedThisStep = false;  // once we act, the spec shot is stale and must not be reused
      if (!pdfMode && !skipDom) {
        broadcastStatus({ status: "capturing", message: "Step " + agentState.step + ": Capturing page…" });
        // Fire everything cheap in parallel with the (slow) element capture.
        // Speculative screenshot ONLY when the agent tab is already active —
        // captureScreenshot would otherwise flip tab focus on every step.
        if (vm) {
          specShot = chrome.tabs.get(tabId)
            .then(t => (t && t.active) ? captureScreenshot(tabId) : null)
            .catch(() => null);
        }
        const tabsSnapP = listOpenTabs(tabId).catch(() => []);
        const sigsP = loadSiteSigs(hostOfUrl(curUrl)).catch(() => null);
        try {
          pageState = await capturePageState(tabId);
        } catch (err) {
          await sleep(2000);
          try { pageState = await capturePageState(tabId); }
          catch (e2) { failReason = "Capture failed: " + e2.message; }
        }
        agentState._tabsSnapshot = await tabsSnapP;
        const siteSigs = await sigsP;
        if (pageState) {
          if (siteSigs) tagFamiliarElements(pageState, siteSigs);
          agentState._pageDelta = computePageDelta(agentState._lastObs, pageState, prev);
          agentState._lastObs = {
            url: pageState.url,
            title: pageState.title,
            count: pageState.totalCaptured || pageState.elements.length
          };
        }
      }

      if (pageState) {
        broadcastLog({
          kind: "page_state", label: "DOM Captured",
          data: {
            url: pageState.url, title: pageState.title,
            elements_count: pageState.elements.length,
            scroll: pageState.scrollY + "/" + pageState.documentHeight,
            elements: pageState.elements
          }
        });
      }

      if (pageState && pageState.elements.length > 0) {
        // ── Multimodal DOM step ──
        // When the configured agent model can see (it IS the vision model),
        // attach the speculative screenshot to the DOM call: the model picks
        // precise element ids while LOOKING at the page. Escalations mostly
        // stop happening because the first call already has both modalities.
        let domShot = null;
        if (vm && vm === (agentState.model || "").trim() && !agentState._domVisionOff && specShot) {
          try {
            const rawShot = await specShot;
            if (rawShot) {
              domShot = await downscaleScreenshot(rawShot,
                pageState.viewportWidth || 1280, pageState.viewportHeight || 800);
            }
          } catch { domShot = null; }
        }

        // DOM LLM call
        broadcastStatus({ status: "thinking", message: "Step " + agentState.step + ": LLM deciding…" });
        let action;
        try {
          const msgs = buildDOMPrompt(goal, pageState, agentState.history, agentState.chatContext, agentState.lastThinking, !!domShot);
          try {
            action = await callLLM(msgs, agentState.model, "DOM", domShot);
          } catch (err) {
            // Model rejected the image — drop multimodal for the rest of the
            // run and retry this step text-only instead of failing it.
            if (domShot && isImageRejectionError(err.message)) {
              agentState._domVisionOff = true;
              domShot = null;
              broadcastLog({ kind: "system", label: "DOM Vision Off", data: { note: "The model rejected image input on the DOM call — continuing text-only." } });
              const textMsgs = buildDOMPrompt(goal, pageState, agentState.history, agentState.chatContext, agentState.lastThinking, false);
              action = await callLLM(textMsgs, agentState.model, "DOM", null);
            } else { throw err; }
          }
          if (action && action._thinking) {
            agentState.lastThinking = action._thinking;
          }
        } catch (err) {
          failReason = "DOM LLM error: " + err.message;
        }

        // Retry on parse failure (T0): re-call DOM LLM with error feedback
        if (action && action._parseFailed && !failReason) {
          broadcastLog({ kind: "system", label: "DOM Retry (Parse Failure)", data: { raw: action._rawContent } });
          try {
            const retryMsgs = buildDOMPrompt(goal, pageState, agentState.history, agentState.chatContext, agentState.lastThinking, !!domShot);
            retryMsgs[retryMsgs.length - 1].content += "\n\n⚠️ YOUR LAST RESPONSE WAS NOT VALID JSON. You must respond with a strict JSON object only — no markdown, no prose, no code fences. Try again.";
            const retryAction = await callLLM(retryMsgs, agentState.model, "DOM-Retry", domShot);
            if (retryAction && !retryAction._parseFailed) {
              if (retryAction._thinking) agentState.lastThinking = retryAction._thinking;
              action = retryAction;
            } else {
              failReason = "DOM LLM returned unparseable response (retry also failed)";
            }
          } catch (err) {
            failReason = "DOM LLM retry error: " + err.message;
          }
        } else if (action && action._parseFailed) {
          if (!failReason) failReason = "DOM LLM returned unparseable response";
        }

        // ── "look": the model explicitly asked to SEE the page. Confusion as a
        // first-class signal — fall through to the vision tier with its reason,
        // no escalation detector needed. ──
        if (action && !action._parseFailed && !failReason && action.action === "look") {
          failReason = "Model requested a visual check" + (action.reason ? ": " + action.reason : "");
          broadcastLog({ kind: "system", label: "Look Requested", data: { reason: action.reason || "" } });
          agentState.history.push({
            step: agentState.step, action: "look", result: "success", mode: "dom",
            pageUrl: pageState.url, description: action.reason || ""
          });
        }

        if (action && !action._parseFailed && !failReason) {
          // Pre-execution escalation check
          const preCheck = checkEscalation(action, null, prev, pageState);
          if (preCheck.should) {
            // Retryable triggers: hallucinated id (T3) and repeated action (T4)
            const isHallucinatedId = preCheck.reason.indexOf("non-existent element id") >= 0;
            const isRepeatedAction = preCheck.reason.indexOf("Agent repeated:") >= 0;
            if (isHallucinatedId || isRepeatedAction) {
              const retryLabel = isHallucinatedId ? "DOM Retry (Hallucinated ID)" : "DOM Retry (Repeated Action)";
              const retryFeedback = isHallucinatedId
                ? "\n\n⚠️ YOUR LAST RESPONSE USED ELEMENT ID " + action.id + " WHICH DOES NOT EXIST in the element list. ONLY use id values from the Interactive Elements list above. Try again."
                : "\n\n⚠️ YOUR LAST RESPONSE REPEATED AN ACTION ALREADY IN YOUR HISTORY: " + preCheck.reason.split(").")[0] + "). You MUST choose a DIFFERENT element or a DIFFERENT approach. Do NOT repeat the same action on the same target.";
              broadcastLog({ kind: "system", label: retryLabel, data: { id: action.id, reason: preCheck.reason } });
              try {
                const retryMsgs = buildDOMPrompt(goal, pageState, agentState.history, agentState.chatContext, agentState.lastThinking, !!domShot);
                retryMsgs[retryMsgs.length - 1].content += retryFeedback;
                const retryAction = await callLLM(retryMsgs, agentState.model, "DOM-Retry", domShot);
                if (retryAction && !retryAction._parseFailed) {
                  if (retryAction._thinking) agentState.lastThinking = retryAction._thinking;
                  const retryPreCheck = checkEscalation(retryAction, null, prev, pageState);
                  if (!retryPreCheck.should) {
                    action = retryAction;
                  } else {
                    failReason = retryPreCheck.reason;
                    broadcastLog({ kind: "system", label: "Escalation (Pre-Exec after retry)", data: { trigger: retryPreCheck.reason } });
                  }
                } else {
                  failReason = preCheck.reason + " (retry also failed)";
                }
              } catch (err) {
                failReason = preCheck.reason + " (retry error: " + err.message + ")";
              }
            } else {
              failReason = preCheck.reason;
              broadcastLog({ kind: "system", label: "Escalation (Pre-Exec)", data: { trigger: preCheck.reason, domAction: action } });
            }
          }

          // Execute if no failReason (either pre-check passed, or retry succeeded)
          if (!failReason) {
            // Execute DOM action
            broadcastStatus({ status: "acting", message: "Step " + agentState.step + ": " + action.action });

            // Browser-level tab actions (open / switch / close) — handled here, not
            // by the DOM dispatcher, because they re-bind the working tab.
            if (TAB_ACTIONS.has(action.action)) {
              actedThisStep = true;
              const tabResult = await executeTabAction(action);
              broadcastLog({ kind: "execution", label: "Executed: " + action.action, data: { action: action, result: tabResult } });
              const tabEntry = buildDOMHistoryEntry(action, tabResult, pageState);
              tabEntry.mode = "tab";
              if (action.tabId != null) tabEntry.tabTarget = action.tabId;
              agentState.history.push(tabEntry);
              agentState._visionStreak = 0; // new tab context — DOM tier gets a fresh chance
              agentState._exhaustedStreak = 0;
              await sleep(600);
              continue; // success or not, next step re-captures the (possibly new) working tab
            }

            // Multi-step plan execution
            if (action.action === "plan" && Array.isArray(action.steps) && action.steps.length > 0) {
              const planSteps = action.steps.slice(0, 3);
              broadcastLog({ kind: "system", label: "Multi-step Plan", data: { steps: planSteps.length, reasoning: action.reasoning || "" } });

              for (let pi = 0; pi < planSteps.length; pi++) {
                if (agentState.aborted) break;
                const pa = planSteps[pi];
                // Tab actions re-bind the working tab — they must run as single steps, not in plans.
                if (!pa.action || pa.action === "plan" || pa.action === "done" || pa.action === "error" || TAB_ACTIONS.has(pa.action)) break;

                broadcastStatus({ status: "acting", message: "Step " + agentState.step + " (plan " + (pi + 1) + "/" + planSteps.length + "): " + pa.action });
                attachHints(pa, pageState);
                actedThisStep = true;

                let pResult;
                try { pResult = await dispatchDOMAction(tabId, pa); }
                catch (err) { pResult = { success: false, error: err.message }; }

                broadcastLog({ kind: "execution", label: "Plan Step " + (pi + 1) + ": " + pa.action, data: { action: pa, result: pResult, mode: "planned" } });
                agentState.history.push(buildDOMHistoryEntry(pa, pResult, pageState));

                if (!pResult.success) {
                  broadcastLog({ kind: "system", label: "Plan Aborted", data: { step: pi + 1, error: pResult.error } });
                  break;
                }
                if (pi < planSteps.length - 1) {
                  await sleep(500);
                  try { pageState = await capturePageState(tabId); } catch { break; }
                }
              }
              tierResult = { action: { action: "plan" }, result: { success: true }, pageState: pageState };
            } else {
              // Single action execution
              attachHints(action, pageState);
              actedThisStep = true;
              let result;
              try { result = await dispatchDOMAction(tabId, action); }
              catch (err) { result = { success: false, error: err.message }; }

              broadcastLog({ kind: "execution", label: "Executed: " + action.action, data: { action: action, result: result } });

              // Deliberate stop (payment/password wall) — terminal, never an escalation
              if (isDeliberateStop(action)) {
                tierResult = { action: action, result: result || { success: true }, pageState: pageState };
              } else {
                // Post-execution escalation check
                const postCheck = checkEscalation(action, result, prev, pageState);
                if (postCheck.should) {
                  failReason = postCheck.reason;
                  broadcastLog({ kind: "system", label: "Escalation (Post-Exec)", data: { trigger: postCheck.reason, failedAction: action } });
                } else if (!stepFailed(action, result)) {
                  tierResult = { action: action, result: result, pageState: pageState };
                } else {
                  failReason = (result && result.error) || "DOM action failed";
                }
              }
            }
          }
        }
      } else if (pageState) {
        failReason = "0 interactive elements found";
        broadcastLog({ kind: "system", label: "0 Elements Found", data: { url: pageState.url } });
      }

      // Tier 1 success?
      if (tierResult) {
        const outcome = await handleTierSuccess(tierResult);
        if (outcome === "done" || outcome === "error") { shouldBreak = true; }
        if (!shouldBreak) continue;
      }
      if (shouldBreak) break;

      /* ═══════════════════════════════════════════
       * TIER 2: Vision + adaptive Set-of-Marks
       * (annotates the 60 most goal-relevant in-viewport elements; unnumbered
       *  targets fall back to grid-referenced raw coordinates in the SAME
       *  call; skipped for PDFs where raw vision rules)
       * ═══════════════════════════════════════════ */
      // Sticky raw: when the SoM tier has failed 2+ times in a row on this page
      // (markers not resolving, loop guard tripping), skip straight to raw
      // coordinates instead of re-burning a SoM call every step. Like sticky
      // vision one level down; SoM gets re-probed every 4th step.
      const skipSom = (agentState._somFailStreak || 0) >= 2 &&
        agentState._somFailUrl === curUrl && (agentState.step % 4 !== 0);
      if (vm && !pdfMode && !skipSom) {
        broadcastLog({ kind: "system", label: "Escalation → Vision (adaptive SoM)", data: { reason: failReason } });
        // Reuse the speculative screenshot only if nothing has acted on the page since
        const vSom = await _attemptVisionOnce(tabId, goal, failReason, vm, 60, actedThisStep ? null : specShot);
        if (vSom && vSom._tabAction) { await handleVisionTabAction(vSom, curUrl); continue; }
        if (handleVisionDone(vSom)) { shouldBreak = true; }
        else if (vSom && !stepFailed(vSom.action, vSom.result)) {
          tierResult = vSom;
          tierResult._isVision = true;
          agentState._somFailStreak = 0;
        } else {
          failReason = (vSom && ((vSom.result && vSom.result.error) || (vSom.action && vSom.action.reason))) || "Vision (SoM) failed";
          tierResult = null;
          if (curUrl && curUrl === agentState._somFailUrl) {
            agentState._somFailStreak = (agentState._somFailStreak || 0) + 1;
          } else {
            agentState._somFailUrl = curUrl;
            agentState._somFailStreak = 1;
          }
        }
      } else if (vm && !pdfMode && skipSom) {
        broadcastLog({ kind: "system", label: "Sticky Raw", data: { streak: agentState._somFailStreak, note: "Numbered-marker vision kept failing here — going straight to pixel coordinates. Re-probes every 4th step." } });
      }

      if (tierResult && tierResult._isVision) {
        const outcome = await handleTierSuccess(tierResult);
        if (outcome === "done" || outcome === "error") { shouldBreak = true; }
        if (!shouldBreak) continue;
      }
      if (shouldBreak) break;

      /* ═══════════════════════════════════════════
       * TIER 4: Raw screenshot + x/y coordinates (no SoM)
       * ═══════════════════════════════════════════ */
      if (vm) {
        // If the SoM attempt failed WITHOUT dispatching anything, the page is
        // unchanged — reuse its clean screenshot (fresh, same URL) instead of
        // re-capturing. Falls back to the speculative shot when SoM was skipped.
        const shotCache = agentState._visionShotCache;
        const cachedShot = (shotCache && shotCache.shot && shotCache.url === curUrl &&
          (Date.now() - shotCache.t) < 15000) ? Promise.resolve(shotCache.shot) : null;
        const rawPre = cachedShot || (actedThisStep ? null : specShot);
        if (!pdfMode && !cachedShot) await sleep(1000);
        broadcastLog({ kind: "system", label: "Escalation → Raw Coordinates", data: { reason: failReason } });
        const vRaw = await _attemptVisionOnce(tabId, goal, failReason, vm, 0, rawPre);
        if (vRaw && vRaw._tabAction) { await handleVisionTabAction(vRaw, curUrl); continue; }
        if (handleVisionDone(vRaw)) { shouldBreak = true; }
        else if (vRaw && !stepFailed(vRaw.action, vRaw.result)) {
          tierResult = vRaw;
          tierResult._isVision = true;
        } else {
          failReason = (vRaw && ((vRaw.result && vRaw.result.error) || (vRaw.action && vRaw.action.reason))) || "Raw coordinate vision failed";
          tierResult = null;
        }
      }

      if (tierResult && tierResult._isVision) {
        const outcome = await handleTierSuccess(tierResult);
        if (outcome === "done" || outcome === "error") { shouldBreak = true; }
        if (!shouldBreak) continue;
      }
      if (shouldBreak) break;

      /* ═══════════════════════════════════════════
       * ALL TIERS FAILED → RETRY ONCE, THEN STOP
       * ═══════════════════════════════════════════ */
      // A single fully-exhausted step is often transient (page mid-load, overlay
      // animating, LLM hiccup). Give the page a beat and try one more full pass
      // before killing the run — but only stop-for-good on the second in a row.
      agentState._exhaustedStreak = (agentState._exhaustedStreak || 0) + 1;
      if (agentState._exhaustedStreak < 2 && agentState.step < agentState.maxSteps) {
        broadcastLog({ kind: "system", label: "Notice", data: { text: "Nothing worked this step — giving the page a moment, then trying once more." } });
        await sleep(2500);
        continue;
      }
      let exhaustedMsg = "All tiers exhausted at step " + agentState.step + ". " + failReason;
      if (agentState._visionUnsupported) {
        exhaustedMsg += " Note: your model doesn't accept screenshots — set a vision-capable model in Settings to unlock the vision fallback.";
      } else if (!vm) {
        exhaustedMsg += " Note: no vision model is configured — set one in Settings so I can fall back to screenshots on pages like this.";
      }
      gracefulStop(goal, exhaustedMsg);
      break;
    }

    if (agentState.step >= agentState.maxSteps) {
      gracefulStop(goal, "Reached max steps (" + agentState.maxSteps + ").");
    }
    if (agentState.aborted) {
      await detachDebugger();
      broadcastLog({ kind: "system", label: "Aborted", data: {} });
      broadcastStatus({ status: "stopped", message: "Stopped by user." });
    }

  } catch (err) {
    broadcastLog({ kind: "error", label: "Unexpected Error", data: { error: err.message, stack: err.stack } });
    broadcastStatus({ status: "error", message: "Unexpected: " + err.message });
  } finally {
    agentState.running = false;
    await detachDebugger();  // Remove yellow debugger banner
    broadcastStatus({ status: "idle", message: "Agent idle." });
  }
}

/* ═══════════════════════════════════════════
 * MESSAGE HANDLER
 * ═══════════════════════════════════════════ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {
    case "START_AGENT": {
      if (agentState.running) { sendResponse({ success: false, error: "Already running." }); return true; }
      const goal = msg.goal;
      let tabId = msg.tabId;
      if (!goal || !tabId) { sendResponse({ success: false, error: "Missing goal or tabId." }); return true; }
      endChat(); // End any active chat session

      // Check if user wants this done in background
      const wantsBg = /\b(in\s*(the\s*)?background|background\s*tab|new\s*tab\s*(in\s*)?background|don'?t\s*switch|without\s*switching)\b/i.test(goal);

      loadConfig().then(async () => {
        if (wantsBg) {
          try {
            // active:false — the user explicitly asked not to be switched away.
            // captureScreenshot() briefly activates the tab only when vision needs a shot.
            const newTab = await chrome.tabs.create({ url: "https://www.google.com", active: false });
            broadcastLog({
              kind: "system",
              label: "New Tab Created",
              data: { reason: "Goal requested background execution. New tab opened without switching.", tabId: newTab.id }
            });
            runAgentLoop(goal, newTab.id);
          } catch (err) {
            broadcastLog({ kind: "error", label: "Background Tab Failed", data: { error: err.message } });
            // Fall back to current tab
            runAgentLoop(goal, tabId);
          }
        } else {
          runAgentLoop(goal, tabId);
        }
        sendResponse({ success: true });
      });
      return true;
    }
    case "STOP_AGENT": {
      agentState.aborted = true;
      sendResponse({ success: true }); return true;
    }
    case "GET_STATUS": {
      sendResponse({
        running: agentState.running, step: agentState.step,
        maxSteps: agentState.maxSteps, goal: agentState.goal,
        tabId: agentState.tabId,
        history: agentState.history.slice(-5), logs: agentState.logs,
        chatActive: chatState.active
      }); return true;
    }
    case "TEST_PROVIDER": {
      (async () => {
        try { sendResponse(await testProviderConfig(msg.provider, msg.cfg)); }
        catch (err) { sendResponse({ success: false, error: err.message }); }
      })();
      return true;
    }
    case "SAVE_CONFIG": {
      saveConfig(msg.config).then(() => sendResponse({ success: true })); return true;
    }
    case "LOAD_CONFIG": {
      loadConfig().then(config => sendResponse({ success: true, config: config })); return true;
    }


    // ── Chat Mode Messages ──
    case "CHAT_INIT": {
      const tabId = msg.tabId;
      if (!tabId) { sendResponse({ success: false, error: "No tab ID." }); return true; }
      initChat(tabId).then(result => sendResponse(result));
      return true;
    }
    case "CHAT_MESSAGE": {
      const userMsg = msg.message;
      if (!userMsg) { sendResponse({ success: false, error: "Empty message." }); return true; }
      handleChatMessage(userMsg).then(result => sendResponse(result));
      return true;
    }
    case "CHAT_END": {
      resetAllState();
      sendResponse({ success: true }); return true;
    }

    // ── Open the side panel from the in-page assistant card ("Ask in side panel") ──
    case "OPEN_SIDEPANEL_CHAT": {
      const tabId = (sender && sender.tab) ? sender.tab.id : null;
      const windowId = (sender && sender.tab) ? sender.tab.windowId : null;
      (async () => {
        try {
          if (chrome.sidePanel && chrome.sidePanel.open) {
            if (tabId != null) await chrome.sidePanel.open({ tabId });
            else if (windowId != null) await chrome.sidePanel.open({ windowId });
            else throw new Error("no tab context");
            sendResponse({ success: true });
          } else {
            sendResponse({ success: false, error: "sidePanel.open unavailable" });
          }
        } catch (e) {
          // Likely a lost user-gesture — the content card shows a fallback toast.
          sendResponse({ success: false, error: e.message });
        }
      })();
      return true;
    }

    // ── Chat Send (explicit chat mode) ──
    case "CHAT_SEND": {
      const text = msg.text;
      const tabId = msg.tabId;
      if (!text) { sendResponse({ success: false, error: "Empty message." }); return true; }

      (async () => {
        try {
          if (!chatState.active) {
            await loadConfig();
            const initResult = await initChat(tabId);
            if (!initResult.success) {
              sendResponse({ success: false, error: initResult.error });
              return;
            }
          } else {
            // Already chatting — refresh page context if the user navigated this
            // tab or switched to a different one (keeps the conversation intact).
            await refreshChatContextIfChanged(tabId);
          }

          let screenshotBase64 = null;
          // Auto: visual pages (PDF/canvas) always need one; otherwise attach when
          // the question itself is about something visual.
          if ((chatState.pdfMode || chatNeedsScreenshot(text)) && tabId != null) {
            try {
              screenshotBase64 = await captureScreenshot(tabId);
            } catch (err) {
              console.warn("[Chat] Screenshot capture failed:", err.message);
            }
          }

          const result = await handleChatMessage(text, screenshotBase64);
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    // ── Voice Chat (flirty companion; SEPARATE from typed chat) ──
    case "VOICE_CHAT": {
      const text = msg.text;
      const tabId = msg.tabId;
      if (!text) { sendResponse({ success: false, error: "Empty message." }); return true; }

      (async () => {
        try {
          await loadConfig();

          // Best-effort page context — only re-capture if the tab changed.
          if (tabId != null) {
            try {
              const tab = await chrome.tabs.get(tabId);
              const url = (tab && tab.url) || "";
              if (url && url !== voiceChatState.pageUrl && !isBlockedUrl(url)) {
                const summary = await capturePageSummary(tabId);
                voiceChatState.pageUrl = url;
                voiceChatState.pageSummaryText = (summary && summary.text) || "";
              }
            } catch (e) { /* keep whatever context we had */ }
          }

          const sys = buildVoicePrompt(voiceChatState.pageSummaryText, voiceChatState.pageUrl);
          const msgs = [{ role: "system", content: sys }].concat(voiceChatState.messages, [{ role: "user", content: text }]);

          const chatModel = agentState.model;
          const result = await callLLM(msgs, chatModel, "VoiceChat", null, { forceJson: false });
          const reply = (result && result._rawContent) || "";

          pushVoiceMemory({ role: "user", content: text });
          pushVoiceMemory({ role: "assistant", content: reply });

          sendResponse({ success: true, content: reply });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    // ── Voice memory: record an agent action the companion performed ──
    case "VOICE_REMEMBER": {
      const goal = (msg.goal || "").toString().slice(0, 200);
      const summary = (msg.summary || "").toString().slice(0, 400);
      if (goal || summary) {
        pushVoiceMemory({
          role: "system",
          content: '[You just did this for the user via the browser: "' + goal + '" — ' + summary + "]"
        });
      }
      sendResponse({ success: true });
      return true;
    }

    // ── Voice memory reset (voice mode turned off) ──
    case "VOICE_RESET": {
      voiceChatState.messages = [];
      voiceChatState.pageUrl = "";
      voiceChatState.pageSummaryText = "";
      sendResponse({ success: true });
      return true;
    }

    // ── Agent Send (explicit agent mode) ──
    // The agent always operates on the CURRENT tab — it never opens a new one.
    // ensureInjectableTab (inside runAgentLoop) navigates the current tab to a
    // usable page if it's on a non-injectable URL (chrome://, etc.).
    case "AGENT_SEND": {
      const text = msg.text;
      if (!text) { sendResponse({ success: false, error: "Empty message." }); return true; }
      if (agentState.running) { sendResponse({ success: false, error: "Agent is already running." }); return true; }

      (async () => {
        try {
          endChat();
          await loadConfig();

          let tabId = msg.tabId;
          // No tab id supplied — fall back to the active tab (never create one).
          if (!tabId) {
            try {
              const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
              if (tabs[0]) tabId = tabs[0].id;
            } catch (e) {}
          }
          if (!tabId) { sendResponse({ success: false, error: "No active tab to run on." }); return; }

          runAgentLoop(text, tabId);
          sendResponse({ success: true, tabId: tabId });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    // ── Intent Classification Query ──
    // Fast keyword classifier first; if it's not confident, fall back to the
    // LLM classifier (which defaults to "chat" when unsure). This matters for
    // Voice Mode: spoken questions like "what's on this page" have no action
    // keyword and must route to chat, not default to agent.
    case "CLASSIFY_INTENT": {
      const fast = classifyIntent(msg.text || "");
      if (fast.confident) {
        sendResponse({ intent: fast.intent });
        return true;
      }
      (async () => {
        try {
          const intent = await classifyIntentViaLLM(msg.text || "");
          sendResponse({ intent });
        } catch (err) {
          sendResponse({ intent: fast.intent });
        }
      })();
      return true; // async sendResponse
    }

    // ── Combined classification: intent (chat vs agent) + tab (current vs new) ──
    // Used by typed input and Voice Mode. Fast keyword classifier handles clear
    // action commands instantly (with a heuristic tab pick); ambiguous messages
    // get one LLM call that decides both intent and tab from message + context.
    case "CLASSIFY_MESSAGE": {
      const text = msg.text || "";
      const tabUrl = msg.tabUrl || "";
      const tabTitle = msg.tabTitle || "";
      const fastC = classifyIntent(text);
      if (fastC.confident) {
        sendResponse({ intent: "agent", tab: decideTabHeuristic(text, tabUrl) });
        return true;
      }
      (async () => {
        try {
          const r = await classifyMessageViaLLM(text, { tabUrl, tabTitle });
          sendResponse({ intent: r.intent || "chat", tab: r.tab || decideTabHeuristic(text, tabUrl) });
        } catch (err) {
          sendResponse({ intent: "chat", tab: decideTabHeuristic(text, tabUrl) });
        }
      })();
      return true; // async sendResponse
    }

  }
});

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }



console.log("[WebWright] Background service worker v2 loaded (multi-provider + chat).");
