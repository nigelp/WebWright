/**
 * Side Panel Script — WebWright Extension v4
 * Two explicit modes: Chat (conversation) and Agent (browser actions).
 * Both share the same chat-style UI. Agent logs appear as chat messages.
 * Shared history queue (last 10) persists across sessions for context.
 */

(() => {
  "use strict";

  /* ── DOM ── */
  var goalInput      = document.getElementById("goalInput");
  var sendBtn        = document.getElementById("sendBtn");
  var inputActions   = document.getElementById("inputActions");
  var stopActions    = document.getElementById("stopActions");
  var stopBtn        = document.getElementById("stopBtn");
  var statusDot      = document.getElementById("statusDot");
  var statusMsg      = document.getElementById("statusMsg");
  var stepChip       = document.getElementById("stepChip");
  var modeChip       = document.getElementById("modeChip");
  var stream         = document.getElementById("stream");
  var streamInner    = document.getElementById("streamInner");
  var streamEmpty    = document.getElementById("streamEmpty");
  var clearLogsBtn   = document.getElementById("clearLogsBtn");
  var settingsBtn    = document.getElementById("settingsBtn");
  var settingsDrawer = document.getElementById("settingsDrawer");
  var cfgMaxSteps    = document.getElementById("cfgMaxSteps");
  var cfgDelay       = document.getElementById("cfgDelay");
  var cfgTimeout     = document.getElementById("cfgTimeout");
  var cfgWallTimeout = document.getElementById("cfgWallTimeout");
  var cfgFloatingAssistant = document.getElementById("cfgFloatingAssistant");
  var saveBtn        = document.getElementById("saveBtn");

  var closeCfgBtn    = document.getElementById("closeCfgBtn");
  var activityBar    = document.getElementById("activityBar");
  var chatTyping     = document.getElementById("chatTyping");
  var providerTabs   = document.getElementById("providerTabs");
  var noApiBanner    = document.getElementById("noApiBanner");
  var noApiSettingsBtn = document.getElementById("noApiSettingsBtn");

  var chatModePill     = document.getElementById("chatModePill");
  var chatModePopover  = document.getElementById("chatModePopover");
  var chatModePillIcon = document.getElementById("chatModePillIcon");
  var chatModePillLabel = document.getElementById("chatModePillLabel");

  var voiceBtn         = document.getElementById("voiceBtn");
  var voiceOverlay     = document.getElementById("voiceOverlay");
  var voiceStateLabel  = document.getElementById("voiceStateLabel");
  var voiceTranscript  = document.getElementById("voiceTranscript");
  var voiceCloseBtn    = document.getElementById("voiceCloseBtn");

  var themeBtn       = document.getElementById("themeBtn");
  var themeIcon      = document.getElementById("themeIcon");
  var runBanner      = document.getElementById("runBanner");
  var runBannerText  = document.getElementById("runBannerText");
  var runBannerView  = document.getElementById("runBannerView");
  var toastEl        = document.getElementById("toast");
  var testBtn        = document.getElementById("testBtn");
  var testResult     = document.getElementById("testResult");
  var advToggle      = document.getElementById("advToggle");
  var advBody        = document.getElementById("advBody");

  /* ── Shared inline icons ── */
  var ICON_COPY  = '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>';
  var ICON_CHECK = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>';
  var ICON_RETRY = '<svg viewBox="0 0 24 24"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 11-2.12-9.36L23 10"/></svg>';
  var ICON_BOLT  = '<svg viewBox="0 0 24 24"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>';
  var ICON_CHAT  = '<svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>';
  var ICON_SUN   = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
  var ICON_MOON  = '<svg viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>';
  var ICON_EYE     = '<svg viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  var ICON_EYE_OFF = '<svg viewBox="0 0 24 24"><path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

  /* ── Theme (persisted; defaults to OS preference) ── */
  function applyTheme(t) {
    document.documentElement.setAttribute("data-theme", t);
    if (themeIcon) themeIcon.innerHTML = (t === "light") ? ICON_MOON : ICON_SUN;
    if (themeBtn) themeBtn.title = (t === "light") ? "Switch to dark theme" : "Switch to light theme";
  }
  (function initTheme() {
    var t = null;
    try { t = localStorage.getItem("webwright.theme"); } catch (e) {}
    if (t !== "light" && t !== "dark") {
      t = (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) ? "light" : "dark";
    }
    applyTheme(t);
    // The preference is shared with the floating page widget via chrome.storage —
    // whichever surface toggles it, the other follows live.
    try {
      chrome.storage.local.get("webwright.theme", function(res) {
        var st = res && res["webwright.theme"];
        if ((st === "light" || st === "dark") && st !== document.documentElement.getAttribute("data-theme")) {
          applyTheme(st);
          try { localStorage.setItem("webwright.theme", st); } catch (e) {}
        }
      });
      chrome.storage.onChanged.addListener(function(changes, area) {
        if (area !== "local" || !changes["webwright.theme"]) return;
        var nv = changes["webwright.theme"].newValue;
        if (nv === "light" || nv === "dark") {
          applyTheme(nv);
          try { localStorage.setItem("webwright.theme", nv); } catch (e) {}
        }
      });
    } catch (e) {}
  })();
  if (themeBtn) themeBtn.addEventListener("click", function() {
    var next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
    try { localStorage.setItem("webwright.theme", next); } catch (e) {}
    try { chrome.storage.local.set({ "webwright.theme": next }); } catch (e) {}
    applyTheme(next);
  });

  /* ── Toast ── */
  var toastTimer = null;
  function showToast(text) {
    if (!toastEl) return;
    toastEl.textContent = text;
    toastEl.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function() { toastEl.classList.remove("show"); }, 1800);
  }

  var chatMode = (function() {
    try {
      var stored = localStorage.getItem("webwright.chatMode");
      return stored === "pro" ? "pro" : "quick";
    } catch (e) { return "quick"; }
  })();

  var isRunning = false;
  var currentMode = null; // "chat" | "agent" | null
  var autoScroll = true;
  var seenLogIds = {};
  var selectedProvider = "ollama_cloud";
  var loadedProviders = null;
  var agentStepCount = 0;
  var agentLogBubble = null; // The current agent log message bubble (for appending steps)
  var agentLogSteps  = null; // The steps container inside the agent log bubble

  var PROVIDERS = ["ollama_cloud", "ollama_local", "chatgpt", "claude", "gemini", "deepseek", "grok", "custom"];

  /* ── Rotating Placeholders ── */
  var placeholders = [
    "LLM timing out? Increase timeout",
    "Vision escalates automatically ",
    "Set a Vision model if not done yet.",
    "Long tasks? Use Kimi k 2.6 ",
    "Speed up tasks — lower Step Delay ",
    "More steps? Raise Max Steps in Settings",
    "Agent looping? Try a smarter model",
    "Payments & passwords need your input",
    "Ctrl+Enter to run agent mode",
    "Enter = chat  •  Ctrl+Enter = automate",
    "Claude Sonnet 4.6 best for paid",
    "Agent hallucinating? Try better models."
  ];

  /* ── Suggestion Pool (simple agent tasks) ── */
  var SUGGESTION_POOL = [
    // Open famous sites
    { text: "Open Instagram", desc: "Opens Instagram feed", icon: "nav" },
    { text: "Open YouTube", desc: "Opens YouTube homepage", icon: "nav" },
    { text: "Open Twitter", desc: "Opens Twitter/X feed", icon: "nav" },
    { text: "Open Reddit", desc: "Opens Reddit front page", icon: "nav" },
    { text: "Open LinkedIn", desc: "Opens LinkedIn feed", icon: "nav" },
    { text: "Open Facebook", desc: "Opens Facebook", icon: "nav" },
    { text: "Open WhatsApp Web", desc: "Opens WhatsApp Web", icon: "nav" },
    { text: "Open GitHub", desc: "Opens GitHub dashboard", icon: "nav" },
    { text: "Open Netflix", desc: "Opens Netflix homepage", icon: "nav" },
    { text: "Open Spotify", desc: "Opens Spotify web player", icon: "nav" },
    { text: "Open Pinterest", desc: "Opens Pinterest for inspiration", icon: "nav" },
    { text: "Open ChatGPT", desc: "Opens ChatGPT in a new tab", icon: "nav" },
    // Productivity
    { text: "Check my Gmail inbox", desc: "Opens Gmail and shows unread emails", icon: "mail" },
    { text: "Check my Outlook mail", desc: "Opens Outlook inbox", icon: "mail" },
    { text: "Open Google Calendar", desc: "Opens your Google Calendar", icon: "calendar" },
    { text: "Open Google Drive", desc: "Opens your Google Drive files", icon: "file" },
    { text: "Open Notion", desc: "Opens your Notion workspace", icon: "nav" },
    { text: "Create a new Google Doc", desc: "Opens a blank Google Doc", icon: "file" },
    // Shopping
    { text: "Open Amazon", desc: "Opens Amazon homepage", icon: "shop" },
    { text: "Open Flipkart", desc: "Opens Flipkart homepage", icon: "shop" },
    { text: "Open Myntra", desc: "Opens Myntra for shopping", icon: "shop" },
    { text: "Order food from Swiggy", desc: "Opens Swiggy ", icon: "shop" },
    { text: "Open Zomato", desc: "Opens Zomato for ", icon: "shop" },
    // Quick searches
    { text: "Search Amazon for headphones", desc: "Finds headphones on Amazon", icon: "search" },
    { text: "Search YouTube for tutorials", desc: "Searches YouTube for tutorial videos", icon: "search" },
    { text: "Search for flights to Mumbai", desc: "Finds flights on Google Flights", icon: "search" },
    { text: "Find hotels in Goa", desc: "Searches for hotel deals in Goa", icon: "search" },
    { text: "Find recipe for biryani", desc: "Searches for biryani recipe", icon: "search" },
    { text: "Search Google for latest tech news", desc: "Searches for technology news", icon: "search" },
    // Utilities
    { text: "Check today's weather", desc: "Opens weather site and reports conditions", icon: "weather" },
    { text: "Convert 100 USD to INR", desc: "Checks currency conversion rate", icon: "search" },
    { text: "Show cricket live scores", desc: "Opens live cricket scores", icon: "search" },
    { text: "Check stock market today", desc: "Opens stock market summary", icon: "search" },
  ];

  var CHIP_ICONS = {
    nav: '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    mail: '<svg viewBox="0 0 24 24"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22 6 12 13 2 6"/></svg>',
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    weather: '<svg viewBox="0 0 24 24"><path d="M17.5 19H9a7 7 0 110-14h.5"/><path d="M17.5 19a4.5 4.5 0 100-9h-1.8A7 7 0 109 19h8.5z"/></svg>',
    doc: '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    shop: '<svg viewBox="0 0 24 24"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 002 1.61h9.72a2 2 0 002-1.61L23 6H6"/></svg>',
    file: '<svg viewBox="0 0 24 24"><path d="M13 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>',
    calendar: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
  };

  /** Chips tailored to the page the user is currently on. */
  function contextualChipsFor(url) {
    var chips = [];
    var u = null, host = "";
    try { u = new URL(url); host = u.hostname.replace(/^www\./, ""); } catch (e) { return chips; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return chips;

    chips.push({ text: "Summarize this page", desc: "Quick summary of " + (host || "the page"), icon: "doc", mode: "chat" });

    if (host.indexOf("youtube.com") >= 0) {
      if (u.pathname === "/watch") chips.push({ text: "Like this video", desc: "Likes the video you're watching", icon: "nav" });
      else chips.push({ text: "Search YouTube for tutorials", desc: "Searches YouTube", icon: "search" });
    } else if (/(^|\.)(amazon|flipkart|myntra)\./.test(host)) {
      chips.push({ text: "Find cheaper alternatives", desc: "Searches for similar products", icon: "shop" });
    } else if (host.indexOf("github.com") >= 0) {
      chips.push({ text: "Explain this repository", desc: "What this project does", icon: "doc", mode: "chat" });
    } else if (/mail\.google\.|outlook\./.test(host)) {
      chips.push({ text: "Check my unread emails", desc: "Summarizes unread mail", icon: "mail" });
    } else if (/reddit\.com|news\.ycombinator/.test(host)) {
      chips.push({ text: "Summarize the comments", desc: "Key takes from the thread", icon: "doc", mode: "chat" });
    }
    return chips;
  }

  function renderRandomChips() {
    var container = document.getElementById("suggestionsContainer");
    if (!container) return;

    function render(items) {
      container.innerHTML = "";
      items.forEach(function(item, idx) {
        var btn = document.createElement("button");
        btn.className = "suggestion-chip";
        btn.setAttribute("data-text", item.text);
        if (item.mode) btn.setAttribute("data-mode", item.mode);
        btn.style.animationDelay = (2.0 + idx * 0.15) + "s";
        btn.innerHTML =
          '<div class="chip-icon">' + (CHIP_ICONS[item.icon] || CHIP_ICONS.search) + '</div>' +
          '<div class="chip-text">' +
            '<div class="chip-label"></div>' +
            '<div class="chip-desc"></div>' +
          '</div>';
        btn.querySelector(".chip-label").textContent = item.text;
        btn.querySelector(".chip-desc").textContent = item.desc;
        btn.addEventListener("click", function() {
          var text = btn.getAttribute("data-text");
          var mode = btn.getAttribute("data-mode");
          if (text && !isRunning) {
            if (mode === "chat" || text.toLowerCase().indexOf("summarize") >= 0) {
              chatSend(text);
            } else {
              // Run the task on the current tab — no tab-choice prompt.
              agentSend(text, true);
            }
          }
        });
        container.appendChild(btn);
      });
    }

    var shuffled = SUGGESTION_POOL.slice();
    for (var i = shuffled.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = shuffled[i]; shuffled[i] = shuffled[j]; shuffled[j] = tmp;
    }

    // Lead with chips relevant to the page the user is on, top up with random picks.
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, function(tabs) {
        var ctx = [];
        try { ctx = contextualChipsFor((tabs && tabs[0] && tabs[0].url) || ""); } catch (e) {}
        render(ctx.concat(shuffled).slice(0, 3));
      });
    } catch (e) {
      render(shuffled.slice(0, 3));
    }
  }
  function updateEmptyState(providers) {
    var chips = document.getElementById("suggestionsContainer");
    if (!noApiBanner || !chips) return;
    var key = providers && providers.ollama_cloud && providers.ollama_cloud.apiKey;
    if (!key || !key.trim()) {
      noApiBanner.classList.remove("hidden");
      chips.classList.add("hidden");
    } else {
      noApiBanner.classList.add("hidden");
      chips.classList.remove("hidden");
    }
  }

  var placeholderIdx = 0;
  var placeholderTimer = null;

  function startPlaceholderRotation() {
    if (placeholderTimer) return;
    placeholderTimer = setInterval(function() {
      if (document.activeElement === goalInput) return;
      placeholderIdx = (placeholderIdx + 1) % placeholders.length;
      goalInput.style.transition = "opacity 0.2s";
      goalInput.style.opacity = "0.5";
      setTimeout(function() {
        goalInput.placeholder = placeholders[placeholderIdx];
        goalInput.style.opacity = "1";
      }, 200);
    }, 4000);
  }

  function stopPlaceholderRotation() {
    if (placeholderTimer) { clearInterval(placeholderTimer); placeholderTimer = null; }
  }

  /* ═══════════════════════════════════════════
   * Markdown + Math rendering (marked.js + KaTeX, bundled in ../lib/)
   *
   * renderMarkdown(text)     → HTML string from full-spec markdown (tables,
   *                            nested lists, strikethrough, code blocks, etc.)
   * renderMathInBubble(el)   → typeset any LaTeX delimited by $…$, $$…$$,
   *                            \(…\) or \[…\] inside the bubble after innerHTML
   *                            has been set.
   *
   * If marked or KaTeX failed to load (e.g. file missing), we fall back to a
   * minimal escape-and-paragraph wrap so the chat stays readable.
   * ═══════════════════════════════════════════ */

  // Configure marked once: GFM (tables, strikethrough, autolinks), preserve line breaks.
  (function configureMarked() {
    if (typeof marked === "undefined" || !marked.setOptions) return;
    try {
      marked.setOptions({
        gfm: true,
        breaks: true,
        headerIds: false,
        mangle: false
      });
    } catch (_) {}
  })();

  function renderMarkdown(text) {
    if (!text) return "";
    if (typeof marked !== "undefined" && marked.parse) {
      try { return marked.parse(text); } catch (_) { /* fall through */ }
    }
    // Fallback: escape + paragraph wrap
    var esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return "<p>" + esc.replace(/\n\n+/g, "</p><p>").replace(/\n/g, "<br>") + "</p>";
  }

  function renderMathInBubble(el) {
    if (!el || typeof renderMathInElement === "undefined") return;
    try {
      renderMathInElement(el, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "\\[", right: "\\]", display: true },
          { left: "$",  right: "$",  display: false },
          { left: "\\(", right: "\\)", display: false }
        ],
        throwOnError: false,
        errorColor: "#cc6666",
        // Skip math inside <code>, <pre>, <script>, <noscript> so code samples
        // and shell prompts that contain stray dollars don't get hijacked.
        ignoredTags: ["script", "noscript", "style", "textarea", "pre", "code"]
      });
    } catch (_) { /* ignore: leave raw LaTeX visible rather than crash */ }
  }

  /* ═══════════════════════════════════════════
   * Messaging
   * ═══════════════════════════════════════════ */

  function sendMsg(msg) {
    return new Promise(function(resolve) {
      chrome.runtime.sendMessage(msg, function(res) {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(res);
      });
    });
  }

  /* ═══════════════════════════════════════════
   * Stream Helpers
   * ═══════════════════════════════════════════ */

  function hideEmpty() {
    if (streamEmpty) streamEmpty.style.display = "none";
  }

  var lastUserText = ""; // most recent user message — powers the Retry action

  /** Hover actions under an assistant bubble (Copy, optional Retry). */
  function buildMsgActions(content, retryText) {
    var actions = document.createElement("div");
    actions.className = "msg-actions";

    var copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "msg-action-btn";
    copyBtn.innerHTML = ICON_COPY + "<span>Copy</span>";
    copyBtn.addEventListener("click", function() {
      try { navigator.clipboard.writeText(typeof content === "string" ? content : ""); } catch (e) {}
      copyBtn.innerHTML = ICON_CHECK + "<span>Copied</span>";
      setTimeout(function() { copyBtn.innerHTML = ICON_COPY + "<span>Copy</span>"; }, 1200);
    });
    actions.appendChild(copyBtn);

    if (retryText) {
      var retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "msg-action-btn";
      retryBtn.title = "Ask again";
      retryBtn.innerHTML = ICON_RETRY + "<span>Retry</span>";
      retryBtn.addEventListener("click", function() {
        if (!isRunning) chatSend(retryText);
      });
      actions.appendChild(retryBtn);
    }
    return actions;
  }

  /** Small "→ Agent / → Chat" badge under a user message, showing how it was routed. */
  function markIntent(msgEl, intent) {
    if (!msgEl) return;
    var col = msgEl.querySelector(".msg-col");
    if (!col || col.querySelector(".intent-badge")) return;
    var b = document.createElement("div");
    b.className = "intent-badge " + (intent === "agent" ? "agent" : "chat");
    b.innerHTML = (intent === "agent" ? ICON_BOLT + "<span>Agent</span>" : ICON_CHAT + "<span>Chat</span>");
    col.appendChild(b);
  }

  function addChatMessage(type, content) {
    hideEmpty();
    var msg = document.createElement("div");
    msg.className = "chat-msg " + type;

    var bubble = document.createElement("div");
    bubble.className = "chat-bubble";

    if (type === "assistant") {
      bubble.innerHTML = renderMarkdown(content);
      renderMathInBubble(bubble);
    } else {
      bubble.textContent = content;
    }

    if (type === "system-info") {
      // Centered pill — no column wrapper or actions.
      msg.appendChild(bubble);
    } else {
      var col = document.createElement("div");
      col.className = "msg-col";
      col.appendChild(bubble);
      if (type === "assistant") col.appendChild(buildMsgActions(content, null));
      if (type === "user") lastUserText = content;
      msg.appendChild(col);
    }

    streamInner.insertBefore(msg, chatTyping);
    scrollToBottom();
    return msg;
  }

  /* Streaming assistant bubble: plain text + blinking caret while tokens arrive,
     then re-rendered as markdown on finish. Mirrors the in-page card's feel. */
  function createStreamingAssistant(userText) {
    hideEmpty();
    var msg = document.createElement("div");
    msg.className = "chat-msg assistant";
    var col = document.createElement("div");
    col.className = "msg-col";
    var bubble = document.createElement("div");
    bubble.className = "chat-bubble streaming";
    col.appendChild(bubble);
    msg.appendChild(col);
    streamInner.insertBefore(msg, chatTyping);
    scrollToBottom();
    return {
      append: function (full) {
        bubble.textContent = full;
        var c = document.createElement("span");
        c.className = "stream-caret";
        bubble.appendChild(c);
        scrollToBottom();
      },
      finish: function (full) {
        bubble.classList.remove("streaming");
        if (full && full.trim()) {
          bubble.innerHTML = renderMarkdown(full);
          renderMathInBubble(bubble);
        } else {
          bubble.textContent = "(no response)";
        }
        col.appendChild(buildMsgActions(full || "", userText || null));
        scrollToBottom();
      },
      fail: function (errText) {
        bubble.classList.remove("streaming");
        bubble.textContent = "Error: " + errText;
        if (userText) col.appendChild(buildMsgActions("", userText));
        scrollToBottom();
      }
    };
  }

  function scrollToBottom() {
    if (autoScroll) {
      requestAnimationFrame(function() {
        stream.scrollTop = stream.scrollHeight;
      });
    }
  }

  /* ═══════════════════════════════════════════
   * Agent Log Messages (rendered inline in chat)
   * ═══════════════════════════════════════════ */

  function esc(s) {
    var d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML;
  }

  function truncate(s, n) {
    if (!s) return "";
    return s.length > n ? s.slice(0, n) + "..." : s;
  }

  /** Strip technical selectors from text */
  function cleanTechnical(text) {
    if (!text) return "";
    return text.replace(/\[data-agent-id="[^"]*"\]/g, "target element").replace(/\s{2,}/g, " ").trim();
  }

  /* ── Live run progress (step counter · elapsed · vision flag) ── */
  var agentLogMeta = null;
  var agentRunStart = null;
  var runTimerId = null;
  var agentVisionMode = false;
  var lastStatusStep = 0;
  var lastStatusMax = 20;

  function fmtElapsed(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }

  function updateRunMeta() {
    if (!agentLogMeta) return;
    var parts = [];
    if (lastStatusStep > 0) parts.push("Step " + lastStatusStep + "/" + lastStatusMax);
    if (agentRunStart) parts.push(fmtElapsed(Date.now() - agentRunStart));
    if (agentVisionMode) parts.push("vision");
    agentLogMeta.textContent = parts.join(" · ");
  }

  function startRunTimer() {
    stopRunTimer();
    runTimerId = setInterval(updateRunMeta, 1000);
  }
  function stopRunTimer() {
    if (runTimerId) { clearInterval(runTimerId); runTimerId = null; }
  }

  /** Create the agent log bubble (one per agent run, steps appended live) */
  function createAgentLogBubble(goal) {
    hideEmpty();
    var msg = document.createElement("div");
    msg.className = "chat-msg agent-log";

    var bubble = document.createElement("div");
    bubble.className = "chat-bubble";

    bubble.innerHTML =
      '<div class="agent-log-header">' +
        '<svg viewBox="0 0 24 24"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>' +
        'Working on it' +
        '<span class="agent-log-meta"></span>' +
      '</div>' +
      '<div class="agent-log-steps" id="agentStepsContainer"></div>';

    msg.appendChild(bubble);
    streamInner.insertBefore(msg, chatTyping);

    agentLogBubble = msg;
    agentLogSteps = bubble.querySelector(".agent-log-steps");
    agentLogMeta = bubble.querySelector(".agent-log-meta");
    agentStepCount = 0;
    lastShownLabel = "";
    pendingThinking = null;
    pendingRawContent = null;
    pendingParsedAction = null;
    pendingOllamaResponse = null;
    pendingVisionThumb = null;
    agentVisionMode = false;
    agentRunStart = Date.now();
    startRunTimer();
    updateRunMeta();
    scrollToBottom();
  }

  var lastShownLabel = "";
  var isReplaying = false;

  /* ── LLM response buffer (attached to next visible step) ── */
  var pendingThinking = null;
  var pendingRawContent = null;
  var pendingParsedAction = null;
  var pendingOllamaResponse = null;
  var pendingVisionThumb = null; // annotated screenshot thumbnail (vision steps)

  /* ── Step icons (stroke SVGs, tinted via currentColor) ── */
  var STEP_ICONS = {
    navigate:   '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 014 10 15.3 15.3 0 01-4 10 15.3 15.3 0 01-4-10 15.3 15.3 0 014-10z"/></svg>',
    click:      '<svg viewBox="0 0 24 24"><path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z"/></svg>',
    type:       '<svg viewBox="0 0 24 24"><polyline points="4 7 4 4 20 4 20 7"/><line x1="9" y1="20" x2="15" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/></svg>',
    scroll:     '<svg viewBox="0 0 24 24"><polyline points="7 13 12 18 17 13"/><polyline points="7 6 12 11 17 6"/></svg>',
    wait:       '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    select:     '<svg viewBox="0 0 24 24"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"/></svg>',
    key:        '<svg viewBox="0 0 24 24"><polyline points="9 10 4 15 9 20"/><path d="M20 4v7a4 4 0 01-4 4H4"/></svg>',
    hover:      '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><line x1="12" y1="1" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="1" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="23" y2="12"/></svg>',
    tab_open:   '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    tab_switch: '<svg viewBox="0 0 24 24"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 014-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 01-4 4H3"/></svg>',
    tab_close:  '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
    vision:     '<svg viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
    retry:      '<svg viewBox="0 0 24 24"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 102.13-9.36L1 10"/></svg>',
    info:       '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    spark:      '<svg viewBox="0 0 24 24"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    learn:      '<svg viewBox="0 0 24 24"><path d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2z"/><path d="M22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z"/></svg>'
  };

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ""); } catch (e) { return url || ""; }
  }

  /** Executed-action → { text, sub, icon } in plain past-tense language */
  function describeExec(act, res) {
    switch (act.action) {
      case "click":
        return { text: "Clicked " + (act.description ? "“" + truncate(act.description, 60) + "”" : "an element"),
                 sub: res.clickedText ? "hit “" + truncate(res.clickedText, 50) + "”" : "", icon: "click" };
      case "type":
        if (act.then_submit) return { text: "Searched for “" + truncate(act.value || "", 50) + "”", sub: "", icon: "type" };
        return { text: "Typed “" + truncate(act.value || "", 50) + "”",
                 sub: act.description ? "into " + truncate(act.description, 45) : "", icon: "type" };
      case "navigate":
        return { text: "Going to " + hostOf(act.url), sub: truncate(act.url || "", 70), icon: "navigate" };
      case "scroll":
        return { text: "Scrolled " + (act.direction || "down") + " to see more", sub: "", icon: "scroll" };
      case "scroll_to":
        return { text: "Jumped to " + truncate(act.description || "an element", 50), sub: "", icon: "scroll" };
      case "wait":
        return { text: "Waiting for the page", sub: act.reason ? truncate(act.reason, 60) : "", icon: "wait" };
      case "select":
        return { text: "Chose “" + truncate(act.value || "", 50) + "”", sub: "", icon: "select" };
      case "key":
        return { text: "Pressed " + (act.key || "a key"), sub: "", icon: "key" };
      case "hover":
        return { text: "Hovering over " + truncate(act.description || "an element", 50), sub: "", icon: "hover" };
      case "open_tab":
        return { text: "Opened a new tab", sub: hostOf(act.url), icon: "tab_open" };
      case "switch_tab":
        return { text: "Switched to another tab",
                 sub: (res.stateAfter && res.stateAfter.url) ? hostOf(res.stateAfter.url) : "", icon: "tab_switch" };
      case "close_tab":
        return { text: "Closed a tab", sub: "", icon: "tab_close" };
      default:
        return { text: act.action || "Working…", sub: "", icon: "spark" };
    }
  }

  /** Technical escalation reason → short human phrase for the step's sub-line */
  function shortEscalationReason(r) {
    if (!r) return "";
    if (/unparseable|parse/i.test(r)) return "the model's reply wasn't usable";
    if (/0 interactive elements|Capture failed|Cannot inject/i.test(r)) return "the page couldn't be read";
    if (/repeated|cycle|stuck|oscillat|no observable|unchanged/i.test(r)) return "it was going in circles";
    if (/gave up/i.test(r)) return "the model was unsure";
    if (/Sticky vision/i.test(r)) return "this page works better visually";
    if (/PDF/i.test(r)) return "PDFs need the visual mode";
    if (/Vision \(SoM\)|Vision \d+ failed/i.test(r)) return "the marked-up view didn't resolve it";
    if (/failed/i.test(r)) return "the last action failed";
    return truncate(r, 80);
  }

  /** Log entry → { text, sub, tone, icon } or null (hidden internal noise) */
  function stepInfo(kind, data, label) {
    if (kind === "execution") {
      var act = data.action || {};
      var res = data.result || {};
      if (!res.success) {
        return { text: "That didn't work — trying another way",
                 sub: res.error ? truncate(String(res.error), 90) : "", tone: "fail", icon: "retry" };
      }
      var info = describeExec(act, res);
      var viaVision = data.mode === "vision_escalation" || act._somSelector != null || act.element != null ||
        (act.x != null && act.selector == null && act.action !== "scroll");
      if (viaVision && act.action !== "navigate") {
        info.sub = (info.sub ? info.sub + " · " : "") + "found visually";
      }
      info.tone = "ok";
      return info;
    }
    if (kind === "system") {
      if (!label) return null;
      // Raw-coordinate tier gets its own wording so it doesn't read as a
      // duplicate of the Set-of-Marks escalation shown just before it
      if (label.indexOf("Raw Coordinates") >= 0) {
        var whyR = shortEscalationReason(data.reason);
        return { text: "Looking again — pixel-precision mode", sub: whyR ? "because " + whyR : "", tone: "vision", icon: "vision" };
      }
      if (label.indexOf("Escalat") >= 0) {
        var why = shortEscalationReason(data.reason);
        return { text: "Taking a closer look at the screen", sub: why ? "because " + why : "", tone: "vision", icon: "vision" };
      }
      if (label.indexOf("Aborted") >= 0) return { text: "Task stopped", sub: "", tone: "info", icon: "info" };
      if (label.indexOf("Notice") >= 0) return { text: data.text || label, sub: "", tone: "info", icon: "info" };
      if (label.indexOf("PDF Detected") >= 0) return { text: "This is a PDF — working from screenshots", sub: "", tone: "vision", icon: "vision" };
      if (label.indexOf("New Tab Created") >= 0) return { text: "Opened a background tab to work in", sub: "", tone: "info", icon: "tab_open" };
      if (label.indexOf("Redirecting") >= 0) return { text: "This page can't be automated — starting from Google", sub: "", tone: "info", icon: "navigate" };
      return null;
    }
    if (kind === "error" || kind === "ollama_error") {
      if (label && label.indexOf("Rejected Image") >= 0) {
        return { text: "Your model can't see screenshots", sub: "Set a vision-capable model in Settings", tone: "fail", icon: "vision" };
      }
      return { text: "Hit a snag — retrying", sub: "", tone: "fail", icon: "retry" };
    }
    return null;
  }

  /** Decide if a log entry should appear as a step */
  function isVisibleLog(kind, data, label) {
    if (kind === "parsed_action") return false;
    if (kind === "page_state") return false;
    if (kind === "execution") {
      var act = data.action || {};
      if (act.action === "done" || act.action === "error") return false;
      return true;
    }
    if (kind === "error" || kind === "ollama_error") return true;
    if (kind === "system") {
      if (!label) return false;
      if (label.indexOf("Achieved") >= 0) return true; // for done summary
      // One escalation = up to THREE logs: the detection ("Escalation (Pre-Exec)"
      // / "(Post-Exec)"), the tier-level "Escalation → …", and the inner
      // "Escalating to Vision". Only the tier-level one renders as a step.
      if (label.indexOf("Escalation →") >= 0) return true;
      if (label.indexOf("Escalat") >= 0) return false;
      if (label.indexOf("Progress") >= 0) return true; // for progress summary
      if (label.indexOf("Aborted") >= 0) return true;
      if (label.indexOf("Notice") >= 0) return true;   // user-facing notice (e.g. opened a new tab)
      if (label.indexOf("PDF Detected") >= 0) return true;
      if (label.indexOf("New Tab Created") >= 0) return true;
      if (label.indexOf("Redirecting") >= 0) return true;
      return false;
    }
    return false;
  }

  /** Add a step to the current agent log bubble */
  function addAgentStep(log) {
    if (!agentLogSteps) return;

    var kind = log.kind || "system";
    var data = log.data || {};
    var label = log.label || "";

    // Buffer LLM data for attachment to next visible step
    if (kind === "thinking") {
      pendingThinking = data.thinkingText || null;
    }
    if (kind === "llm_raw") {
      pendingRawContent = data.rawContent || null;
    }
    if (kind === "parsed_action") {
      pendingParsedAction = data || null;
    }
    if (kind === "ollama_response") {
      pendingOllamaResponse = data || null;
    }

    if (!isVisibleLog(kind, data, label)) {
      // Manage thinking indicator
      if (kind === "ollama_request") showThinkingIndicator();
      if (kind === "ollama_response" || kind === "parsed_action") hideThinkingIndicator();
      return;
    }

    hideThinkingIndicator();

    // Handle done summary — special rendering
    if (kind === "system" && label && label.indexOf("Achieved") >= 0) {
      var summary = data.summary || "Task complete!";
      finishAgentLog("done", summary);
      VoiceController.narrateDone(summary); // speak the conclusion (voice mode only)
      return;
    }

    // Handle progress report
    if (kind === "system" && label && label.indexOf("Progress") >= 0) {
      var progSummary = data.summary || data.reason || "Partial progress made.";
      finishAgentLog("progress", progSummary);
      VoiceController.narrateDone(progSummary);
      return;
    }

    // Track vision mode for the header meta line
    if (kind === "system" && label && (label.indexOf("Escalat") >= 0 || label.indexOf("Vision") >= 0)) {
      agentVisionMode = true;
      updateRunMeta();
    }

    // Normal step
    var info = stepInfo(kind, data, label);
    if (!info) return;

    // Deduplicate consecutive identical steps
    var dedupeKey = info.text + "|" + (info.sub || "");
    if (dedupeKey === lastShownLabel) return;
    lastShownLabel = dedupeKey;

    // Voice narration of live steps (throttled / drop-stale inside VoiceController)
    VoiceController.narrate(info.text);

    var step = document.createElement("div");
    step.className = "agent-step-item tone-" + (info.tone || "info");

    // Capture buffered LLM data for this step
    var stepLLMData = null;
    if (pendingThinking || pendingRawContent || pendingParsedAction || pendingOllamaResponse || pendingVisionThumb) {
      stepLLMData = {
        thinking: pendingThinking,
        rawContent: pendingRawContent,
        parsedAction: pendingParsedAction,
        response: pendingOllamaResponse,
        visionThumb: pendingVisionThumb
      };
      pendingThinking = null;
      pendingRawContent = null;
      pendingParsedAction = null;
      pendingOllamaResponse = null;
      pendingVisionThumb = null;
    }

    // For error logs, extract real error info for the detail panel
    var errorDetail = null;
    if (kind === "error" || kind === "ollama_error") {
      var errMsg = label || "";
      if (data.error) errMsg += (errMsg ? ": " : "") + data.error;
      else if (data.message) errMsg += (errMsg ? ": " : "") + data.message;
      else if (data.raw) errMsg += (errMsg ? ": " : "") + (typeof data.raw === "string" ? data.raw.slice(0, 200) : JSON.stringify(data.raw).slice(0, 200));
      if (!errMsg) errMsg = JSON.stringify(data).slice(0, 300);
      errorDetail = errMsg;
    }

    // Escalation steps get special detail treatment: the buffered LLM data at
    // this moment belongs to the failed DOM attempt that CAUSED the switch —
    // label it as such instead of presenting it as this step's own work.
    var isEscalation = kind === "system" && label.indexOf("Escalat") >= 0;
    var hasDetail = !!stepLLMData || !!errorDetail || (isEscalation && !!data.reason);
    step.innerHTML =
      '<div class="step-icon">' + (STEP_ICONS[info.icon] || STEP_ICONS.spark) + '</div>' +
      '<div class="step-body">' +
        '<div class="step-primary"></div>' +
        (info.sub ? '<div class="step-secondary"></div>' : '') +
      '</div>' +
      (hasDetail ? '<div class="agent-step-expand">&#8250;</div>' : '');
    step.querySelector(".step-primary").textContent = info.text;
    if (info.sub) step.querySelector(".step-secondary").textContent = info.sub;

    if (hasDetail) {
      step.classList.add("has-detail");
      var detailEl = document.createElement("div");
      detailEl.className = "agent-step-detail";
      var detailHtml = "";

      // Raw model output — for debugging, hidden behind a toggle (shared below)
      var rawToggleHtml = "";
      if (stepLLMData && (stepLLMData.rawContent || stepLLMData.parsedAction)) {
        var rawDump = "";
        if (stepLLMData.rawContent) rawDump += stepLLMData.rawContent;
        if (stepLLMData.parsedAction) rawDump += (rawDump ? "\n\n" : "") + JSON.stringify(stepLLMData.parsedAction, null, 2);
        rawToggleHtml = '<button class="tech-toggle" type="button">Show raw data</button>' +
          '<pre class="detail-content tech-raw hidden">' + esc(rawDump) + '</pre>';
      }

      if (isEscalation) {
        // The buffered data here is the DOM attempt that triggered the switch —
        // show the trigger first, and label the old reasoning honestly.
        if (data.reason) {
          detailHtml += '<div class="detail-section">' +
            '<div class="detail-label">Why switching</div>' +
            '<div class="detail-prose">' + esc(data.reason) + '</div>' +
            '</div>';
        }
        if (stepLLMData && stepLLMData.thinking) {
          detailHtml += '<div class="detail-section">' +
            '<div class="detail-label">Previous attempt&#8217;s reasoning</div>' +
            '<div class="detail-prose">' + esc(stepLLMData.thinking) + '</div>' +
            '</div>';
        }
        detailHtml += rawToggleHtml;
      } else {

      if (stepLLMData && stepLLMData.visionThumb) {
        detailHtml += '<div class="detail-section">' +
          '<div class="detail-label">What it saw</div>' +
          '<img class="step-thumb" alt="Annotated screenshot the vision model analyzed" src="data:image/png;base64,' + stepLLMData.visionThumb + '" />' +
          '</div>';
      }

      if (stepLLMData && stepLLMData.thinking) {
        detailHtml += '<div class="detail-section">' +
          '<div class="detail-label">Why</div>' +
          '<div class="detail-prose">' + esc(stepLLMData.thinking) + '</div>' +
          '</div>';
      }

      // Friendly key/value rows built from the decided action + model info
      var rows = "";
      function kvRow(k, v) {
        return '<div class="kv-row"><span class="kv-k">' + esc(k) + '</span><span class="kv-v">' + esc(truncate(String(v), 140)) + '</span></div>';
      }
      var pa = stepLLMData && stepLLMData.parsedAction;
      if (pa) {
        if (pa.action) rows += kvRow("Action", pa.action);
        if (pa.description) rows += kvRow("Target", pa.description);
        if (pa.value) rows += kvRow("Text", pa.value);
        if (pa.url) rows += kvRow("URL", pa.url);
        if (pa.key) rows += kvRow("Key", pa.key);
        if (pa.direction) rows += kvRow("Direction", pa.direction);
        if (pa.element != null) rows += kvRow("Marked box", "#" + pa.element);
        if (pa.tabId != null) rows += kvRow("Tab", pa.tabId);
        if (pa.reason) rows += kvRow("Reason", pa.reason);
      }
      var resp = stepLLMData && stepLLMData.response;
      if (resp && (resp.model || resp.elapsed_ms)) {
        rows += kvRow("Model", (resp.model || "") + (resp.elapsed_ms ? " · " + (resp.elapsed_ms / 1000).toFixed(1) + "s" : ""));
      }
      if (rows) {
        detailHtml += '<div class="detail-section">' +
          '<div class="detail-label">Details</div>' +
          '<div class="detail-kv">' + rows + '</div>' +
          '</div>';
      }

      if (errorDetail) {
        detailHtml += '<div class="detail-section">' +
          '<div class="detail-label">What went wrong</div>' +
          '<div class="detail-prose is-error">' + esc(errorDetail) + '</div>' +
          '</div>';
      }

      detailHtml += rawToggleHtml;

      } // end non-escalation detail build

      detailEl.innerHTML = detailHtml;
      step.appendChild(detailEl);

      var techBtn = detailEl.querySelector(".tech-toggle");
      if (techBtn) {
        techBtn.addEventListener("click", function(e) {
          e.stopPropagation();
          var raw = detailEl.querySelector(".tech-raw");
          var nowHidden = raw.classList.toggle("hidden");
          techBtn.textContent = nowHidden ? "Show raw data" : "Hide raw data";
          scrollToBottom();
        });
      }

      // Click the row to expand; clicks inside the detail panel shouldn't collapse it
      step.addEventListener("click", function(e) {
        if (e.target.closest(".agent-step-detail")) return;
        step.classList.toggle("expanded");
        scrollToBottom();
      });
    }

    agentLogSteps.appendChild(step);
    scrollToBottom();
  }

  /** Finish the agent log bubble with a done summary or progress report */
  function finishAgentLog(type, summary) {
    if (!agentLogSteps) return;

    // Update header — keep the meta span (step count · total time) alive
    if (agentLogBubble) {
      var header = agentLogBubble.querySelector(".agent-log-header");
      if (header) {
        var metaText = agentLogMeta ? agentLogMeta.textContent : "";
        if (type === "done") {
          header.innerHTML =
            '<svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>' +
            'Done' +
            '<span class="agent-log-meta"></span>';
          header.style.color = "var(--green)";
        } else {
          header.innerHTML =
            '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>' +
            'Stopped early' +
            '<span class="agent-log-meta"></span>';
          header.style.color = "var(--text-muted)";
        }
        agentLogMeta = header.querySelector(".agent-log-meta");
        agentLogMeta.textContent = metaText;
      }
    }

    // Render final thinking if buffered (from last LLM call before done)
    if (pendingThinking) {
      var thinkStep = document.createElement("div");
      thinkStep.className = "agent-step-item tone-info has-detail";
      thinkStep.innerHTML =
        '<div class="step-icon">' + STEP_ICONS.spark + '</div>' +
        '<div class="step-body"><div class="step-primary">Final reasoning</div></div>' +
        '<div class="agent-step-expand">&#8250;</div>';
      var thinkDetail = document.createElement("div");
      thinkDetail.className = "agent-step-detail";
      thinkDetail.innerHTML = '<div class="detail-section">' +
        '<div class="detail-label">Why</div>' +
        '<div class="detail-prose">' + esc(pendingThinking) + '</div>' +
        '</div>';
      thinkStep.appendChild(thinkDetail);
      thinkStep.addEventListener("click", function(e) {
        if (e.target.closest(".agent-step-detail")) return;
        thinkStep.classList.toggle("expanded");
      });
      agentLogSteps.appendChild(thinkStep);
      pendingThinking = null;
    }

    // Normalize summary text
    if (typeof summary !== "string") summary = Array.isArray(summary) ? summary.join("\n") : String(summary || "Task complete!");
    summary = summary.trim() || "Task complete!";

    // Render the outcome as a normal assistant chat bubble — whether the agent
    // finished or stopped early. On failure the summary reads as a short recap of
    // what it did and why it couldn't finish (no green bullet list, no extra cards).
    addChatMessage("assistant", summary);

    scrollToBottom();

    // Freeze the meta line at its final value (total steps + total time)
    stopRunTimer();
    updateRunMeta();

    // Detach refs so subsequent chat LLM calls don't leak "Thinking..." into the finished bubble
    hideThinkingIndicator();
    agentLogBubble = null;
    agentLogSteps = null;
    agentLogMeta = null;
  }

  /* ── Thinking indicator inside agent log ── */
  var liveEl = null;

  /** Live "what's happening right now" line, pinned to the bottom of the log */
  function setLiveActivity(text) {
    if (!agentLogSteps) return;
    if (!liveEl || !liveEl.isConnected) {
      liveEl = document.createElement("div");
      liveEl.className = "agent-live";
      liveEl.innerHTML =
        '<span class="live-dots"><span></span><span></span><span></span></span>' +
        '<span class="live-text"></span>';
    }
    agentLogSteps.appendChild(liveEl); // re-append keeps it below the latest step
    liveEl.querySelector(".live-text").textContent = text;
    scrollToBottom();
  }

  function clearLiveActivity() {
    if (liveEl) { liveEl.remove(); liveEl = null; }
  }

  // Back-compat names used throughout this file
  function showThinkingIndicator() { setLiveActivity("Thinking…"); }
  function hideThinkingIndicator() { clearLiveActivity(); }

  /* ═══════════════════════════════════════════
   * Chat Send
   * ═══════════════════════════════════════════ */

  async function chatSend(text, alreadyEchoed) {
    if (!text) return null;

    var isPro = chatMode === "pro";
    if (!alreadyEchoed) {
      markIntent(addChatMessage("user", text), "chat");
      goalInput.value = "";
      goalInput.style.height = "";
    }

    var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    var tab = tabs[0];
    var tabId = (tab && tab.id) ? tab.id : null;

    if (isPro) setStatus("thinking", "Capturing screen...");
    else       setStatus("thinking", "Thinking...");
    chatTyping.classList.add("visible");

    // Stream the reply token-by-token over a Port (same engine as the in-page card).
    return await new Promise(function (resolve) {
      var port;
      try {
        port = chrome.runtime.connect({ name: "wa-chat" });
      } catch (e) {
        chatTyping.classList.remove("visible");
        addChatMessage("system-info", "Error: Couldn't reach the extension.");
        setStatus("error", "Chat error");
        resolve(null);
        return;
      }

      var sa = null;        // streaming bubble, created on the first token
      var acc = "";
      var settled = false;

      function settle(content) {
        if (settled) return;
        settled = true;
        chatTyping.classList.remove("visible");
        try { port.disconnect(); } catch (e) {}
        resolve(content);
      }

      port.onMessage.addListener(function (m) {
        if (!m) return;
        if (m.type === "CHAT_DELTA") {
          if (isPro) setStatus("thinking", "Thinking...");
          if (!sa) { chatTyping.classList.remove("visible"); sa = createStreamingAssistant(text); }
          acc += (m.delta || "");
          sa.append(acc);
        } else if (m.type === "CHAT_DONE") {
          var content = (m.content != null) ? m.content : acc;
          if (!sa) sa = createStreamingAssistant(text);
          sa.finish(content);

          currentMode = "chat";
          modeChip.textContent = "CHAT";
          modeChip.className = "mode-chip chat";
          modeChip.classList.remove("hidden");
          stepChip.classList.add("hidden");
          setStatus("idle", "Chat ready");

          // Auto-hand off to the agent when the chat model emits the signal phrase.
          if (content && /switching to agent mode/i.test(content)) {
            setTimeout(function () { agentSend(text, true); }, 400);
          }
          settle(content || null);   // return reply so Voice Mode can speak it
        } else if (m.type === "CHAT_ERROR") {
          if (sa) sa.fail(m.error || "Failed to process.");
          else addChatMessage("system-info", "Error: " + (m.error || "Failed to process."));
          setStatus("error", "Chat error");
          settle(null);
        }
      });

      port.onDisconnect.addListener(function () {
        if (settled) return;
        settled = true;
        if (sa) sa.fail("Connection lost.");
        else addChatMessage("system-info", "Error: Connection lost.");
        chatTyping.classList.remove("visible");
        setStatus("error", "Chat error");
        resolve(null);
      });

      try {
        port.postMessage({ type: "CHAT_STREAM", text: text, tabId: tabId, mode: chatMode });
      } catch (e) {
        settle(null);
      }
    });
  }

  /* ═══════════════════════════════════════════
   * Agent Send
   * ═══════════════════════════════════════════ */

  async function agentSend(text, useCurrentTab, alreadyEchoed) {
    if (!text || isRunning) return;

    if (!alreadyEchoed) {
      markIntent(addChatMessage("user", text), "agent");
      goalInput.value = "";
      goalInput.style.height = "";
    }

    var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    var tab = tabs[0];
    var tabId = (tab && tab.id) ? tab.id : null;

    setStatus("thinking", "Starting agent...");

    var result = await sendMsg({ type: "AGENT_SEND", text: text, tabId: tabId, useCurrentTab: !!useCurrentTab });

    if (!result || !result.success) {
      addChatMessage("system-info", "Error: " + ((result && result.error) || "Failed to start agent."));
      setStatus("error", "Agent error");
      return;
    }

    currentMode = "agent";
    isRunning = true;
    updateButtons();
    modeChip.textContent = "AGENT";
    modeChip.className = "mode-chip agent";
    modeChip.classList.remove("hidden");
    stepChip.classList.remove("hidden");

    // Create the agent log bubble in chat
    createAgentLogBubble(text);
    setStatus("active", "Agent running...");
  }

  /* ═══════════════════════════════════════════
   * Smart routing — one input, auto-decides Chat vs Agent and which tab.
   * Used by the single Send button, the Enter key, and Voice Mode.
   *   opts.forceAgent : skip intent classification, always run as agent
   *                     (Ctrl+Enter). Tab is still decided by the classifier.
   * Returns { intent, reply } so Voice Mode can speak the chat reply.
   * ═══════════════════════════════════════════ */
  async function routeMessage(text, opts) {
    opts = opts || {};
    if (!text || isRunning) return null;

    // Echo the user's message immediately so the UI feels responsive while the
    // classifier (which may make an LLM call) runs.
    var userMsgEl = addChatMessage("user", text);
    goalInput.value = "";
    goalInput.style.height = "";
    setStatus("thinking", "Thinking...");

    // Grab current tab so the classifier can decide current-vs-new tab.
    var tabUrl = "", tabTitle = "";
    try {
      var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs[0]) { tabUrl = tabs[0].url || ""; tabTitle = tabs[0].title || ""; }
    } catch (e) {}

    var res = null;
    try {
      res = await sendMsg({ type: "CLASSIFY_MESSAGE", text: text, tabUrl: tabUrl, tabTitle: tabTitle });
    } catch (e) {}

    var intent = opts.forceAgent ? "agent" : ((res && res.intent) || "chat");
    markIntent(userMsgEl, intent); // show how the message was routed

    if (intent === "agent") {
      // Always run on the current tab — never open a new one.
      agentSend(text, true, true);
      return { intent: "agent" };
    }
    var reply = await chatSend(text, true);
    return { intent: "chat", reply: reply };
  }

  /* ═══════════════════════════════════════════
   * Voice Mode — hands-free input (Web Speech STT) + output (TTS)
   *
   * STT: webkitSpeechRecognition (continuous). NOTE: Chrome streams mic audio
   *      to Google's servers — disclosed in the overlay + privacy policy.
   * TTS: speechSynthesis (fully on-device).
   *
   * Flow: listen → pause ~1.2s → classify (chat vs agent) → route to
   *       chatSend/agentSend → speak the reply / agent done-summary.
   * Echo guard: recognition results are dropped while TTS is speaking.
   * ═══════════════════════════════════════════ */
  var VoiceController = (function() {
    var SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    var SILENCE_MS = 1200;

    var enabled = false;
    var recognition = null;
    var state = "idle";           // idle | listening | speaking  (2 visible states)
    var silenceTimer = null;
    var finalTranscript = "";
    var lastInterim = "";          // latest interim text (continuous mode often never finalizes)
    var lastInputWasVoice = false; // gates agent narration TTS
    var restartGuard = false;      // prevents onend restart while we intentionally stop
    var pendingNarration = null;   // drop-stale narration slot
    var lastVoiceGoal = "";        // the goal of the current voice-initiated agent task
    var agentWorking = false;      // true while a voice-dispatched agent task runs (mic OFF)
    // Diagnostics / loop-breaker for failed recognition cycles
    var cycleStart = 0;
    var gotResultThisCycle = false;
    var emptyEndStreak = 0;
    var lastError = "";

    function supported() { return !!SpeechRec && !!window.speechSynthesis; }
    // Three states: Listening (mic live) | Thinking (busy) | Speaking (TTS).
    // The mic is IGNORED while Thinking or Speaking; it only listens otherwise.
    function setState(s) {
      state = s;
      if (!voiceOverlay) return;
      voiceOverlay.setAttribute("data-state", s);
      if (voiceStateLabel) {
        voiceStateLabel.textContent =
          s === "speaking" ? "Speaking…" :
          s === "thinking" ? "Thinking…" :
          s === "working"  ? "Working…" : "Listening…";
      }
    }

    function showOverlay(show) {
      if (!voiceOverlay) return;
      voiceOverlay.classList.toggle("hidden", !show);
    }

    function setTranscript(t) {
      if (voiceTranscript) voiceTranscript.textContent = t || "";
    }

    function buildRecognition() {
      var rec = new SpeechRec();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = navigator.language || "en-US";

      rec.onstart = function() {
        cycleStart = Date.now();
        gotResultThisCycle = false;
        console.log("[Voice] recognition started");
      };
      rec.onaudiostart  = function(){ console.log("[Voice] audio capture started (mic OK)"); };
      rec.onspeechstart = function(){ console.log("[Voice] speech detected"); };

      rec.onresult = function(event) {
        gotResultThisCycle = true;
        emptyEndStreak = 0;
        // Ignore the mic entirely while Thinking or Speaking — only listen when
        // we're actually in the listening state.
        if (state === "speaking" || state === "thinking") {
          // Don't let a stale silence timer fire mid-think/speak.
          if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
          return;
        }
        if (state !== "listening") setState("listening");

        var interim = "";
        for (var i = event.resultIndex; i < event.results.length; i++) {
          var res = event.results[i];
          if (res.isFinal) finalTranscript += res[0].transcript + " ";
          else interim += res[0].transcript;
        }
        lastInterim = interim; // remember it — in continuous mode a "final" may never arrive
        setTranscript((finalTranscript + interim).trim());

        // Restart the silence countdown on every result.
        if (silenceTimer) clearTimeout(silenceTimer);
        silenceTimer = setTimeout(onSilence, SILENCE_MS);
      };

      rec.onerror = function(event) {
        lastError = event.error || "unknown";
        console.warn("[Voice] recognition error:", lastError, event.message || "");
        if (lastError === "not-allowed" || lastError === "service-not-allowed") {
          addChatMessage("system-info", "Voice mode couldn't access the microphone (\"" + lastError + "\"). Grant mic permission for this extension, then turn voice mode on again. See the note below if no prompt appears.");
          micPermissionHelp();
          disable();
          return;
        }
        // "no-speech" / "network" / "aborted" — handled by the onend loop-breaker.
      };

      rec.onend = function() {
        if (!enabled || restartGuard || state === "speaking") return;

        var elapsed = Date.now() - cycleStart;
        // A healthy cycle that captured speech, or a long idle listen, is normal — restart quietly.
        if (gotResultThisCycle || elapsed > 1500) {
          emptyEndStreak = 0;
          try { rec.start(); } catch (e) {}
          return;
        }

        // Cycle ended almost immediately with no audio/result — recognition is
        // failing (usually mic permission or a network block). Break the loop
        // instead of restarting forever.
        emptyEndStreak++;
        console.warn("[Voice] empty recognition cycle #" + emptyEndStreak + " (lastError=" + lastError + ", elapsed=" + elapsed + "ms)");
        if (emptyEndStreak >= 3) {
          if (lastError === "network") {
            addChatMessage("system-info",
              "Voice mode can't reach the speech-recognition service. This happens in privacy-focused browsers like Brave that disable Google's speech backend — use Chrome, Edge, Opera, or Vivaldi for Voice Mode. (If you're on one of those, check your internet connection.)");
            disable();
            return;
          }
          addChatMessage("system-info",
            "Voice mode can't capture audio (it keeps stopping instantly) — usually a microphone-permission issue. Click below to grant access via a quick permission page, then re-enable voice mode.");
          micPermissionHelp();
          disable();
          return;
        }
        try { rec.start(); } catch (e) {}
      };

      return rec;
    }

    // Offer a reliable way to grant mic permission: open the extension's
    // permission helper page in a normal tab, where the prompt always appears.
    function micPermissionHelp() {
      try {
        var url = chrome.runtime.getURL("mic-permission.html");
        addChatMessage("system-info", "Open the microphone permission page: " + url + " (or click the link if shown), allow access, then turn voice mode back on.");
        chrome.tabs.create({ url: url });
      } catch (e) {}
    }

    function onSilence() {
      // Include the latest interim — continuous-mode Chrome frequently never
      // emits a "final" result, so relying on finalTranscript alone hangs.
      var text = (finalTranscript + " " + lastInterim).trim();
      finalTranscript = "";
      lastInterim = "";
      setTranscript("");
      if (!text) return;            // genuine silence / noise — keep listening
      dispatchTranscript(text);
    }

    async function dispatchTranscript(text) {
      // Enter "thinking" — mic is ignored until we finish speaking the reply.
      setState("thinking");
      setTranscript("");
      lastInputWasVoice = true;

      var tabId = null, tabUrl = "", tabTitle = "";
      try {
        var tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tabs[0]) { tabId = tabs[0].id || null; tabUrl = tabs[0].url || ""; tabTitle = tabs[0].title || ""; }
      } catch (e) {}

      // Classify chat vs agent (auto-routes action requests to the agent).
      var intent = "agent";
      try {
        var res = await sendMsg({ type: "CLASSIFY_MESSAGE", text: text, tabUrl: tabUrl, tabTitle: tabTitle });
        if (res && res.intent) intent = res.intent;
      } catch (e) { /* default agent */ }

      if (intent === "chat") {
        // Show the exchange on screen, then use the dedicated flirty voice path.
        markIntent(addChatMessage("user", text), "chat");
        var vr = await sendMsg({ type: "VOICE_CHAT", text: text, tabId: tabId });
        var reply = (vr && vr.success && vr.content) ? vr.content : "";
        if (reply) addChatMessage("assistant", reply);
        lastInputWasVoice = false; // chat turn done — don't narrate later agent tasks
        speak(reply || "Hmm, I didn't quite catch that, say it again?");
      } else {
        if (isRunning) {
          lastInputWasVoice = false;
          speak("I'm already on something for you, hang tight.");
          return;
        }
        lastVoiceGoal = text;       // remembered so narrateDone can log the action
        agentWorking = true;        // mic stays OFF until the task finishes
        markIntent(addChatMessage("user", text), "agent");
        speak("On it!");            // after this, resumeListening → "Working…" (no mic)
        // Always run on the current tab. lastInputWasVoice stays true so the
        // agent-log hooks narrate progress; narrateDone() resets it when done.
        agentSend(text, true, true); // alreadyEchoed=true (we echoed above)
      }
    }

    /* ── Text-to-speech ── */
    // Make an LLM reply sound natural spoken aloud: no markdown, code, emojis,
    // or raw URLs (which sound terrible read out).
    function plainTextForSpeech(md) {
      if (!md) return "";
      var s = String(md)
        .replace(/```[\s\S]*?```/g, " ")                  // fenced code → drop
        .replace(/`([^`]+)`/g, "$1")                       // inline code
        .replace(/\$\$[\s\S]*?\$\$/g, " ")                 // display math → drop
        .replace(/\$[^$\n]+\$/g, " ")                      // inline math → drop
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")             // images → drop
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")           // [text](url) → text
        // Raw URLs → just the site name, drop the rest.
        .replace(/\bhttps?:\/\/(?:www\.)?([^\/\s)]+)[^\s)]*/gi, function (_, host) {
          return (host || "").split(".")[0] || "a link";
        })
        .replace(/\bwww\.([^\/\s)]+)[^\s)]*/gi, function (_, host) {
          return (host || "").split(".")[0] || "a link";
        })
        .replace(/^#{1,6}\s+/gm, "")                        // headers
        .replace(/^\s*[-*+]\s+/gm, "")                      // bullet markers
        .replace(/^\s*\d+\.\s+/gm, "")                      // numbered markers
        .replace(/[*_~>#|`]/g, " ")                         // leftover md punctuation
        // Strip emoji & pictographs.
        .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}️‍]/gu, "")
        .replace(/\s{2,}/g, " ")
        .replace(/\s+([,.!?;:])/g, "$1")                   // tidy space before punctuation
        .trim();
      return s;
    }

    // Stop capturing audio without tearing voice mode down (mic OFF).
    function stopMic() {
      restartGuard = true;                 // block onend auto-restart
      try { recognition && recognition.stop(); } catch (e) {}
    }

    // Resume listening after a spoken reply. Always safe to call.
    // While a voice-dispatched agent task runs, the mic stays OFF and the bar
    // shows "Working…" instead — we only listen once the agent is done.
    function resumeListening() {
      if (!enabled) { setState("idle"); return; }
      if (agentWorking) { stopMic(); setState("working"); return; }
      setTimeout(function () {
        if (!enabled || agentWorking) { if (agentWorking) { stopMic(); setState("working"); } return; }
        restartGuard = false;
        setState("listening");
        try { recognition && recognition.start(); } catch (e) { /* already running */ }
      }, 250);
    }

    // On-device TTS. Watchdog + poll are essential: Chrome's SpeechSynthesis
    // often never fires onend after a few utterances, which would kill listening.
    function speak(text) {
      var clean = plainTextForSpeech(text);
      if (!clean || !window.speechSynthesis) { resumeListening(); return; }

      try { window.speechSynthesis.cancel(); } catch (e) {}
      setState("speaking");

      var utter = new SpeechSynthesisUtterance(clean.slice(0, 700));
      utter.lang = navigator.language || "en-US";
      utter.rate = 1.0;
      utter.pitch = 1.05; // a touch warmer
      var voice = pickVoice();
      if (voice) utter.voice = voice;

      var finished = false, watchdog = null, resumePoll = null;
      function finish() {
        if (finished) return;
        finished = true;
        if (watchdog) { clearTimeout(watchdog); watchdog = null; }
        if (resumePoll) { clearInterval(resumePoll); resumePoll = null; }
        resumeListening();
      }
      utter.onend = finish;
      utter.onerror = finish;

      var estMs = Math.min(Math.ceil(clean.length / 14) * 1000 + 1200, 22000);
      watchdog = setTimeout(finish, estMs);

      resumePoll = setInterval(function () {
        try {
          if (window.speechSynthesis.speaking && window.speechSynthesis.paused) {
            window.speechSynthesis.resume(); // Chrome silent-pause bug
          }
          if (!window.speechSynthesis.speaking && !window.speechSynthesis.pending) {
            finish(); // finished but onend may not have fired
          }
        } catch (e) {}
      }, 500);

      try { window.speechSynthesis.speak(utter); } catch (e) { finish(); }
    }

    // Pick the best female voice available, per browser:
    //  • Chrome → "Google US English" (its high-quality network female voice)
    //  • Edge   → "Aria"/"Jenny" Online (Natural) — Azure neural female voices
    //  • Brave  → Microsoft Zira (Brave strips the better voices, so the local
    //             named-female voice is used instead)
    //  • Others → a named female voice (Zira / Hazel / etc.) in your language.
    var cachedVoice = null;
    function pickVoice() {
      if (cachedVoice) return cachedVoice;
      var voices = window.speechSynthesis.getVoices() || [];
      if (!voices.length) return null;
      var twoLetter = (navigator.language || "en-US").toLowerCase().slice(0, 2);
      function isLang(v) { return v.lang && v.lang.toLowerCase().startsWith(twoLetter); }
      var FEMALE = /\b(zira|hazel|aria|jenny|ana|michelle|emma|ava|female|samantha|susan|fiona|tessa)\b/i;
      cachedVoice =
        // Chrome's Google voice in your language (female, best quality)
        voices.find(function(v){ return isLang(v) && /google/i.test(v.name); }) ||
        // Edge's Online (Natural) neural female voices (Aria / Jenny / …)
        voices.find(function(v){ return isLang(v) && /natural|online/i.test(v.name) && FEMALE.test(v.name); }) ||
        // Otherwise a named female voice in your language (Zira on Windows/Brave)
        voices.find(function(v){ return isLang(v) && FEMALE.test(v.name); }) ||
        voices.find(function(v){ return FEMALE.test(v.name); }) ||
        voices.find(isLang) ||
        voices[0];
      return cachedVoice;
    }

    /* ── Agent narration (called from agent-log hooks) ── */
    function narrate(text) {
      if (!enabled || !lastInputWasVoice) return;
      if (!text) return;
      // Drop-stale: if we're mid-speech, queue only the latest snippet.
      if (state === "speaking") { pendingNarration = text; return; }
      speak(text);
    }
    function narrateDone(summary) {
      if (!enabled || !lastInputWasVoice) return;
      lastInputWasVoice = false; // task finished — stop gating further narration
      agentWorking = false;      // task done → mic may resume after we speak
      pendingNarration = null;
      // Remember what we did so the companion can reference it later.
      if (lastVoiceGoal || summary) {
        try { sendMsg({ type: "VOICE_REMEMBER", goal: lastVoiceGoal, summary: summary || "" }); } catch (e) {}
      }
      lastVoiceGoal = "";
      if (summary) speak(summary);   // → resumeListening (agentWorking now false → listen)
      else resumeListening();        // no summary → just go back to listening
    }

    // Safety net: the agent can also end via error / user-stop, which never
    // fires narrateDone. Called on any terminal AGENT_STATUS so we never get
    // stuck in "Working…" with the mic off. Guarded so it won't fight a normal
    // spoken summary (which clears agentWorking immediately).
    function onAgentEnded() {
      if (!enabled) return;
      setTimeout(function () {
        if (!enabled || !agentWorking) return;   // narrateDone already handled it
        agentWorking = false;
        lastInputWasVoice = false;
        pendingNarration = null;
        lastVoiceGoal = "";
        if (state !== "speaking") resumeListening();
      }, 1200);
    }

    /* ── Lifecycle ── */
    async function enable() {
      // Brave disables Google's Web Speech backend for privacy, so voice
      // transcription can't work there. Tell the user to use Chrome/Edge.
      var brave = false;
      try {
        if (navigator.brave && typeof navigator.brave.isBrave === "function") {
          brave = await navigator.brave.isBrave();
        }
      } catch (e) { /* not Brave or detection failed */ }

      if (brave) {
        addChatMessage("system-info", "Voice Mode isn't available in Brave — Brave disables the speech-recognition service that Voice Mode relies on. Please use Chrome or Edge for the microphone.");
        return;
      }

      if (!supported()) {
        addChatMessage("system-info", "Voice Mode isn't supported in this browser (it needs the Web Speech API). Please use Chrome or Edge.");
        return;
      }

      enabled = true;
      finalTranscript = "";
      lastInterim = "";
      restartGuard = false;
      // Warm up the voice list (async on some platforms).
      if (window.speechSynthesis && window.speechSynthesis.onvoiceschanged === null) {
        window.speechSynthesis.onvoiceschanged = function(){ cachedVoice = null; pickVoice(); };
      }
      if (voiceBtn) { voiceBtn.classList.add("active"); voiceBtn.setAttribute("aria-pressed", "true"); }
      showOverlay(true);
      setState("listening");
      setTranscript("");

      // Best-effort permission warm-up, then start recognition (which requests
      // the mic itself and surfaces denials via onerror).
      try {
        if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
          var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach(function(t){ t.stop(); });
        }
      } catch (e) { /* don't abort — recognition.start() will prompt/error */ }
      recognition = buildRecognition();
      try { recognition.start(); } catch (e) {}
    }

    function disable() {
      enabled = false;
      restartGuard = true;
      lastInputWasVoice = false;
      agentWorking = false;
      pendingNarration = null;
      lastVoiceGoal = "";
      if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
      try { recognition && recognition.stop(); } catch (e) {}
      try { window.speechSynthesis && window.speechSynthesis.cancel(); } catch (e) {}
      recognition = null;
      // Clear the voice conversation memory (fresh session next time).
      try { sendMsg({ type: "VOICE_RESET" }); } catch (e) {}
      if (voiceBtn) { voiceBtn.classList.remove("active"); voiceBtn.setAttribute("aria-pressed", "false"); }
      showOverlay(false);
      setState("idle");
      setTranscript("");
    }

    function toggle() { enabled ? disable() : enable(); }

    return {
      toggle: toggle,
      enable: enable,
      disable: disable,
      isActive: function() { return enabled; },
      narrate: narrate,
      narrateDone: narrateDone,
      onAgentEnded: onAgentEnded
    };
  })();

  /* ═══════════════════════════════════════════
   * Stop Agent
   * ═══════════════════════════════════════════ */

  async function stopAgent() {
    await sendMsg({ type: "STOP_AGENT" });
    isRunning = false;
    updateButtons();
    setStatus("idle", "Stopped by user.");
    VoiceController.onAgentEnded(); // exit "Working…" + resume mic (guarded)
  }

  /* ── "Working on tab" banner ── */
  var runTabId = null;

  function showRunBanner(tabId) {
    if (!runBanner || tabId == null) return;
    runTabId = tabId;
    try {
      chrome.tabs.get(tabId, function(tab) {
        if (chrome.runtime.lastError || !tab) return;
        var host = "";
        try { host = new URL(tab.url).hostname.replace(/^www\./, ""); } catch (e) {}
        runBannerText.innerHTML = 'Working on <b></b>';
        runBannerText.querySelector("b").textContent = tab.title ? truncate(tab.title, 44) : (host || "this tab");
        runBanner.classList.remove("hidden");
      });
    } catch (e) {}
  }

  function hideRunBanner() {
    runTabId = null;
    if (runBanner) runBanner.classList.add("hidden");
  }

  if (runBannerView) runBannerView.addEventListener("click", function() {
    if (runTabId == null) return;
    try {
      chrome.tabs.get(runTabId, function(tab) {
        if (chrome.runtime.lastError || !tab) return;
        chrome.tabs.update(runTabId, { active: true });
        if (tab.windowId != null) chrome.windows.update(tab.windowId, { focused: true });
      });
    } catch (e) {}
  });

  /* ── UI helpers ── */
  function updateButtons() {
    if (isRunning) {
      inputActions.classList.add("hidden");
      stopActions.classList.remove("hidden");
      goalInput.disabled = true;
      activityBar.classList.add("active");
      stopPlaceholderRotation();
    } else {
      inputActions.classList.remove("hidden");
      stopActions.classList.add("hidden");
      goalInput.disabled = false;
      activityBar.classList.remove("active");
      hideThinkingIndicator();
      startPlaceholderRotation();
    }
  }

  function setStatus(type, message) {
    statusDot.className = "status-dot";
    if (type === "active" || type === "capturing" || type === "acting") {
      statusDot.classList.add("active");
    } else if (type === "thinking") {
      statusDot.classList.add("thinking");
    } else if (type === "error" || type === "stopped") {
      statusDot.classList.add("error");
    }
    statusMsg.textContent = message;
  }

  function clearStream() {
    seenLogIds = {};
    agentLogBubble = null;
    agentLogSteps = null;
    agentLogMeta = null;
    stopRunTimer();
    clearLiveActivity();
    agentStepCount = 0;
    lastShownLabel = "";
    isReplaying = false;
    var children = Array.from(streamInner.children);
    children.forEach(function(c) {
      if (c !== streamEmpty && c !== chatTyping) c.remove();
    });
    streamEmpty.style.display = "";
    currentMode = null;
    modeChip.classList.add("hidden");
    stepChip.classList.add("hidden");
    // Re-trigger tagline animation and refresh suggestion chips
    var tagEl = document.getElementById("taglineText");
    if (tagEl) { tagEl.textContent = ""; tagEl.classList.remove("done"); }
    typeTagline();
    renderRandomChips();
    updateEmptyState(loadedProviders);
  }

  /* ── Provider Tab Switching ── */
  function initProviderTabs() {
    var tabs = providerTabs.querySelectorAll(".provider-tab");
    tabs.forEach(function(tab) {
      tab.addEventListener("click", function() {
        selectProviderTab(tab.getAttribute("data-provider"));
      });
    });
  }

  function selectProviderTab(provider) {
    selectedProvider = provider;
    var tabs = providerTabs.querySelectorAll(".provider-tab");
    tabs.forEach(function(t) {
      t.classList.toggle("selected", t.getAttribute("data-provider") === provider);
    });
    PROVIDERS.forEach(function(p) {
      var panel = document.getElementById("cfg-" + p);
      if (panel) panel.classList.toggle("active", p === provider);
    });
    // Stale test results belong to the previous provider
    if (testResult) testResult.className = "test-result";
  }

  function readProviderFields() {
    var providers = {};
    PROVIDERS.forEach(function(p) {
      providers[p] = {};
      document.querySelectorAll('[data-cfg^="' + p + '."]').forEach(function(inp) {
        var key = inp.getAttribute("data-cfg").split(".")[1];
        var val = inp.value.trim();
        if (val === "__custom__" && inp.tagName === "SELECT") {
          var ci = inp.parentElement.querySelector('input[id$="Custom"]');
          if (ci) val = ci.value.trim();
        }
        providers[p][key] = val;
      });
    });
    return providers;
  }

  function writeProviderFields(providers) {
    if (!providers) return;
    PROVIDERS.forEach(function(p) {
      if (!providers[p]) return;
      Object.keys(providers[p]).forEach(function(key) {
        var inp = document.querySelector('[data-cfg="' + p + "." + key + '"]');
        if (!inp) return;
        var val = providers[p][key] || "";
        if (inp.tagName === "SELECT") {
          var exists = Array.from(inp.options).some(function(o) { return o.value === val; });
          var ci = inp.parentElement.querySelector('input[id$="Custom"]');
          if (exists) {
            inp.value = val;
            if (ci) ci.classList.add("hidden");
          } else {
            inp.value = "__custom__";
            if (ci) { ci.value = val; ci.classList.remove("hidden"); }
          }
        } else {
          inp.value = val;
        }
      });
    });
  }

  /* ── Settings ── */
  var hiddenSitesRow = document.getElementById("hiddenSitesRow");
  var hiddenSitesCount = document.getElementById("hiddenSitesCount");
  var hiddenSitesReset = document.getElementById("hiddenSitesReset");

  // Sites where the user hid the floating widget via its × button
  function refreshHiddenSites() {
    if (!hiddenSitesRow) return;
    try {
      chrome.storage.local.get("waHiddenSites", function(res) {
        var list = (res && res.waHiddenSites) || [];
        hiddenSitesRow.classList.toggle("hidden", list.length === 0);
        if (hiddenSitesCount) hiddenSitesCount.textContent = String(list.length);
      });
    } catch (e) {}
  }
  if (hiddenSitesReset) hiddenSitesReset.addEventListener("click", function() {
    try { chrome.storage.local.set({ waHiddenSites: [] }); } catch (e) {}
    hiddenSitesRow.classList.add("hidden");
    showToast("Floating assistant restored on all sites");
  });

  function toggleSettings() {
    settingsDrawer.classList.toggle("open");
    settingsBtn.classList.toggle("active");
    if (settingsDrawer.classList.contains("open")) refreshHiddenSites();
  }

  async function saveSettings() {
    var providers = readProviderFields();
    var config = {
      provider: selectedProvider,
      providers: providers,
      maxSteps: parseInt(cfgMaxSteps.value, 10) || 20,
      interStepDelay: parseInt(cfgDelay.value, 10) || 2000,
      llmTimeout: parseInt(cfgTimeout.value, 10) || 100000,
      wallTimeout: (parseInt(cfgWallTimeout.value, 10) || 300) * 1000,
      floatingAssistant: cfgFloatingAssistant ? cfgFloatingAssistant.checked : true
    };
    await sendMsg({ type: "SAVE_CONFIG", config: config });
    loadedProviders = providers;
    updateEmptyState(providers);
    toggleSettings();
    showToast("Settings saved");
  }

  /* ── Test connection (uses current, unsaved field values) ── */
  async function testConnection() {
    if (!testBtn || !testResult) return;
    var providers = readProviderFields();
    var cfg = providers[selectedProvider] || {};
    testResult.className = "test-result show busy";
    testResult.textContent = "Testing " + selectedProvider.replace(/_/g, " ") + "…";
    testBtn.disabled = true;
    var res = await sendMsg({ type: "TEST_PROVIDER", provider: selectedProvider, cfg: cfg });
    testBtn.disabled = false;
    if (res && res.success) {
      testResult.className = "test-result show ok";
      testResult.textContent = "✓ Connected — model replied in " + (res.ms != null ? (res.ms / 1000).toFixed(1) + "s" : "time");
    } else {
      testResult.className = "test-result show fail";
      testResult.textContent = "✕ " + ((res && res.error) || "Connection failed. Check endpoint, key and model.");
    }
  }

  /* ── Show/hide toggles on API-key fields (added dynamically) ── */
  function initKeyEyes() {
    document.querySelectorAll('input.field-input[type="password"]').forEach(function(inp) {
      if (inp.parentElement && inp.parentElement.classList.contains("key-wrap")) return;
      var wrap = document.createElement("div");
      wrap.className = "key-wrap";
      inp.parentNode.insertBefore(wrap, inp);
      wrap.appendChild(inp);
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "key-eye";
      btn.title = "Show / hide key";
      btn.innerHTML = ICON_EYE;
      btn.addEventListener("click", function() {
        var show = inp.type === "password";
        inp.type = show ? "text" : "password";
        btn.innerHTML = show ? ICON_EYE_OFF : ICON_EYE;
      });
      wrap.appendChild(btn);
    });
  }

  /* ═══════════════════════════════════════════
   * Init
   * ═══════════════════════════════════════════ */

  async function init() {
    initProviderTabs();

    var status = await sendMsg({ type: "GET_STATUS" });
    if (status) {
      isRunning = status.running;
      if (status.goal) goalInput.value = status.goal;
      stepChip.textContent = (status.step || 0) + " / " + (status.maxSteps || 20);
      updateButtons();

      if (status.running) {
        // Restore agent view — replay logs into a chat-style agent log bubble
        currentMode = "agent";
        modeChip.textContent = "AGENT";
        modeChip.className = "mode-chip agent";
        modeChip.classList.remove("hidden");
        stepChip.classList.remove("hidden");
        createAgentLogBubble(status.goal || "");
        lastStatusStep = status.step || 0;
        lastStatusMax = status.maxSteps || 20;
        updateRunMeta();
        if (status.tabId != null) showRunBanner(status.tabId);

        if (status.logs) {
          isReplaying = true;
          status.logs.forEach(function(log) {
            if (seenLogIds[log.id]) return;
            seenLogIds[log.id] = true;
            addAgentStep(log);
          });
          isReplaying = false;
        }
      }
    }

    var cfgRes = await sendMsg({ type: "LOAD_CONFIG" });
    if (cfgRes && cfgRes.config) {
      var cfg = cfgRes.config;
      selectedProvider = cfg.provider || "ollama_cloud";
      selectProviderTab(selectedProvider);
      if (cfg.providers) writeProviderFields(cfg.providers);
      cfgMaxSteps.value = cfg.maxSteps || 20;
      cfgDelay.value    = cfg.interStepDelay || 2000;
      cfgTimeout.value  = cfg.llmTimeout || 100000;
      cfgWallTimeout.value = Math.round((cfg.wallTimeout || 300000) / 1000);
      if (cfgFloatingAssistant) cfgFloatingAssistant.checked = (cfg.floatingAssistant !== false);
      loadedProviders = cfg.providers || {};
    }

    stream.addEventListener("scroll", function() {
      var s = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
      autoScroll = s < 60;
    });

    startPlaceholderRotation();
    renderRandomChips();
    updateEmptyState(loadedProviders);

    // Tagline typewriter animation
    typeTagline();
  }

  function typeTagline() {
    var el = document.getElementById("taglineText");
    if (!el) return;
    var line1 = "Stop browsing.";
    var line2 = " Start delegating.";
    var full = line1 + line2;
    var i = 0;
    var speed = 55; // ms per character
    var pauseAfterLine1 = 400; // pause between the two sentences

    function tick() {
      if (i < full.length) {
        el.textContent = full.slice(0, i + 1);
        i++;
        // Pause after the period in "Stop browsing."
        var delay = (i === line1.length) ? pauseAfterLine1 : speed;
        setTimeout(tick, delay);
      } else {
        // Typing done — trigger glow sweep
        el.classList.add("done");
      }
    }

    // Small delay before typing starts so orb animation lands first
    setTimeout(tick, 700);
  }

  /* ═══════════════════════════════════════════
   * Listen for broadcasts
   * ═══════════════════════════════════════════ */

  chrome.runtime.onMessage.addListener(function(msg) {
    if (msg.type === "AGENT_STATUS") {
      isRunning = msg.running;
      updateButtons();
      setStatus(msg.status, msg.message || "");
      stepChip.textContent = (msg.step || 0) + " / " + (msg.maxSteps || 20);

      // Live progress in the agent bubble header + the "working on tab" banner
      lastStatusStep = msg.step || 0;
      lastStatusMax = msg.maxSteps || 20;
      updateRunMeta();
      if (msg.running && msg.tabId != null && runTabId !== msg.tabId) {
        showRunBanner(msg.tabId);
      }

      // Live "what's happening now" line at the bottom of the agent log
      if (msg.status === "capturing") setLiveActivity("Reading the page…");
      else if (msg.status === "thinking") setLiveActivity("Deciding the next move…");
      else if (msg.status === "acting") setLiveActivity("Doing it…");

      if (msg.status === "done" || msg.status === "error" || msg.status === "stopped" || msg.status === "idle") {
        isRunning = false;
        updateButtons();
        hideThinkingIndicator();
        stopRunTimer();
        updateRunMeta();
        hideRunBanner();
        VoiceController.onAgentEnded(); // exit "Working…" + resume mic (guarded)
      }
    }

    if (msg.type === "AGENT_LOG") {
      var log = msg.log;
      if (seenLogIds[log.id]) return;
      seenLogIds[log.id] = true;
      addAgentStep(log);
    }

    if (msg.type === "AGENT_VISION_SHOT") {
      // Buffered like thinking/raw output — attached to the next visible step's detail
      pendingVisionThumb = msg.thumb || null;
    }
  });

  /* ═══════════════════════════════════════════
   * Event Bindings
   * ═══════════════════════════════════════════ */

  sendBtn.addEventListener("click", function() {
    if (isRunning) return;
    var text = goalInput.value.trim();
    if (text) routeMessage(text);
  });

  stopBtn.addEventListener("click", stopAgent);

  if (voiceBtn) voiceBtn.addEventListener("click", function() { VoiceController.toggle(); });
  if (voiceCloseBtn) voiceCloseBtn.addEventListener("click", function() { VoiceController.disable(); });

  clearLogsBtn.addEventListener("click", function() {
    clearStream();
    sendMsg({ type: "CHAT_END" });
  });

  settingsBtn.addEventListener("click", toggleSettings);
  saveBtn.addEventListener("click", saveSettings);
  closeCfgBtn.addEventListener("click", toggleSettings);
  if (noApiSettingsBtn) noApiSettingsBtn.addEventListener("click", toggleSettings);
  if (testBtn) testBtn.addEventListener("click", testConnection);

  if (advToggle && advBody) {
    advToggle.addEventListener("click", function() {
      var open = advBody.classList.toggle("open");
      advToggle.classList.toggle("open", open);
      advToggle.setAttribute("aria-expanded", open ? "true" : "false");
    });
  }

  initKeyEyes();

  // Keyboard access for the provider tab grid (divs, not native buttons)
  providerTabs.querySelectorAll(".provider-tab").forEach(function(tab) {
    tab.setAttribute("tabindex", "0");
    tab.setAttribute("role", "button");
    tab.addEventListener("keydown", function(e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectProviderTab(tab.getAttribute("data-provider"));
      }
    });
  });

  // Ollama Cloud model dropdowns — show/hide custom input
  function setupModelDropdown(selectId, customId) {
    var sel = document.getElementById(selectId);
    var cust = document.getElementById(customId);
    if (!sel || !cust) return;
    sel.addEventListener("change", function() {
      if (sel.value === "__custom__") { cust.classList.remove("hidden"); cust.focus(); }
      else { cust.classList.add("hidden"); cust.value = ""; }
    });
  }
  setupModelDropdown("ollamaCloudModel", "ollamaCloudModelCustom");
  setupModelDropdown("ollamaCloudVisionModel", "ollamaCloudVisionModelCustom");


  // Keyboard: Enter = smart auto-route (chat vs agent); Ctrl+Enter = force Agent
  goalInput.addEventListener("keydown", function(e) {
    if (isRunning) return;
    var text = goalInput.value.trim();
    if (!text) return;

    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey) {
      e.preventDefault();
      routeMessage(text);
    } else if (e.key === "Enter" && e.ctrlKey) {
      e.preventDefault();
      routeMessage(text, { forceAgent: true });
    }
  });

  goalInput.addEventListener("input", function() {
    goalInput.style.height = "auto";
    goalInput.style.height = Math.min(goalInput.scrollHeight, 200) + "px";
  });

  goalInput.addEventListener("focus", stopPlaceholderRotation);
  goalInput.addEventListener("blur", function() {
    if (!isRunning) startPlaceholderRotation();
  });

  /* ── Chat mode pill (Quick / Pro) ── */
  function renderChatMode() {
    if (!chatModePill) return;
    chatModePill.setAttribute("data-mode", chatMode);
    if (chatModePillLabel) chatModePillLabel.textContent = chatMode === "pro" ? "Pro" : "Quick";
    if (chatModePopover) {
      var opts = chatModePopover.querySelectorAll(".chat-mode-option");
      for (var i = 0; i < opts.length; i++) {
        opts[i].classList.toggle("active", opts[i].getAttribute("data-value") === chatMode);
      }
    }
  }

  function openChatModePopover() {
    if (!chatModePopover || !chatModePill) return;
    chatModePopover.classList.remove("hidden");
    chatModePill.classList.add("open");
    chatModePill.setAttribute("aria-expanded", "true");
  }

  function closeChatModePopover() {
    if (!chatModePopover || !chatModePill) return;
    chatModePopover.classList.add("hidden");
    chatModePill.classList.remove("open");
    chatModePill.setAttribute("aria-expanded", "false");
  }

  function setChatMode(mode) {
    chatMode = mode === "pro" ? "pro" : "quick";
    try { localStorage.setItem("webwright.chatMode", chatMode); } catch (e) {}
    renderChatMode();
  }

  renderChatMode();

  if (chatModePill) {
    chatModePill.addEventListener("click", function(e) {
      e.stopPropagation();
      if (chatModePopover && chatModePopover.classList.contains("hidden")) {
        openChatModePopover();
      } else {
        closeChatModePopover();
      }
    });
  }

  if (chatModePopover) {
    chatModePopover.addEventListener("click", function(e) {
      var opt = e.target.closest(".chat-mode-option");
      if (!opt) return;
      setChatMode(opt.getAttribute("data-value"));
      closeChatModePopover();
    });

    // Keyboard: arrows move between options, Enter/Space selects
    chatModePopover.querySelectorAll(".chat-mode-option").forEach(function(opt) {
      opt.setAttribute("tabindex", "0");
    });
    chatModePopover.addEventListener("keydown", function(e) {
      var opts = Array.prototype.slice.call(chatModePopover.querySelectorAll(".chat-mode-option"));
      var idx = opts.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        var next = e.key === "ArrowDown" ? Math.min(idx + 1, opts.length - 1) : Math.max(idx - 1, 0);
        if (opts[next]) opts[next].focus();
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        var opt = document.activeElement && document.activeElement.closest(".chat-mode-option");
        if (opt) {
          setChatMode(opt.getAttribute("data-value"));
          closeChatModePopover();
          if (chatModePill) chatModePill.focus();
        }
      }
    });
  }

  if (chatModePill) {
    chatModePill.addEventListener("keydown", function(e) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        openChatModePopover();
        var first = chatModePopover && chatModePopover.querySelector(".chat-mode-option");
        if (first) first.focus();
      }
    });
  }

  document.addEventListener("click", function(e) {
    if (!chatModePopover || chatModePopover.classList.contains("hidden")) return;
    if (chatModePill && chatModePill.contains(e.target)) return;
    if (chatModePopover.contains(e.target)) return;
    closeChatModePopover();
  });

  document.addEventListener("keydown", function(e) {
    if (e.key === "Escape" && chatModePopover && !chatModePopover.classList.contains("hidden")) {
      closeChatModePopover();
    }
  });

  /* ── Boot ── */
  init();
})();
