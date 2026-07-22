/**
 * CodexBridge: the concrete AgentBridge for Codex Desktop.
 *
 * Responsibilities:
 *   - Attach to Codex webContents and inject the monitoring/command script.
 *   - Receive normalized agent events via console-message RPC and forward
 *     them to a single onEvent() sink.
 *   - Send commands (send-message / start-conversation / get-workspaces /
 *     probe) into the webview and resolve their results.
 *
 * This is the ONLY file that knows Codex is an Electron app driven through a
 * webview. Swapping in a different agent (e.g. a DingTalk-side assistant)
 * means writing another bridge that emits the same agent events and accepts
 * the same commands — the core layer stays unchanged (technical req #4).
 */

const {
  buildInjectionScript,
  RPC_PREFIX,
  LOG_PREFIX,
  COMMAND_FN,
  STOP_FN,
  STATE_KEY,
  BRIDGE_VERSION,
} = require("./codex-injection");

class CodexBridge {
  constructor(logger) {
    this.logger = logger;
    this._attached = new Map(); // wc -> { dispose }
    this._listenerRegistered = false;
    this._webContentsHandler = null;
    this._onEvent = null;
    this._pending = new Map(); // cmdId -> { resolve, reject, timer }
    this._nextId = 1;
    this._running = false;
    this._injecting = new Set();
    this._monitorWebContents = null;
  }

  onEvent(cb) {
    this._onEvent = cb;
  }

  start() {
    try {
      this._running = true;
      const { app, webContents } = require("electron");
      for (const wc of webContents.getAllWebContents()) this._attach(wc);
      if (!this._listenerRegistered) {
        this._webContentsHandler = (_e, wc) => this._attach(wc);
        app.on("web-contents-created", this._webContentsHandler);
        this._listenerRegistered = true;
      }
      this.logger?.info("agent", "Codex bridge started");
    } catch (e) {
      this.logger?.warn("agent", "Codex bridge start failed", e?.message);
    }
  }

  async stop() {
    this._running = false;
    const injectedStops = [];
    try {
      const { app } = require("electron");
      if (this._listenerRegistered && this._webContentsHandler) {
        app.removeListener("web-contents-created", this._webContentsHandler);
      }
    } catch {
      /* ignore */
    }
    this._listenerRegistered = false;
    this._webContentsHandler = null;
    for (const [wc, attached] of this._attached.entries()) {
      if (!wc.isDestroyed?.()) {
        injectedStops.push(
          this._withTimeout(
            wc.executeJavaScript(`window.${STATE_KEY}?.dispose?.()`, true),
            2000
          ).catch(() => {})
        );
      }
      attached.dispose();
      this._attached.delete(wc);
    }
    await Promise.allSettled(injectedStops);
    this._monitorWebContents = null;
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Bridge stopped"));
    }
    this._pending.clear();
  }

  // --- Commands (AgentBridge contract) ---

  async sendMessage(sessionId, text, attachments = []) {
    return this._command("send-message", { conversationId: sessionId, text, attachments }, 30000);
  }

  async startConversation(text, cwd, attachments = []) {
    return this._command("start-conversation", { text, cwd, attachments }, 30000);
  }

  async getWorkspaces() {
    try {
      return await this._command("get-workspaces", {}, 10000);
    } catch {
      return [];
    }
  }

  async probe() {
    return this._command("probe", {}, 10000);
  }

  // --- Command transport ---

  async _command(type, payload, timeoutMs = 15000) {
    const wc = this._activeWebContents();
    if (!wc) throw new Error("No active Codex webContents");
    const cmdId = `cmd-${Date.now()}-${this._nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(cmdId);
        reject(new Error(`Command timed out: ${type}`));
      }, timeoutMs);
      this._pending.set(cmdId, { resolve, reject, timer });
      const json = JSON.stringify({ cmdId, type, payload });
      wc.executeJavaScript(
        `if (typeof window.${COMMAND_FN} === 'function') { window.${COMMAND_FN}(${json}); } else { console.info(${JSON.stringify(RPC_PREFIX)} + JSON.stringify({ kind: 'result', cmdId: ${JSON.stringify(cmdId)}, ok: false, error: 'command fn missing' })); }`,
        true
      ).catch((e) => {
        this._pending.delete(cmdId);
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  // --- Attachment / injection ---

  _isCandidate(wc) {
    if (!wc || wc.isDestroyed?.()) return false;
    const url = String(wc.getURL?.() || "");
    if (!url) return true;
    return url.startsWith("app://") || url.includes("codex") || url.includes("localhost");
  }

  _activeWebContents() {
    if (this._monitorWebContents && !this._monitorWebContents.isDestroyed?.()) return this._monitorWebContents;
    for (const [wc] of this._attached.entries()) {
      if (!wc.isDestroyed?.()) return wc;
    }
    return null;
  }

  _attach(wc) {
    if (!this._running || !this._isCandidate(wc) || this._attached.has(wc)) return;

    const onConsole = (...eventArgs) => {
      const message = this._extractConsoleMessage(eventArgs);
      this._handleConsole(wc, message);
    };
    const injectSoon = () => setTimeout(() => this._inject(wc).catch(() => {}), 500);

    wc.on("console-message", onConsole);
    wc.on("dom-ready", injectSoon);
    wc.on("did-finish-load", injectSoon);

    this._attached.set(wc, {
      dispose() {
        try {
          wc.off("console-message", onConsole);
          wc.off("dom-ready", injectSoon);
          wc.off("did-finish-load", injectSoon);
        } catch {
          /* ignore */
        }
      },
    });
    this.logger?.info("agent", "Attached to Codex webContents", { id: wc.id });
    injectSoon();
  }

  _extractConsoleMessage(eventArgs) {
    // Electron may deliver (event, level, message, line, sourceId) OR an
    // event object with a .message property. Find the first string that
    // carries one of our prefixes.
    for (let i = eventArgs.length - 1; i >= 0; i--) {
      const v = eventArgs[i];
      if (typeof v === "string" && (v.startsWith(RPC_PREFIX) || v.startsWith(LOG_PREFIX))) return v;
    }
    const maybe = eventArgs.find((v) => typeof v === "string");
    if (maybe) return maybe;
    const evt = eventArgs.find((v) => v && typeof v === "object" && typeof v.message === "string");
    return evt ? evt.message : "";
  }

  _handleConsole(wc, raw) {
    const message = String(raw || "");
    if (message.startsWith(LOG_PREFIX)) {
      try {
        const entry = JSON.parse(message.slice(LOG_PREFIX.length));
        const level = entry.level === "warn" ? "warn" : entry.level === "error" ? "error" : "debug";
        this.logger?.[level]?.("agent:inject", (entry.args || []).join(" "));
      } catch {
        this.logger?.debug("agent:inject", message.slice(0, 300));
      }
      return;
    }
    if (!message.startsWith(RPC_PREFIX)) return;

    let msg;
    try {
      msg = JSON.parse(message.slice(RPC_PREFIX.length));
    } catch {
      return;
    }

    if (msg.kind === "event" && msg.event && this._onEvent) {
      this.logger?.info("agent", "Agent event received", {
        type: msg.event.type,
        sessionId: String(msg.event.sessionId || "").slice(0, 12),
      });
      this._onEvent(msg.event);
      return;
    }
    if (msg.kind === "result") {
      const entry = this._pending.get(msg.cmdId);
      if (!entry) return;
      this._pending.delete(msg.cmdId);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || "command failed"));
    }
  }

  async _inject(wc) {
    if (!this._running || !this._attached.has(wc) || !this._isCandidate(wc) || this._injecting.has(wc)) return;
    this._injecting.add(wc);
    try {
      const capable = await this._withTimeout(
        wc.executeJavaScript(
          `Boolean(window.electronBridge && typeof window.electronBridge.sendMessageFromView === 'function')`,
          true
        ),
        5000
      );
      if (!capable || !this._running || !this._attached.has(wc)) return;
      if (this._monitorWebContents?.isDestroyed?.()) this._monitorWebContents = null;
      if (this._monitorWebContents && this._monitorWebContents !== wc) {
        await wc.executeJavaScript(`window.${STATE_KEY}?.dispose?.()`, true).catch(() => {});
        return;
      }
      this._monitorWebContents = wc;
      const check = await this._withTimeout(
        wc.executeJavaScript(
          `(() => window.${STATE_KEY} ? { version: window.${STATE_KEY}.version, started: window.${STATE_KEY}.started } : null)()`,
          true
        ),
        8000
      );
      if (check?.started && check?.version === BRIDGE_VERSION) {
        // Same version already running — leave it.
        return;
      }
      if (check?.started) {
        try {
          await this._withTimeout(
            wc.executeJavaScript(
              `if (typeof window.${STOP_FN} === 'function') { window.${STOP_FN}(); }`,
              true
            ),
            5000
          );
        } catch {
          /* ignore */
        }
      }
      if (!this._running || !this._attached.has(wc)) return;
      this.logger?.info("agent", "Injecting Codex monitor script");
      await this._withTimeout(wc.executeJavaScript(buildInjectionScript(), true), 30000);
      this.logger?.info("agent", "Injection complete");
    } catch (e) {
      this.logger?.warn("agent", "Injection failed, will retry", e?.message);
      if (this._running) setTimeout(() => this._inject(wc).catch(() => {}), 5000);
    } finally {
      this._injecting.delete(wc);
    }
  }

  _withTimeout(promise, timeoutMs, message = "Timed out") {
    let timerId = null;
    return new Promise((resolve, reject) => {
      timerId = setTimeout(() => reject(new Error(message)), timeoutMs);
      Promise.resolve(promise).then(
        (v) => {
          clearTimeout(timerId);
          resolve(v);
        },
        (e) => {
          clearTimeout(timerId);
          reject(e);
        }
      );
    });
  }
}

module.exports = { CodexBridge };
