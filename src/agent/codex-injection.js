/**
 * Builds the JavaScript source injected into the Codex webview.
 *
 * The injected code:
 *   - Discovers the Codex Manager API via React fiber walking (+ fallbacks).
 *   - Talks to Codex over MCP through electronBridge.sendMessageFromView
 *     ("mcp-request" / "mcp-response"), which is subscription-style and does
 *     NOT touch the Feishu quota.
 *   - Monitors threads and emits normalized agent events via console-message
 *     RPC back to the Electron main process.
 *   - Exposes a command function so main can send messages / start tasks /
 *     enumerate workspaces / run a diagnostic probe.
 *
 * RPC protocol (kept intentionally FLAT to avoid the id-nesting bugs the
 * previous implementation hit):
 *   injected -> main (console.info):
 *     LOG_PREFIX  + JSON({ level, args })
 *     RPC_PREFIX  + JSON({ kind: "event",  event })          // agent event
 *     RPC_PREFIX  + JSON({ kind: "result", cmdId, ok, result, error })
 *   main -> injected (executeJavaScript):
 *     window[COMMAND_FN]({ cmdId, type, payload })
 *
 * IMPORTANT: this string is evaluated inside a template literal, so any
 * literal newline/tab we want in the *emitted strings* must be produced with
 * String.fromCharCode(...) — never a raw "\n" (which the template literal
 * would turn into a real newline and break the injected source).
 */

const RPC_PREFIX = "__FEISHU_NOTIFY_RPC__";
const LOG_PREFIX = "__FEISHU_NOTIFY_LOG__";
const COMMAND_FN = "__feishuNotifyCommand";
const STOP_FN = "__feishuNotifyStop";
const STATE_KEY = "__feishuNotifyInject";
const BRIDGE_VERSION = 10;

function buildInjectionScript() {
  const NL = "String.fromCharCode(10)";
  return `
(() => {
  const RPC_PREFIX = ${JSON.stringify(RPC_PREFIX)};
  const LOG_PREFIX = ${JSON.stringify(LOG_PREFIX)};
  const COMMAND_FN = ${JSON.stringify(COMMAND_FN)};
  const STOP_FN = ${JSON.stringify(STOP_FN)};
  const STATE_KEY = ${JSON.stringify(STATE_KEY)};
  const BRIDGE_VERSION = ${BRIDGE_VERSION};

  function emitLog(level, ...args) {
    try {
      console.info(LOG_PREFIX + JSON.stringify({ level, args: args.map(a => {
        if (a instanceof Error) return a.message;
        if (typeof a === "object") { try { return JSON.stringify(a).slice(0, 600); } catch { return String(a); } }
        return String(a);
      }) }));
    } catch {}
  }

  function emitEvent(event) {
    try { console.info(RPC_PREFIX + JSON.stringify({ kind: "event", event })); } catch {}
  }

  function emitResult(cmdId, ok, result, error) {
    try { console.info(RPC_PREFIX + JSON.stringify({ kind: "result", cmdId, ok, result: result === undefined ? null : result, error: error || null })); } catch {}
  }

  // Tear down any previous injection (hot-restart of the webview page).
  try { window[STATE_KEY]?.dispose?.(); } catch {}
  emitLog("info", "=== FEISHU NOTIFY INJECT START v" + BRIDGE_VERSION + " ===");

  // ---- React fiber helpers ----
  function getReactFiber(node) {
    if (!node || typeof node !== "object") return null;
    for (const key of Object.keys(node)) {
      if (key.startsWith("__reactFiber$") || key.startsWith("__reactContainer$")) return node[key] || null;
    }
    return null;
  }

  // ---- Manager discovery ----
  let _manager = null;
  let _discoveryAttempts = 0;

  function looksLikeCodexManager(v) {
    return Boolean(
      v && typeof v === "object" && typeof v.sendRequest === "function" && (
        typeof v.getHostId === "function" ||
        typeof v.getConversation === "function" ||
        typeof v.getLastAgentMessageForTurn === "function" ||
        typeof v.addTurnCompletedListener === "function" ||
        typeof v.addAnyConversationCallback === "function" ||
        typeof v.startConversation === "function"
      )
    );
  }

  function collectManagers(value, visited, out) {
    if (!value || typeof value !== "object" || visited.has(value)) return;
    visited.add(value);
    if (looksLikeCodexManager(value)) out.add(value);
    try {
      for (const key of Object.keys(value)) {
        const v = value[key];
        if (v && typeof v === "object" && !visited.has(v)) collectManagers(v, visited, out);
      }
    } catch {}
  }

  function walkFiber(fiber, depth, maxDepth, out) {
    if (!fiber || depth > maxDepth) return;
    const visited = new WeakSet();
    collectManagers(fiber.memoizedProps, visited, out);
    let state = fiber.memoizedState;
    let n = 0;
    while (state && n < 20) {
      const q = state.queue;
      if (q && q.lastRenderedState && typeof q.lastRenderedState === "object") {
        collectManagers(q.lastRenderedState, visited, out);
      }
      state = state.next; n++;
    }
    if (fiber.stateNode && typeof fiber.stateNode === "object" && fiber.stateNode !== fiber) {
      collectManagers(fiber.stateNode, visited, out);
    }
    walkFiber(fiber.child, depth + 1, maxDepth, out);
    walkFiber(fiber.sibling, depth + 1, maxDepth, out);
  }

  function discoverManager() {
    _discoveryAttempts++;
    try {
      const roots = [];
      const rootById = document.getElementById("root");
      if (rootById) roots.push(rootById);
      for (const node of [document.body, document.documentElement]) {
        if (node && Object.keys(node).some(k => k.startsWith("__reactContainer$") || k.startsWith("__reactFiber$"))) roots.push(node);
      }
      if (roots.length === 0 && document.body && document.body.firstElementChild) roots.push(document.body.firstElementChild);
      const out = new Set();
      for (const el of roots) {
        const fiber = getReactFiber(el);
        if (fiber) walkFiber(fiber, 0, 50, out);
      }
      if (out.size > 0) {
        _manager = [...out][0];
        if (_discoveryAttempts <= 3) emitLog("info", "Manager discovered", { count: out.size });
      }
    } catch (e) {
      emitLog("warn", "discoverManager failed", e && e.message);
    }
    // Global object fallback.
    if (!_manager) {
      try {
        for (const key of Object.keys(window)) {
          const v = window[key];
          if (looksLikeCodexManager(v)) { _manager = v; break; }
        }
      } catch {}
    }
    return _manager !== null;
  }

  // ---- MCP over electronBridge ----
  function sendMcp(method, params, hostId = "local", timeoutMs = 10000) {
    const bridge = window.electronBridge;
    if (!bridge || typeof bridge.sendMessageFromView !== "function") {
      return Promise.reject(new Error("electronBridge.sendMessageFromView unavailable"));
    }
    const request = {
      id: "feishu-notify-" + method + "-" + Date.now() + "-" + Math.random().toString(16).slice(2),
      method, params,
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { window.removeEventListener("message", onMsg); reject(new Error("MCP timeout: " + method)); }, timeoutMs);
      const onMsg = (event) => {
        const data = event && event.data;
        if (!data || data.type !== "mcp-response" || !data.message || data.message.id !== request.id) return;
        clearTimeout(timer);
        window.removeEventListener("message", onMsg);
        if (data.message.error) reject(new Error(typeof data.message.error === "string" ? data.message.error : (data.message.error.message || "MCP error")));
        else resolve(data.message.result != null ? data.message.result : null);
      };
      window.addEventListener("message", onMsg);
      bridge.sendMessageFromView({ type: "mcp-request", hostId, request });
    });
  }

  function extractProjectName(cwd) {
    if (!cwd) return "";
    const parts = String(cwd).replace(/\\\\/g, "/").split("/");
    return parts[parts.length - 1] || "";
  }

  function pushText(parts, v) { if (typeof v === "string" && v.trim()) parts.push(v.trim()); }
  function collectText(v, parts, depth) {
    if (!v || depth > 4) return;
    if (typeof v === "string") { pushText(parts, v); return; }
    if (Array.isArray(v)) { for (const it of v) collectText(it, parts, depth + 1); return; }
    if (typeof v !== "object") return;
    pushText(parts, v.text); pushText(parts, v.markdown); pushText(parts, v.delta); pushText(parts, v.value);
    if (Array.isArray(v.content)) collectText(v.content, parts, depth + 1);
    if (Array.isArray(v.parts)) collectText(v.parts, parts, depth + 1);
    if (Array.isArray(v.summary)) collectText(v.summary, parts, depth + 1);
  }

  function extractStreamingText(turn) {
    if (!turn || !Array.isArray(turn.items)) return "";
    const parts = [];
    for (const item of turn.items) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "commandExecution" || item.type === "userMessage") continue;
      if (item.type === "reasoning") { collectText(item.summary, parts, 0); collectText(item.content, parts, 0); continue; }
      if (item.type === "agentMessage" || item.type === "assistantMessage" || item.type === "message") {
        collectText(item.text, parts, 0); collectText(item.content, parts, 0); collectText(item.parts, parts, 0); continue;
      }
    }
    return parts.join(${NL} + ${NL}).trim();
  }

  function extractQuestion(turn) {
    if (!turn || typeof turn !== "object") return "";

    // Manager path: the user's prompt lives in turn.params.input[] (this is
    // what Codex desktop actually sends). MCP path: it lives in
    // turn.items[].userMessage. Check both so the question mirrors correctly
    // regardless of which monitoring path produced the turn.
    const inputItems = Array.isArray(turn.params && turn.params.input) ? turn.params.input : [];
    const inputParts = [];
    for (const item of inputItems) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "text") {
        const t = (item.text || item.content || "");
        if (typeof t === "string" && t.trim()) inputParts.push(t.trim());
      }
    }
    if (inputParts.length) return inputParts.join(${NL} + ${NL}).trim();

    if (Array.isArray(turn.items)) {
      for (const item of turn.items) {
        if (item && item.type === "userMessage") {
          if (Array.isArray(item.content)) {
            for (const p of item.content) if (p && p.type === "text" && p.text) return p.text;
          }
          if (item.text) return item.text;
          if (Array.isArray(item.parts)) {
            for (const p of item.parts) if (p && p.type === "text" && p.text) return p.text;
          }
        }
      }
    }
    return "";
  }

  function extractResult(turn) {
    if (!turn || !Array.isArray(turn.items)) return "";
    for (let i = turn.items.length - 1; i >= 0; i--) {
      const it = turn.items[i];
      if (it && it.type === "agentMessage" && it.text) return it.text;
    }
    return turn.preview || "";
  }

  function phaseOf(turn) {
    if (!turn || !turn.items) return "running";
    for (let i = turn.items.length - 1; i >= 0; i--) {
      const it = turn.items[i];
      if (it.type === "commandExecution" && it.status === "inProgress") return "executing";
      if (it.type === "reasoning") return "thinking";
    }
    return "running";
  }

  // ---- Thread monitoring ----
  //
  // Two data paths (mirrors consolexp/codex-plusplus-feishu-notifications):
  //   A) MANAGER path (preferred): manager.getConversation(id) returns the same
  //      live, fully-accumulated turn the Codex UI renders, and
  //      manager.addAnyConversationCallback(fn) fires on every delta. This gives
  //      timely, continuously-growing streaming text — not just the current line.
  //   B) MCP path (fallback): thread/list + thread/read polling. Used only when
  //      the manager isn't available. thread/read during streaming often returns
  //      just the active reasoning block, which is why polling alone looked like
  //      "only the current sentence".
  //
  // Regardless of path, we always run a low-frequency MCP thread/list to refresh
  // the workspace list + active-session ids (cheap, subscription-friendly).
  const _pluginStart = Date.now();
  const _tracked = new Map(); // id -> { turnId, status, title }
  let _running = false;
  let _hasActive = false;
  let _lastWsKey = "";
  let _managerCallbackUnsub = null;
  let _managerMode = false;
  let _activeTimer = null;   // fast timer while a turn is in progress (manager mode)
  let _discoveryTimer = null; // low-freq MCP list + manager rediscovery
  let _syncThrottle = 0;      // debounce manager syncs
  let _lastManagerCallbackAt = 0;
  let _lastManagerSummaryAt = 0;
  const _callbackConversationIds = new Set();
  const DISCOVERY_MS = 10000;      // MCP thread/list cadence (workspaces + ids)
  const ACTIVE_TICK_MS = 700;      // manager-mode active refresh (duration + safety)
  const MCP_IDLE_MS = 10000;       // MCP fallback idle poll
  const MCP_ACTIVE_MS = 3000;      // MCP fallback active poll

  function normalizeTurnStatus(raw) {
    // Aligns with consolexp/codex-plusplus-feishu-notifications: only EXPLICIT
    // terminal statuses count. An empty/unknown status must NEVER be treated as
    // "completed" — during manager-mode transitions the status field can be
    // momentarily blank, and defaulting it to completed would fire a bogus
    // "task done" while the turn is still running.
    let status = raw;
    if (status && typeof status === "object") status = status.type || status.status || "";
    status = typeof status === "string" ? status.trim() : "";
    if (status === "in_progress") status = "inProgress";
    if (status === "done" || status === "finished") status = "completed";
    return status; // "" when unknown — callers treat this as "no change"
  }

  // Emit the correct sequence of normalized events for one conversation's latest
  // turn. Shared by both the manager and MCP paths.
  function processTurn(id, title, cwd, turn) {
    const projectName = extractProjectName(cwd);
    if (!turn) {
      return;
    }
    const turnId = turn.turnId || turn.id || "";
    const status = normalizeTurnStatus(turn.status);

    // Unknown/blank status carries no signal — never let it clobber tracked
    // state or fire terminal events. This is the guard that prevents a bogus
    // "task completed" from a transient empty status while the turn is running.
    if (!status) return;

    const tracked = _tracked.get(id);
    const unchanged = tracked && tracked.turnId === turnId && tracked.status === status;

    // In-progress turns always re-emit streaming (content grows even if
    // turnId/status don't change).
    if (unchanged && status !== "inProgress") return;

    const question = extractQuestion(turn);

    if (!unchanged) {
      const titleChanged = !tracked || tracked.title !== title;
      const isNewTurn = !tracked || tracked.turnId !== turnId;
      _tracked.set(id, { turnId, status, title });

      emitLog("info", "processTurn change", { id: id.slice(0, 12), status, isNewTurn, hasTracked: !!tracked, questionLen: question ? question.length : 0 });

      if (!tracked) {
        // First time we see this conversation. Manager/MCP timestamps are
        // unreliable for deciding "did this just finish", so we only drive the
        // card if the turn is CURRENTLY in progress. Any already-finished turn
        // is seeded silently; only turns that start AFTER we begin watching
        // fire task_started. This prevents a burst of group creation for
        // historical conversations on startup/hot-reload.
        if (status !== "inProgress") {
          return;
        }
        emitEvent({ type: "task_started", sessionId: id, title, projectName, cwd, question });
      } else if (titleChanged) {
        emitEvent({ type: "title_changed", sessionId: id, title, projectName, cwd });
      }

      // A brand-new turn on an already-tracked conversation IS a new task.
      if (tracked && isNewTurn && status === "inProgress" && tracked.turnId !== turnId) {
        emitEvent({ type: "task_started", sessionId: id, title, projectName, cwd, question });
      }
      if (isNewTurn && question) emitEvent({ type: "question_sent", sessionId: id, question, cwd });
      if (status === "inProgress" && (!tracked || tracked.status !== "inProgress")) {
        emitEvent({ type: "status_update", sessionId: id, status: "running", title, cwd });
      }
    }

    if (status === "inProgress") {
      _hasActive = true;
      emitEvent({ type: "streaming_content", sessionId: id, content: extractStreamingText(turn).slice(0, 4000), phase: phaseOf(turn) });
    } else if (status === "completed") {
      emitEvent({ type: "task_completed", sessionId: id, result: extractResult(turn), duration: "", images: [], title, projectName, cwd });
    } else if (status === "interrupted" && tracked && tracked.status === "inProgress") {
      emitEvent({ type: "task_failed", sessionId: id, error: "Task interrupted", title, cwd });
    }
  }

  // ---- Manager path ----
  function managerRecentIds() {
    const ids = [];
    const seen = new Set();
    const addId = (value) => {
      const id = typeof value === "string" ? value.trim() : "";
      if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
    };
    const sources = [];
    if (_manager && typeof _manager.getRecentConversations === "function") {
      try { sources.push(_manager.getRecentConversations()); } catch {}
    }
    if (_manager && typeof _manager.getCachedConversations === "function") {
      try { sources.push(_manager.getCachedConversations()); } catch {}
    }
    for (const list of sources) {
      if (!Array.isArray(list)) continue;
      for (const c of list) {
        addId((c && (c.id || c.conversationId)) || "");
      }
    }
    for (const id of _callbackConversationIds) addId(id);
    for (const id of _tracked.keys()) addId(id);
    return ids;
  }

  function rememberManagerCallbackIds(args) {
    for (const value of args) {
      const candidates = typeof value === "string"
        ? [value]
        : value && typeof value === "object"
          ? [value.conversationId, value.threadId, value.thread_id, value.id]
          : [];
      for (const candidate of candidates) {
        const id = typeof candidate === "string" ? candidate.trim() : "";
        if (id && managerConversation(id)) _callbackConversationIds.add(id);
      }
    }
  }

  function managerConversation(id) {
    if (!_manager || typeof _manager.getConversation !== "function") return null;
    try { return _manager.getConversation(id); } catch { return null; }
  }

  function syncViaManager() {
    if (!_manager || typeof _manager.getConversation !== "function") return;
    _hasActive = false;
    const ids = managerRecentIds();
    for (const id of ids) {
      const conv = managerConversation(id);
      if (!conv) continue;
      const turns = Array.isArray(conv.turns) ? conv.turns : [];
      if (turns.length === 0) continue;
      const turn = turns[turns.length - 1];
      const title = conv.title || conv.name || "";
      const cwd = conv.cwd || "";
      processTurn(id, title, cwd, turn);
    }
    const now = Date.now();
    if (now - _lastManagerSummaryAt > 30000) {
      _lastManagerSummaryAt = now;
      emitLog("info", "Manager sync summary", { conversationCount: ids.length, hasActive: _hasActive });
    }
    _updateActiveTimer();
  }

  function scheduleManagerSync(immediate) {
    if (!_managerMode) return;
    const now = Date.now();
    if (!immediate && now - _syncThrottle < 200) return; // debounce delta storms
    _syncThrottle = now;
    try { syncViaManager(); } catch (e) { emitLog("warn", "syncViaManager error", e && e.message); }
  }

  function _updateActiveTimer() {
    if (!_managerMode) return;
    if (_hasActive && !_activeTimer) {
      // While a turn is running, refresh on a fast cadence so the duration and
      // any missed deltas are picked up even if the callback goes quiet.
      _activeTimer = setInterval(() => scheduleManagerSync(true), ACTIVE_TICK_MS);
    } else if (!_hasActive && _activeTimer) {
      clearInterval(_activeTimer);
      _activeTimer = null;
    }
  }

  function enterManagerMode() {
    if (_managerMode) return true;
    if (!_manager || typeof _manager.getConversation !== "function" || typeof _manager.addAnyConversationCallback !== "function") {
      return false;
    }
    try {
      _managerCallbackUnsub = _manager.addAnyConversationCallback((...args) => {
        _lastManagerCallbackAt = Date.now();
        rememberManagerCallbackIds(args);
        scheduleManagerSync(false);
      });
    } catch (e) {
      emitLog("warn", "addAnyConversationCallback failed", e && e.message);
      return false;
    }
    _managerMode = true;
    _lastManagerCallbackAt = Date.now();
    emitLog("info", "Manager streaming mode enabled (event-driven getConversation)");
    scheduleManagerSync(true);
    return true;
  }

  // ---- MCP path (fallback + always-on workspace/id discovery) ----
  async function discoverThreads(processTurns) {
    const list = await sendMcp("thread/list", { limit: 50, cursor: null, sortKey: "updated_at", modelProviders: [], sourceKinds: [], archived: false }, "local", 8000);
    const threads = Array.isArray(list && list.data) ? list.data : (Array.isArray(list) ? list : []);

    emitEvent({ type: "active_sessions_update", sessionIds: threads.map(t => t.id || t.thread_id).filter(Boolean) });

    const wsMap = new Map();
    for (const t of threads) {
      const cwd = t.cwd || "";
      if (cwd && !wsMap.has(cwd)) wsMap.set(cwd, { id: "ws-" + cwd.replace(/[\\/]/g, "-").slice(-40), name: extractProjectName(cwd), path: cwd });
    }
    const wsList = [...wsMap.values()];
    const wsKey = wsList.map(w => w.path).sort().join(",");
    if (wsKey !== _lastWsKey) { _lastWsKey = wsKey; if (wsList.length) emitEvent({ type: "workspace_update", workspaces: wsList }); }

    if (!processTurns) return;

    const nowSec = Math.floor(Date.now() / 1000);
    const recent = threads
      .filter(t => t.id || t.thread_id)
      .sort((a, b) => (b.updatedAt || b.updated_at || 0) - (a.updatedAt || a.updated_at || 0))
      .slice(0, 10);

    _hasActive = false;
    for (const thread of recent) {
      const id = thread.id || thread.thread_id;
      const updatedAt = thread.updatedAt || thread.updated_at || 0;
      const tracked = _tracked.get(id);
      if (updatedAt > 0 && (nowSec - updatedAt) > 600 && (!tracked || tracked.status !== "inProgress")) continue;

      let full = thread;
      try { const rd = await sendMcp("thread/read", { threadId: id }, "local", 5000); full = (rd && rd.data) || rd || thread; } catch {}
      let turns = full.turns || [];
      if (turns.length === 0) {
        try { const tr = await sendMcp("thread/turns/list", { threadId: id, limit: 5 }, "local", 5000); turns = (tr && (tr.turns || tr.data)) || tr || []; if (!Array.isArray(turns)) turns = []; } catch {}
      }
      const title = full.name || full.title || thread.name || thread.preview || "";
      const cwd = full.cwd || thread.cwd || "";
      if (turns.length === 0) {
        const st = normalizeTurnStatus(full.status && (full.status.type || full.status));
        // Only act on an explicit inProgress thread-level status. Blank/other
        // statuses carry no signal and must not overwrite tracked state.
        if (st === "inProgress") {
          const trackedNow = _tracked.get(id);
          if (!trackedNow || trackedNow.status !== "inProgress") {
            _tracked.set(id, { turnId: null, status: "inProgress", title });
            emitEvent({ type: "status_update", sessionId: id, status: "running", title, cwd });
          }
        }
        continue;
      }
      turns.sort((a, b) => (b.startedAt || b.completedAt || 0) - (a.startedAt || a.completedAt || 0));
      processTurn(id, title, cwd, turns[0]);
    }
  }

  function startMcpFallbackLoop() {
    let timer = null;
    const tick = async () => {
      if (!_running || _managerMode) { timer = null; return; }
      try { await discoverThreads(true); } catch (e) { emitLog("warn", "MCP fallback error", e && e.message); }
      if (_running && !_managerMode) timer = setTimeout(tick, _hasActive ? MCP_ACTIVE_MS : MCP_IDLE_MS);
    };
    tick();
  }

  function startMonitor() {
    if (_running) return;
    _running = true;

    // Try manager mode first; if unavailable, retry a few times as the app
    // finishes loading, then fall back to MCP polling.
    let attempts = 0;
    const tryManager = () => {
      if (!_running) return;
      if (!_manager) discoverManager();
      if (enterManagerMode()) return;
      attempts += 1;
      if (attempts < 12) {
        setTimeout(tryManager, 2500);
      } else {
        emitLog("info", "Manager streaming unavailable, using MCP fallback");
        startMcpFallbackLoop();
      }
    };
    tryManager();

    // Always-on watchdog. Manager callbacks can silently stop after a long-lived
    // Codex renderer changes its internal conversation manager. Proactively sync
    // the manager, and if its callback has been quiet for a while, let MCP read
    // recent turns as a low-frequency recovery path. MCP is local and does not
    // consume Feishu API quota.
    const discover = async () => {
      if (!_running) return;
      if (_managerMode) scheduleManagerSync(true);
      const managerCallbackStale = _managerMode && Date.now() - _lastManagerCallbackAt > 15000;
      try { await discoverThreads(!_managerMode || managerCallbackStale); } catch {}
      if (_running) _discoveryTimer = setTimeout(discover, DISCOVERY_MS);
    };
    discover();
  }

  function stopMonitor() {
    _running = false;
    _managerMode = false;
    if (_activeTimer) { clearInterval(_activeTimer); _activeTimer = null; }
    if (_discoveryTimer) { clearTimeout(_discoveryTimer); _discoveryTimer = null; }
    try { _managerCallbackUnsub?.(); } catch {}
    _managerCallbackUnsub = null;
    _callbackConversationIds.clear();
  }

  // ---- Command handlers ----
  function toInput(text, attachments) {
    const input = [{ type: "text", text, text_elements: [] }];
    if (Array.isArray(attachments)) {
      for (const att of attachments) if (att && att.type === "image" && att.dataUrl) input.push({ type: "image", url: att.dataUrl });
    }
    return input;
  }

  function isUuid(v) {
    return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(v || ""));
  }

  async function handleSendMessage(payload) {
    const { conversationId, text, attachments } = payload || {};
    if (!conversationId || !text) throw new Error("Missing conversationId or text");
    const input = toInput(text, attachments);

    // Path 1: Manager.sendRequest(turn/start) — works for any thread.
    if (_manager && typeof _manager.sendRequest === "function") {
      try {
        const r = await _manager.sendRequest("turn/start", { threadId: conversationId, input }, { timeoutMs: 120000 });
        if (r) return { ok: true, via: "manager.turn/start" };
      } catch (e) { emitLog("warn", "manager turn/start failed", e && e.message); }
    }
    // Path 2: MCP turn/start.
    try {
      const r = await sendMcp("turn/start", { threadId: conversationId, input }, "local", 15000);
      if (r) return { ok: true, via: "mcp.turn/start" };
    } catch (e) { emitLog("warn", "mcp turn/start failed", e && e.message); }
    // Path 3: resume then turn/start (loads thread into MCP cache).
    try {
      await sendMcp("thread/resume", { threadId: conversationId }, "local", 10000);
      const r = await sendMcp("turn/start", { threadId: conversationId, input }, "local", 15000);
      if (r) return { ok: true, via: "mcp.resume+turn/start" };
    } catch (e) { emitLog("warn", "mcp resume+turn/start failed", e && e.message); }
    throw new Error("No path available to send message to Codex");
  }

  async function handleStartConversation(payload) {
    const { text, cwd, attachments } = payload || {};
    if (!text) throw new Error("Missing text");
    const input = toInput(text, attachments);
    const convPayload = { input, cwd: cwd || "", workspaceRoots: cwd ? [cwd] : [], workspaceKind: "project", collaborationMode: null, attachments: [], commentAttachments: [] };

    if (!_manager) discoverManager();

    // Path 1: Manager.startConversation.
    if (_manager && typeof _manager.startConversation === "function") {
      try {
        const r = await _manager.startConversation(convPayload);
        const id = typeof r === "string" ? r : (r && (r.conversationId || r.id || r.threadId || (r.thread && r.thread.id)));
        if (id) return { conversationId: id };
      } catch (e) { emitLog("warn", "manager.startConversation failed", e && e.message); }
    }
    // Path 2: MCP two-step thread/start + turn/start.
    if (_manager && typeof _manager.sendRequest === "function") {
      try {
        const tr = await _manager.sendRequest("thread/start", { cwd: cwd || "", workspaceRoots: cwd ? [cwd] : [], workspaceKind: "project" }, { timeoutMs: 15000 });
        const threadId = (tr && tr.thread && tr.thread.id) || (tr && tr.id) || (tr && tr.threadId);
        if (threadId) {
          await _manager.sendRequest("turn/start", { threadId, input, cwd: cwd || "" }, { timeoutMs: 20000 });
          return { conversationId: threadId };
        }
      } catch (e) { emitLog("warn", "MCP two-step start failed", e && e.message); }
    }
    // Path 3: pure MCP two-step.
    try {
      const tr = await sendMcp("thread/start", { cwd: cwd || "", workspaceRoots: cwd ? [cwd] : [], workspaceKind: "project" }, "local", 15000);
      const threadId = (tr && tr.thread && tr.thread.id) || (tr && tr.id) || (tr && tr.threadId);
      if (threadId) {
        await sendMcp("turn/start", { threadId, input, cwd: cwd || "" }, "local", 20000);
        return { conversationId: threadId };
      }
    } catch (e) { emitLog("warn", "pure MCP two-step failed", e && e.message); }
    throw new Error("No path available to start conversation");
  }

  async function handleGetWorkspaces() {
    try {
      const bridge = window.electronBridge;
      if (bridge && typeof bridge.portableHostInvoke === "function") {
        const r = await bridge.portableHostInvoke({ action: "portable-native-request", path: "vscode://codex/workspace-root-options", hostId: (_manager && _manager.getHostId && _manager.getHostId()) || "local" });
        if (r && r.roots) return r.roots.map((p, i) => ({ id: "ws-" + String(p).replace(/[\\/]/g, "-").slice(-40), name: (r.labels && r.labels[p]) || extractProjectName(p), path: p }));
      }
    } catch {}
    // Fallback: from thread/list cwd.
    try {
      const list = await sendMcp("thread/list", { limit: 50, cursor: null, sortKey: "updated_at", archived: false }, "local", 8000);
      const threads = Array.isArray(list && list.data) ? list.data : [];
      const seen = new Set(); const out = [];
      for (const t of threads) {
        const cwd = t.cwd || "";
        if (cwd && !seen.has(cwd)) { seen.add(cwd); out.push({ id: "ws-" + cwd.replace(/[\\/]/g, "-").slice(-40), name: extractProjectName(cwd), path: cwd }); }
      }
      return out;
    } catch {}
    return [];
  }

  async function handleProbe() {
    const bridge = window.electronBridge;
    return {
      version: BRIDGE_VERSION,
      url: location.href,
      hasElectronBridge: !!bridge,
      electronBridgeMethods: bridge ? Object.keys(bridge).filter(k => typeof bridge[k] === "function") : [],
      hasManager: _manager !== null,
      managerMethods: _manager ? Object.keys(_manager).filter(k => typeof _manager[k] === "function") : [],
      discoveryAttempts: _discoveryAttempts,
      trackedThreads: _tracked.size,
    };
  }

  window[COMMAND_FN] = function(cmd) {
    const { cmdId, type, payload } = cmd || {};
    (async () => {
      try {
        let result;
        if (type === "send-message") result = await handleSendMessage(payload);
        else if (type === "start-conversation") result = await handleStartConversation(payload);
        else if (type === "get-workspaces") result = await handleGetWorkspaces();
        else if (type === "probe") result = await handleProbe();
        else throw new Error("Unknown command: " + type);
        emitResult(cmdId, true, result, null);
      } catch (e) {
        emitResult(cmdId, false, null, (e && e.message) || String(e));
      }
    })();
  };

  window[STOP_FN] = stopMonitor;
  window[STATE_KEY] = {
    version: BRIDGE_VERSION,
    started: true,
    dispose() { stopMonitor(); try { window[COMMAND_FN] = null; } catch {} this.started = false; },
  };

  discoverManager();
  startMonitor();
  emitLog("info", "Feishu Notify injected code initialized v" + BRIDGE_VERSION);
  return { ok: true, version: BRIDGE_VERSION };
})()
`;
}

module.exports = {
  buildInjectionScript,
  RPC_PREFIX,
  LOG_PREFIX,
  COMMAND_FN,
  STOP_FN,
  STATE_KEY,
  BRIDGE_VERSION,
};
