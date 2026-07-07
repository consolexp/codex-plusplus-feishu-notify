/**
 * MessageRouter: the "Feishu -> agent" direction.
 *
 * Routes incoming Feishu messages based on context:
 *   §10 continue an existing session by replying in its group
 *   §11 supplementary input while running (receipt + forward)
 *   §12 create a new task by replying to a workspace card
 *   §13 DM acts as a router: show recent sessions + workspace cards
 *   §15 image input: accumulate images, prompt for text, then send image+text
 *
 * Enforces the history cutoff (technical req #2) and de-duplicates messages.
 */

const { MSG_TYPE } = require("../shared/constants");

class MessageRouter {
  constructor({ store, client, cards, sessions, images, notifier, logger, t, onAgentMessage, onCreateTask, onRefreshWorkspaces }) {
    this.store = store;
    this.client = client;
    this.cards = cards;
    this.sessions = sessions;
    this.images = images;
    this.notifier = notifier;
    this.logger = logger;
    this.t = t;
    this.onAgentMessage = onAgentMessage; // (sessionId, text, imageRefs) => Promise
    this.onCreateTask = onCreateTask; // (workspaceId, text, imageRefs) => Promise<boolean>
    this.onRefreshWorkspaces = onRefreshWorkspaces; // () => Promise

    this._chatToSession = null;
    this._processedMsgIds = new Set();
    this._cleanupTimer = setInterval(() => {
      if (this._processedMsgIds.size > 1000) this._processedMsgIds.clear();
    }, 60000);
  }

  destroy() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }

  _chatToSessionMap() {
    const sessionMap = this.store.getSessionMap();
    const rev = Object.keys(sessionMap).length + "-" + (Object.keys(sessionMap)[0] || "");
    if (!this._chatToSession || this._chatToSession._rev !== rev) {
      const map = { _rev: rev };
      for (const [sid, info] of Object.entries(sessionMap)) {
        if (info.chatId) map[info.chatId] = sid;
      }
      this._chatToSession = map;
    }
    return this._chatToSession;
  }

  _findSessionByChatId(chatId) {
    return this._chatToSessionMap()[chatId] || null;
  }

  async handleMessage(data) {
    try {
      const msg = data?.message || data?.event?.message;
      if (!msg) return;

      const messageId = msg.message_id;
      const msgType = msg.msg_type || msg.message_type;
      const senderId =
        data?.sender?.sender_id?.open_id ||
        data?.event?.sender?.sender_id?.open_id ||
        data?.sender?.id;
      const config = this.store.getConfig();

      if (this._processedMsgIds.has(messageId)) return;
      this._processedMsgIds.add(messageId);

      // Only serve the configured target user (§1.4).
      if (senderId !== config.openId) return;

      // History cutoff (technical req #2): drop anything before the cutoff set
      // when the plugin was (re)enabled.
      const cutoff = this.store.getState("messageCutoffTs") || 0;
      const rawCreate = msg.create_time;
      if (!rawCreate || isNaN(parseInt(rawCreate))) return;
      const msgTime = parseInt(rawCreate) * 1000;
      if (msgTime < cutoff) return;

      // Acknowledge with a reaction (cheap, no extra message spam).
      try {
        await this.client.addReaction(messageId, "OnIt");
      } catch {
        /* non-fatal */
      }

      if (msg.chat_type === "p2p") await this._handleDM(data);
      else await this._handleGroup(data);
    } catch (e) {
      this.logger?.error("router", "handleMessage error", e?.message);
    }
  }

  // --- DM routing (§13, §15) ---

  async _handleDM(data) {
    const msg = data?.message || data?.event?.message;
    const msgType = msg?.msg_type || msg?.message_type;
    const config = this.store.getConfig();
    const pendingImages = this.store.getPendingImages(config.openId);

    if (msgType === MSG_TYPE.IMAGE) {
      const content = JSON.parse(msg?.content || "{}");
      await this.store.addPendingImage(config.openId, { imageKey: content.image_key, messageId: msg.message_id });
      await this.client.sendPrivateText(config.openId, this.t("msg_image_need_text"));
      return;
    }

    if (msgType !== MSG_TYPE.TEXT && msgType !== MSG_TYPE.POST) {
      await this.client.sendPrivateCard(config.openId, this.cards.welcomeCard());
      return;
    }

    const text = this._extractText(msg);
    if (!text) return;

    // Reply to a workspace card -> create a new task (§12).
    if (msg.parent_id) {
      await this._handleWorkspaceReply(data, text, pendingImages);
      return;
    }

    // Otherwise: swallow the raw text and show routing guidance (§13.3).
    await this._showDMRouting();
  }

  async _handleWorkspaceReply(data, text, pendingImages) {
    const config = this.store.getConfig();
    const msg = data?.message || data?.event?.message;
    const parentId = msg?.parent_id;
    const wsMap = this.store.getState("workspaceMsgMap") || {};
    const workspaceId = wsMap[parentId];

    if (!workspaceId) {
      await this._showDMRouting();
      return;
    }

    const images = pendingImages
      .map((p) => ({ imageKey: p.imageKey, messageId: p.messageId }))
      .filter((p) => p.imageKey);

    await this.client.sendPrivateText(config.openId, this.t("msg_new_task_creating"));

    let created = false;
    if (this.onCreateTask) created = await this.onCreateTask(workspaceId, text, images);

    await this.store.clearPendingImages(config.openId);
    delete wsMap[parentId];
    await this.store.setState("workspaceMsgMap", wsMap);

    if (!created) {
      await this.client.sendPrivateText(config.openId, this.t("msg_new_task_failed"));
    }
  }

  async _showDMRouting() {
    const config = this.store.getConfig();
    if (this.onRefreshWorkspaces) {
      try {
        await this.onRefreshWorkspaces();
      } catch {
        /* ignore */
      }
    }

    const sessions = this.sessions.getRecentSessions(config.recentSessionsCount);
    await this.client.sendPrivateCard(config.openId, this.cards.sessionsListCard(sessions));

    const workspaces = this.store.getWorkspaces().slice(0, config.recentWorkspacesCount);
    const wsMap = this.store.getState("workspaceMsgMap") || {};
    for (const ws of workspaces) {
      const res = await this.client.sendPrivateCard(config.openId, this.cards.workspaceCard(ws));
      if (res?.message_id) wsMap[res.message_id] = ws.id;
    }
    await this.store.setState("workspaceMsgMap", wsMap);
  }

  // --- Group routing (§10, §11, §15) ---

  async _handleGroup(data) {
    const msg = data?.message || data?.event?.message;
    const msgType = msg?.msg_type || msg?.message_type;
    const chatId = msg?.chat_id;

    let sessionId = this._findSessionByChatId(chatId);
    if (!sessionId) {
      // Unknown chat — cannot resolve to an agent session. Guide the user.
      this.logger?.warn("router", "message from unknown chat", { chatId });
      return;
    }

    await this.sessions.touchSession(sessionId);

    // Image in group: accumulate and prompt for text (§15).
    if (msgType === MSG_TYPE.IMAGE) {
      const content = JSON.parse(msg?.content || "{}");
      await this.store.addPendingInput(sessionId, { type: "image", imageKey: content.image_key, messageId: msg?.message_id });
      await this.client.replyText(msg?.message_id, this.t("msg_image_need_text"));
      return;
    }

    const text = this._extractText(msg);
    if (!text) return;

    const pendingInputs = this.store.getPendingInputs(sessionId);
    const imageRefs = pendingInputs
      .filter((p) => p.type === "image")
      .map((p) => ({ imageKey: p.imageKey, messageId: p.messageId }));

    // Normal continue is SILENT (matches reference): the "OnIt" reaction added
    // in handleMessage is the only acknowledgment. The "已收到补充输入" text
    // receipt is reserved for the §11 running-turn supplementary-input path
    // and is emitted there, not here — otherwise every message spams the group.
    if (this.onAgentMessage) {
      await this.onAgentMessage(sessionId, text, imageRefs);
    }

    await this.store.clearPendingInputs(sessionId);
  }

  _extractText(msg) {
    if (!msg || !msg.content) return "";
    try {
      const content = JSON.parse(msg.content);
      if (content.text) return content.text;
      if (Array.isArray(content.content)) {
        return content.content
          .flat()
          .map((node) => node?.text || "")
          .join("");
      }
    } catch {
      return "";
    }
    return "";
  }
}

module.exports = { MessageRouter };
