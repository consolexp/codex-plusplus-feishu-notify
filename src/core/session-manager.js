/**
 * SessionManager: maps agent sessions <-> Feishu chats and drives the
 * per-session card lifecycle.
 *
 * Requirements covered:
 *   §5  one Feishu group per agent session, auto-created on first sync
 *   §6  group name (project - title), running/complete avatars
 *   §7  running status card (CardKit streaming, 3s refresh)
 *   §8  completion card (distinct from running), image support
 *   §16 result images inline
 *   §17 never fail silently
 *
 * Agnostic to how sessions are produced — it only consumes normalized data.
 */

const { RUN_STATUS, REFRESH_INTERVAL } = require("../shared/constants");
const DEFAULT_AVATARS = require("../shared/default-avatars");

const DEFAULT_AVATAR_VERSION = "opaque-v3-symbols";

class SessionManager {
  constructor(stateStore, feishuClient, cardBuilder, imageHandler, logger) {
    this.store = stateStore;
    this.client = feishuClient;
    this.cards = cardBuilder;
    this.images = imageHandler;
    this.logger = logger;

    this.activeCards = new Map(); // sessionId -> running card info
    this.runningSessions = new Set();
    this._avatarState = new Map(); // sessionId -> "running" | "complete"
    this.refreshTimer = null;

    this._pendingStreaming = new Map();
    this._pendingCompletion = new Map();
    this._terminal = new Map(); // sessionId -> timestamp
    this._ensureLocks = new Map(); // sessionId -> in-flight ensureChat promise
    // Per-session serialization of CardKit mutations. CardKit rejects
    // out-of-order sequence numbers (error 300317), and manager-mode callbacks
    // fire rapidly enough to interleave, so every card write for a session must
    // run one-at-a-time through this promise chain.
    this._cardQueues = new Map(); // sessionId -> tail promise

    this._restoreActiveCards();
  }

  _restoreActiveCards() {
    const persisted = this.store.getState("activeCards") || {};
    let restored = 0;
    for (const [sid, info] of Object.entries(persisted)) {
      if (Date.now() - (info.lastUpdate || 0) > 3600000) continue;
      this.activeCards.set(sid, info);
      restored++;
    }
    if (restored) this.logger?.info("session", "Restored active cards", { restored });
  }

  async _persistActiveCards() {
    const obj = {};
    for (const [k, v] of this.activeCards.entries()) obj[k] = v;
    await this.store.saveActiveCards(obj);
  }

  // --- Avatars ---

  async _ensureDefaultAvatar(type) {
    const avatars = this.store.getState("avatars") || { running: null, complete: null };
    if (avatars[type]?.imageKey && avatars[type].assetVersion === DEFAULT_AVATAR_VERSION) {
      return avatars[type].imageKey;
    }
    const def = DEFAULT_AVATARS[type];
    if (!def || !this.images) return avatars[type]?.imageKey || null;
    try {
      const imageKey = await this.images.uploadImageFromBase64(def.dataBase64, def.name, "avatar");
      if (imageKey) {
        avatars[type] = {
          imageKey,
          name: def.name,
          mimeType: def.mimeType || "image/png",
          dataBase64: def.dataBase64,
          dataUrl: def.dataUrl,
          assetVersion: DEFAULT_AVATAR_VERSION,
        };
        await this.store.saveAvatars(avatars);
      }
      return imageKey;
    } catch (e) {
      this.logger?.warn("session", "default avatar upload failed", { type, error: e?.message });
      return null;
    }
  }

  async _resolveAvatarKey(type) {
    const avatars = this.store.getState("avatars") || {};
    const cached = avatars[type];
    const version = cached?.assetVersion;
    const isCustom = typeof version === "string" && version.startsWith("custom-");
    let key = cached?.imageKey || null;
    if (key && !isCustom && version && version !== DEFAULT_AVATAR_VERSION) key = null;
    if (!key) key = await this._ensureDefaultAvatar(type);
    return key;
  }

  async switchAvatar(sessionId, isCompleted) {
    const chatInfo = this.store.getSessionChat(sessionId);
    if (!chatInfo) return;
    const stateKey = isCompleted ? "complete" : "running";
    if (this._avatarState.get(sessionId) === stateKey) return;
    this._avatarState.set(sessionId, stateKey);
    if (isCompleted) this.runningSessions.delete(sessionId);
    else this.runningSessions.add(sessionId);

    const avatarKey = await this._resolveAvatarKey(stateKey);
    if (!avatarKey) return;
    try {
      await this.client.updateChatAvatar(chatInfo.chatId, avatarKey);
    } catch (e) {
      this.logger?.warn("session", "switchAvatar failed", { sessionId, error: e?.message });
    }
  }

  async applyAvatarToAll(type) {
    const avatarKey = await this._resolveAvatarKey(type);
    const sessionMap = this.store.getSessionMap();
    const targets = [];
    if (type === "running") {
      for (const sid of this.runningSessions) if (sessionMap[sid]?.chatId) targets.push(sid);
    } else {
      for (const [sid, info] of Object.entries(sessionMap)) {
        if (info?.chatId && !this.runningSessions.has(sid)) targets.push(sid);
      }
    }
    if (!avatarKey) return { applied: 0, total: targets.length };
    let applied = 0;
    for (const sid of targets) {
      try {
        await this.client.updateChatAvatar(sessionMap[sid].chatId, avatarKey);
        applied++;
      } catch (e) {
        this.logger?.warn("session", "applyAvatarToAll failed", { sid, error: e?.message });
      }
    }
    return { applied, total: targets.length };
  }

  // --- Chat lifecycle ---

  _buildChatName(sessionTitle, projectName) {
    if (!sessionTitle || !sessionTitle.trim()) return null;
    const config = this.store.getConfig();
    if (config.showProjectName && projectName) return `${projectName} - ${sessionTitle}`;
    return sessionTitle;
  }

  async ensureChat(sessionId, sessionTitle, projectName, openId, cwd, initialMessage) {
    // No project (no cwd) -> don't create a group. §5.5/§12: tasks bind to a
    // workspace; a stray filename/menu-title session shouldn't spawn a group.
    if (!cwd || typeof cwd !== "string" || !cwd.trim()) {
      this.logger?.debug("session", "ensureChat skipped: no cwd", () => ({ sessionId, sessionTitle }));
      return null;
    }

    // Serialize concurrent ensureChat for the same session so two events
    // arriving back-to-back can't each create a separate group.
    if (this._ensureLocks.has(sessionId)) {
      return this._ensureLocks.get(sessionId);
    }
    const promise = this._ensureChatInner(sessionId, sessionTitle, projectName, openId, cwd, initialMessage);
    this._ensureLocks.set(sessionId, promise);
    try {
      return await promise;
    } finally {
      this._ensureLocks.delete(sessionId);
    }
  }

  async _ensureChatInner(sessionId, sessionTitle, projectName, openId, cwd, initialMessage) {
    let chatInfo = this.store.getSessionChat(sessionId);
    if (chatInfo?.chatId) {
      if (cwd && chatInfo.cwd !== cwd) {
        chatInfo.cwd = cwd;
        await this.store.setSessionChat(sessionId, chatInfo);
      }
      return chatInfo;
    }

    const config = this.store.getConfig();
    let chatName = this._buildChatName(sessionTitle, projectName) || "Codex Session";
    const runningAvatarKey = await this._resolveAvatarKey("running");

    const res = await this.client.createChat(chatName, openId || config.openId, runningAvatarKey || undefined);
    const chatId = res?.chat_id;
    if (!chatId) throw new Error("Failed to create chat: no chat_id");

    chatInfo = {
      chatId,
      chatName,
      sessionTitle: sessionTitle || "",
      projectName: projectName || "",
      cwd: cwd || "",
      createdAt: Date.now(),
      lastActive: Date.now(),
    };
    await this.store.setSessionChat(sessionId, chatInfo);
    this.logger?.info("session", "Chat created", { sessionId, chatId, chatName });

    // DM the user that the group is ready (§5.3).
    try {
      if (openId || config.openId) {
        await this.client.sendPrivateCard(openId || config.openId, this.cards.groupCreatedCard(chatId, sessionTitle));
      }
    } catch (e) {
      this.logger?.warn("session", "group-created DM failed", e?.message);
    }

    // Mirror the user's prompt into the new group (§9).
    if (initialMessage && initialMessage.trim()) {
      try {
        await this.client.sendText(chatId, initialMessage);
      } catch (e) {
        this.logger?.warn("session", "mirror initial message failed", e?.message);
      }
    }

    return chatInfo;
  }

  async updateChatName(sessionId, sessionTitle, projectName) {
    const chatInfo = this.store.getSessionChat(sessionId);
    if (!chatInfo) return;
    const newName = this._buildChatName(sessionTitle, projectName);
    if (!newName || newName === chatInfo.chatName) return;
    try {
      await this.client.updateChatName(chatInfo.chatId, newName);
      chatInfo.chatName = newName;
      chatInfo.sessionTitle = sessionTitle || chatInfo.sessionTitle;
      chatInfo.projectName = projectName || chatInfo.projectName;
      await this.store.setSessionChat(sessionId, chatInfo);
    } catch (e) {
      this.logger?.warn("session", "updateChatName failed", { sessionId, error: e?.message });
    }
  }

  async _resolveChatInfo(sessionId, fallbackTitle = "", cwd = "") {
    let chatInfo = this.store.getSessionChat(sessionId);
    if (chatInfo?.chatId) return chatInfo;
    const config = this.store.getConfig();
    if (!config.openId) return null;
    return this.ensureChat(sessionId, fallbackTitle || "Codex Session", "", config.openId, cwd);
  }

  // --- Question mirroring (§9) ---

  async sendQuestionToChat(sessionId, question) {
    if (!question) return;
    let chatInfo = this.store.getSessionChat(sessionId);
    if (!chatInfo?.chatId) return;
    try {
      await this.client.sendText(chatInfo.chatId, `${this.cards.t("msg_question_prefix")}: ${question}`);
    } catch (e) {
      this.logger?.warn("session", "sendQuestionToChat failed", e?.message);
    }
  }

  // --- Terminal-state gating ---

  _markTerminal(sessionId) {
    this._terminal.set(sessionId, Date.now());
  }

  clearTerminal(sessionId) {
    if (sessionId) this._terminal.delete(sessionId);
  }

  isTerminal(sessionId) {
    const ts = this._terminal.get(sessionId);
    if (!ts) return false;
    if (Date.now() - ts > 60000) {
      this._terminal.delete(sessionId);
      return false;
    }
    return true;
  }

  // --- Running card ---

  async startRunningCard(sessionId, status, sessionTitle, cwd) {
    return this._enqueueCardOp(sessionId, () => this._doStartRunningCard(sessionId, status, sessionTitle, cwd));
  }

  async _doStartRunningCard(sessionId, status, sessionTitle, cwd) {
    if (this.isTerminal(sessionId)) return;
    if (this.activeCards.get(sessionId)) {
      return this._doUpdateRunningStatus(sessionId, status, sessionTitle);
    }

    const chatInfo = await this._resolveChatInfo(sessionId, sessionTitle, cwd);
    if (!chatInfo) return;

    const startTime = Date.now();
    const card = this.cards.runningCardKit(status, this._fmt(0), sessionTitle);
    const created = await this.client.createCardKitCard(card);
    const cardId = created?.cardId;
    if (!cardId) throw new Error("CardKit card_id missing");

    const cardInfo = {
      messageId: null,
      cardId,
      sequence: 0,
      status,
      phase: status,
      startTime,
      lastUpdate: Date.now(),
      lastDurationRefresh: Date.now(),
      sessionTitle,
      streamingText: "",
    };

    await this.client.setCardKitStreamingMode(cardId, true, this._nextSequence(cardInfo));
    const res = await this.client.sendCardKit(chatInfo.chatId, cardId);
    const messageId = res?.message_id;
    if (!messageId) throw new Error("CardKit message_id missing");
    cardInfo.messageId = messageId;

    this.activeCards.set(sessionId, cardInfo);
    await this._persistActiveCards();
    this._ensureRefreshTimer();

    const pendingText = this._pendingStreaming.get(sessionId);
    if (pendingText && pendingText.trim()) {
      this._pendingStreaming.delete(sessionId);
      await this._doUpdateStreamingContent(sessionId, pendingText);
    }

    const pending = this._pendingCompletion.get(sessionId);
    if (pending) {
      this._pendingCompletion.delete(sessionId);
      await this._doCompleteRunningCard(
        sessionId,
        pending.summary,
        pending.durationText,
        pending.sessionTitle || sessionTitle,
        pending.hasImages,
        pending.imageSegments,
        { fromPending: true }
      );
    }
  }

  /**
   * Run a card mutation serially per session. CardKit sequence numbers must be
   * strictly increasing per card; concurrent writes cause error 300317. This
   * chains every op for a session so sequence++ and the API call happen
   * atomically in order.
   */
  _enqueueCardOp(sessionId, fn) {
    const prev = this._cardQueues.get(sessionId) || Promise.resolve();
    const next = prev.then(fn, fn); // run regardless of prior outcome
    // Keep the chain alive but don't leak rejections.
    this._cardQueues.set(sessionId, next.catch(() => {}));
    return next;
  }

  _nextSequence(cardInfo) {
    const prev = Number(cardInfo?.sequence);
    const base = Number.isFinite(prev) && prev > 0 && prev < 2147483647 ? Math.floor(prev) : 0;
    const next = base + 1;
    cardInfo.sequence = next;
    return next;
  }

  _isSequenceError(e) {
    const msg = String(e?.message || "");
    return (
      msg.includes("300317") ||
      msg.includes("sequence number compare failed") ||
      (msg.includes("Sequence") && msg.includes("Invalid parameter value"))
    );
  }

  async _retireInvalidCard(sessionId, cardInfo, reason) {
    cardInfo.retired = true;
    this.activeCards.delete(sessionId);
    if (cardInfo.streamingText) this._pendingStreaming.set(sessionId, cardInfo.streamingText);
    await this._persistActiveCards();
    this._checkRefreshTimer();
    this.logger?.warn("session", "rebuilding invalid running card", { sessionId, reason });
    const chatInfo = this.store.getSessionChat(sessionId);
    return this._doStartRunningCard(
      sessionId,
      cardInfo.status || RUN_STATUS.RUNNING,
      cardInfo.sessionTitle || chatInfo?.sessionTitle || "",
      chatInfo?.cwd || ""
    );
  }

  async updateStreamingContent(sessionId, streamingText, phase) {
    return this._enqueueCardOp(sessionId, () => this._doUpdateStreamingContent(sessionId, streamingText, phase));
  }

  async _doUpdateStreamingContent(sessionId, streamingText, phase) {
    if (this.isTerminal(sessionId)) return;
    const cardInfo = this.activeCards.get(sessionId);
    if (!cardInfo) {
      this._pendingStreaming.set(sessionId, streamingText || "");
      const chatInfo = this.store.getSessionChat(sessionId);
      if (!chatInfo?.chatId) return;
      return this._doStartRunningCard(
        sessionId,
        phase || RUN_STATUS.RUNNING,
        chatInfo.sessionTitle || chatInfo.chatName || "",
        chatInfo.cwd || ""
      );
    }
    const next = streamingText || "";
    if (phase) cardInfo.phase = phase;
    const textChanged = (cardInfo.streamingText || "") !== next;
    cardInfo.streamingText = next;

    // If the streaming window is already closed, or the card was created before
    // the status_line element existed, fall back to a full card PUT (which
    // rebuilds the whole card and always includes every element).
    if (cardInfo.streamingClosed || cardInfo.noStatusElement) {
      try {
        await this._fullCardUpdate(cardInfo);
        cardInfo.lastUpdate = Date.now();
        cardInfo.lastDurationRefresh = cardInfo.lastUpdate;
        this._persistActiveCards().catch(() => {});
      } catch (e) {
        if (this._isSequenceError(e)) return this._retireInvalidCard(sessionId, cardInfo, e?.message);
        if (this._isStreamingClosedError(e)) cardInfo.streamingClosed = true;
        this.logger?.warn("session", "full-update refresh failed", { sessionId, error: e?.message });
      }
      return;
    }

    // 1. Stream the text element (only when it changed).
    if (textChanged) {
      try {
        await this.client.streamCardKitElement(cardInfo.cardId, "streaming_content", next, this._nextSequence(cardInfo));
        cardInfo.lastUpdate = Date.now();
      } catch (e) {
        if (this._isSequenceError(e)) return this._retireInvalidCard(sessionId, cardInfo, e?.message);
        if (this._isStreamingClosedError(e)) {
          cardInfo.streamingClosed = true;
          this.logger?.info("session", "streaming window closed, switching to full-update mode", { sessionId });
          await this._safeFullUpdate(sessionId, cardInfo);
          return;
        }
        this.logger?.warn("session", "updateStreamingContent failed", { sessionId, error: e?.message });
      }
    }

    // 2. Refresh the status line (phase + elapsed) in lock-step. Isolated so a
    //    missing element (older card) or closed window can't break the text.
    try {
      await this.client.streamCardKitElement(
        cardInfo.cardId,
        "status_line",
        this.cards.runningStatusLine(this._fmt(Date.now() - cardInfo.startTime), this.cards._phaseText(cardInfo.phase)),
        this._nextSequence(cardInfo)
      );
      cardInfo.lastUpdate = Date.now();
      cardInfo.lastDurationRefresh = cardInfo.lastUpdate;
    } catch (e) {
      const msg = String(e?.message || "");
      if (msg.includes("300313") || /not find elementID/i.test(msg)) {
        // This card predates the status_line element. Rebuild it once with a
        // full PUT so subsequent streaming updates have the element present.
        cardInfo.noStatusElement = true;
        this.logger?.info("session", "status_line element missing, rebuilding card via full update", { sessionId });
        await this._safeFullUpdate(sessionId, cardInfo);
      } else if (this._isSequenceError(e)) {
        await this._retireInvalidCard(sessionId, cardInfo, e?.message);
      } else if (this._isStreamingClosedError(e)) {
        cardInfo.streamingClosed = true;
        await this._safeFullUpdate(sessionId, cardInfo);
      } else {
        this.logger?.warn("session", "status line refresh failed", { sessionId, error: e?.message });
      }
    }
    this._persistActiveCards().catch(() => {});
  }

  /** Full card PUT with error containment; used as a recovery path. */
  async _safeFullUpdate(sessionId, cardInfo) {
    try {
      await this._fullCardUpdate(cardInfo);
      cardInfo.noStatusElement = false; // full PUT rebuilds status_line
      cardInfo.lastUpdate = Date.now();
      cardInfo.lastDurationRefresh = cardInfo.lastUpdate;
      this._persistActiveCards().catch(() => {});
    } catch (e) {
      if (this._isSequenceError(e)) return this._retireInvalidCard(sessionId, cardInfo, e?.message);
      if (this._isStreamingClosedError(e)) cardInfo.streamingClosed = true;
      this.logger?.warn("session", "full-update recovery failed", { sessionId, error: e?.message });
    }
  }

  /** Full-card PUT (no streaming mode dependency). */
  async _fullCardUpdate(cardInfo) {
    const card = this.cards.runningCardKit(
      cardInfo.status,
      this._fmt(Date.now() - cardInfo.startTime),
      cardInfo.sessionTitle,
      cardInfo.streamingText,
      cardInfo.phase
    );
    return this.client.updateCardKitCard(cardInfo.cardId, card, this._nextSequence(cardInfo));
  }

  _isStreamingClosedError(e) {
    const msg = String(e?.message || "");
    return (
      msg.includes("300309") ||
      msg.includes("200850") ||
      msg.includes("streaming mode is closed") ||
      msg.includes("card streaming timeout")
    );
  }

  async updateRunningStatus(sessionId, status, sessionTitle, cwd) {
    if (this.isTerminal(sessionId)) return;
    const normalized = String(status || "").toLowerCase();
    const runningStates = new Set([RUN_STATUS.RUNNING, RUN_STATUS.THINKING, RUN_STATUS.EXECUTING]);
    if (!runningStates.has(normalized)) return;

    if (!this.activeCards.get(sessionId)) {
      // No card yet: create it (also serialized inside startRunningCard).
      return this.startRunningCard(sessionId, normalized, sessionTitle, cwd);
    }
    return this._enqueueCardOp(sessionId, () => this._doUpdateRunningStatus(sessionId, normalized, sessionTitle));
  }

  async _doUpdateRunningStatus(sessionId, normalized, sessionTitle) {
    if (this.isTerminal(sessionId)) return;
    const cardInfo = this.activeCards.get(sessionId);
    if (!cardInfo) return;

    const nextTitle = sessionTitle || cardInfo.sessionTitle;
    const changed = cardInfo.status !== normalized || cardInfo.sessionTitle !== nextTitle;
    cardInfo.status = normalized;
    cardInfo.phase = normalized;
    cardInfo.sessionTitle = nextTitle;
    cardInfo.lastUpdate = Date.now();
    if (!changed) {
      this._persistActiveCards().catch(() => {});
      return;
    }
    const card = this.cards.runningCardKit(
      normalized,
      this._fmt(Date.now() - cardInfo.startTime),
      cardInfo.sessionTitle,
      cardInfo.streamingText,
      cardInfo.phase
    );
    try {
      await this.client.updateCardKitCard(cardInfo.cardId, card, this._nextSequence(cardInfo));
    } catch (e) {
      if (this._isSequenceError(e)) return this._retireInvalidCard(sessionId, cardInfo, e?.message);
      this.logger?.warn("session", "updateRunningStatus failed", { sessionId, error: e?.message });
    }
    this._persistActiveCards().catch(() => {});
  }

  // --- Completion ---

  async _prepareCompletionImages(summary, imageSegments) {
    const existing = Array.isArray(imageSegments) ? imageSegments.filter(Boolean) : [];
    const text = typeof summary === "string" ? summary : "";
    if (!text || existing.length > 0 || !this.images) return { summary: text, imageSegments: existing };

    const segments = [];
    const rx = /!\[([^\]]*)\]\((data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+))\)/g;
    const matches = [...text.matchAll(rx)];
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const alt = m[1] || `image-${i + 1}`;
      const ext = (m[3] || "png").toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
      const b64 = (m[4] || "").replace(/\s+/g, "");
      if (!b64) continue;
      try {
        const key = await this.images.uploadImageFromBase64(b64, `codex-result-${Date.now()}-${i + 1}.${ext}`, "message");
        if (key) segments.push({ type: "image", imageKey: key, alt, match: m[0] });
      } catch (e) {
        this.logger?.warn("session", "completion image upload failed", { i, error: e?.message });
      }
    }
    return { summary: text, imageSegments: segments };
  }

  async completeRunningCard(sessionId, summary, durationText, sessionTitle, hasImages, imageSegments, options = {}) {
    return this._enqueueCardOp(sessionId, () =>
      this._doCompleteRunningCard(sessionId, summary, durationText, sessionTitle, hasImages, imageSegments, options)
    );
  }

  async _doCompleteRunningCard(sessionId, summary, durationText, sessionTitle, hasImages, imageSegments, options = {}) {
    this._markTerminal(sessionId);
    const cardInfo = this.activeCards.get(sessionId);
    let chatInfo = this.store.getSessionChat(sessionId);

    if (!cardInfo && !chatInfo && !options.fromPending) {
      this._pendingCompletion.set(sessionId, {
        summary,
        durationText,
        sessionTitle,
        hasImages,
        imageSegments,
        bufferedAt: Date.now(),
      });
      return;
    }

    if (!chatInfo) {
      const config = this.store.getConfig();
      if (config.openId) {
        try {
          chatInfo = await this.ensureChat(sessionId, sessionTitle || "(completed)", "", config.openId, cardInfo?.cwd || "");
        } catch (e) {
          this.logger?.warn("session", "completion recovery ensureChat failed", e?.message);
        }
      }
      if (!chatInfo) {
        this.logger?.error("session", "completion dropped: no chat", { sessionId });
        this.activeCards.delete(sessionId);
        await this._persistActiveCards();
        this._checkRefreshTimer();
        return;
      }
    }

    let finalDuration = durationText;
    if (!finalDuration && cardInfo) finalDuration = this._fmt(Date.now() - cardInfo.startTime);

    // 1. Clear the running card (distinct terminal state, §8.4).
    if (cardInfo?.cardId) {
      try {
        await this.client.updateCardKitCard(cardInfo.cardId, this.cards.clearedCardKit(), this._nextSequence(cardInfo));
      } catch (e) {
        this.logger?.warn("session", "clear running card failed", e?.message);
      }
      // Turning streaming mode off is best-effort: on long tasks Feishu may
      // have already closed the streaming window (300309), which is fine here.
      if (!cardInfo.streamingClosed) {
        try {
          await this.client.setCardKitStreamingMode(cardInfo.cardId, false, this._nextSequence(cardInfo));
        } catch (e) {
          if (!this._isStreamingClosedError(e)) {
            this.logger?.warn("session", "disable streaming mode failed", e?.message);
          }
        }
      }
    }

    // 2. Send the final result as a SINGLE rich-text post (§8): body + blank
    // line + duration, no title. The running card above is now the blank
    // "已完成" state; this post is the only result message.
    try {
      const prepared = await this._prepareCompletionImages(summary, imageSegments);
      await this.client.sendPost(
        chatInfo.chatId,
        this.cards.completionPost(prepared.summary, finalDuration, prepared.imageSegments)
      );
    } catch (e) {
      this.logger?.warn("session", "send completion rich post failed, falling back to card", e?.message);
      try {
        const card = this.cards.completionCard(summary, finalDuration, sessionTitle, hasImages, imageSegments);
        await this.client.sendCard(chatInfo.chatId, card);
      } catch (fallbackError) {
        this.logger?.warn("session", "send completion card failed", fallbackError?.message);
      }
    }

    this.activeCards.delete(sessionId);
    await this._persistActiveCards();
    this._checkRefreshTimer();
    await this.switchAvatar(sessionId, true);
  }

  async failRunningCard(sessionId, errorMsg, sessionTitle) {
    const chatInfo = await this._resolveChatInfo(sessionId, sessionTitle);
    this._markTerminal(sessionId);
    if (chatInfo) {
      try {
        await this.client.sendCard(chatInfo.chatId, this.cards.failureCard(errorMsg, sessionTitle));
      } catch (e) {
        this.logger?.warn("session", "send failure card failed", e?.message);
      }
    }
    this.activeCards.delete(sessionId);
    await this._persistActiveCards();
    this._checkRefreshTimer();
    await this.switchAvatar(sessionId, true);
  }

  // --- Recent sessions for DM routing (§13) ---

  getRecentSessions(limit) {
    const map = this.store.getSessionMap();
    const activeIds = this.store.getState("activeSessionIds") || [];
    const activeSet = Array.isArray(activeIds) && activeIds.length ? new Set(activeIds) : null;
    const sessions = Object.entries(map)
      .map(([sessionId, info]) => ({
        sessionId,
        chatId: info.chatId,
        title: info.sessionTitle || info.chatName || "Session",
        projectName: info.projectName || "",
        cwd: info.cwd || "",
        createdAt: info.createdAt,
        lastActive: info.lastActive || info.createdAt,
      }))
      .filter((s) => !!s.chatId && !!s.projectName)
      .filter((s) => !activeSet || activeSet.has(s.sessionId));
    sessions.sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));
    return sessions.slice(0, limit || 5);
  }

  async touchSession(sessionId) {
    const chatInfo = this.store.getSessionChat(sessionId);
    if (!chatInfo) return;
    chatInfo.lastActive = Date.now();
    await this.store.setSessionChat(sessionId, chatInfo);
  }

  // --- Refresh timer (§7.5) ---

  _ensureRefreshTimer() {
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => this._refreshAll(), REFRESH_INTERVAL);
  }

  _checkRefreshTimer() {
    if (this.activeCards.size === 0 && this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  async _refreshAll() {
    const now = Date.now();
    for (const [sessionId, cardInfo] of this.activeCards) {
      if (this.isTerminal(sessionId)) continue;
      if (now - (cardInfo.lastDurationRefresh || 0) < REFRESH_INTERVAL - 200) continue;
      // Route through the per-session queue so this periodic refresh can't
      // collide with streaming updates (sequence 300317).
      this._enqueueCardOp(sessionId, async () => {
        if (this.isTerminal(sessionId)) return;
        const ci = this.activeCards.get(sessionId);
        if (!ci) return;
        const ts = Date.now();
        try {
          const card = this.cards.runningCardKit(
            ci.status,
            this._fmt(ts - ci.startTime),
            ci.sessionTitle,
            ci.streamingText,
            ci.phase
          );
          await this.client.updateCardKitCard(ci.cardId, card, this._nextSequence(ci));
          ci.lastUpdate = ts;
          ci.lastDurationRefresh = ts;
        } catch (e) {
          if (this._isSequenceError(e)) return this._retireInvalidCard(sessionId, ci, e?.message);
          if (this._isStreamingClosedError(e)) ci.streamingClosed = true;
          this.logger?.warn("session", "refresh running card failed", { sessionId, error: e?.message });
        }
      });
    }
  }

  _fmt(ms) {
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rs = s % 60;
    if (m < 60) return `${m}m ${rs}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }

  destroy() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.activeCards.clear();
    this._pendingStreaming.clear();
    this._pendingCompletion.clear();
  }
}

module.exports = { SessionManager };
