/**
 * Feishu transport client.
 *
 * Split into two concerns:
 *   - Message RECEIVING: SDK WSClient + EventDispatcher (WebSocket long
 *     connection). Real-time push, ZERO API quota (technical requirement #1:
 *     avoid polling; prefer subscription).
 *   - API CALLS: raw fetch to the Feishu Open API (send messages, manage
 *     chats, upload/download images, CardKit streaming).
 *
 * Every outbound API call goes through _trackCall() so the core layer can
 * account for the monthly quota (requirement §18.15).
 *
 * This module is deliberately agent-agnostic: it knows nothing about Codex.
 */

const { WSClient, EventDispatcher } = require("@larksuiteoapi/node-sdk");

const FEISHU_BASE = "https://open.feishu.cn";
const TOKEN_CACHE = new Map();

async function getTenantAccessToken(appId, appSecret) {
  const cacheKey = `${appId}:${appSecret}`;
  const cached = TOKEN_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const resp = await fetch(`${FEISHU_BASE}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const data = await resp.json();
  if (!data.tenant_access_token) {
    throw new Error(`Feishu token error: ${data.msg || JSON.stringify(data)}`);
  }
  TOKEN_CACHE.set(cacheKey, {
    token: data.tenant_access_token,
    expiresAt: Date.now() + (data.expire || 7200) * 1000,
  });
  return data.tenant_access_token;
}

async function feishuRequest(pathName, { method = "POST", body, appId, appSecret, isForm = false } = {}) {
  const token = await getTenantAccessToken(appId, appSecret);
  const headers = { authorization: `Bearer ${token}` };
  if (!isForm) headers["content-type"] = "application/json";

  const resp = await fetch(`${FEISHU_BASE}/${pathName}`, {
    method,
    headers,
    body: body == null ? undefined : isForm ? body : JSON.stringify(body),
  });
  const text = await resp.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      /* leave data null */
    }
  }
  if (!resp.ok) {
    throw new Error(`Feishu ${method} ${pathName} failed (${resp.status}): ${(text || "").slice(0, 400)}`);
  }
  if (data && typeof data.code === "number" && data.code !== 0) {
    throw new Error(`Feishu API error ${data.code}: ${data.msg || JSON.stringify(data).slice(0, 300)}`);
  }
  return data;
}

function trimStr(v) {
  return typeof v === "string" ? v.trim() : "";
}

class FeishuClient {
  /**
   * @param {object} config - { appId, appSecret, openId }
   * @param {Logger} logger
   * @param {() => void} onApiCall - increment quota accounting
   */
  constructor(config, logger, onApiCall) {
    this.appId = config.appId;
    this.appSecret = config.appSecret;
    this.openId = config.openId;
    this.logger = logger;
    this._onApiCall = onApiCall || (() => {});

    this._messageHandler = null;
    this._connected = false;
    this._wsClient = null;
    this._eventDispatcher = null;
  }

  updateConfig(config) {
    const needReconnect =
      config.appId !== this.appId || config.appSecret !== this.appSecret;
    this.appId = config.appId;
    this.appSecret = config.appSecret;
    this.openId = config.openId;
    return needReconnect;
  }

  isConnected() {
    return this._connected;
  }

  // --- Long-connection message receiving ---

  async start(onMessage) {
    if (!this.appId || !this.appSecret) {
      throw new Error("App ID and App Secret are required");
    }
    try {
      await this.stop();
    } catch {
      /* ignore */
    }

    this._messageHandler = onMessage;

    try {
      const info = await feishuRequest("open-apis/bot/v3/info", {
        method: "GET",
        appId: this.appId,
        appSecret: this.appSecret,
      });
      this._trackCall();
      this.logger?.info("feishu", "Bot info verified", { botName: info?.bot?.app_name || "Bot" });
    } catch (e) {
      this.logger?.warn("feishu", "Bot info fetch failed (continuing)", e?.message);
    }

    this._eventDispatcher = new EventDispatcher({}).register({
      "im.message.receive_v1": async (data) => {
        try {
          await this._onSdkEvent(data);
        } catch (e) {
          this.logger?.error("feishu", "Event handler error", e?.message);
        }
      },
    });

    this._wsClient = new WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      loggerLevel: "warn",
      autoReconnect: true,
      onReady: () => {
        this._connected = true;
        this.logger?.info("feishu", "WebSocket long connection established");
      },
      onError: (err) => {
        this._connected = false;
        this.logger?.error("feishu", "WebSocket connection error", err?.message);
      },
      onReconnecting: () => {
        this._connected = false;
        this.logger?.info("feishu", "WebSocket reconnecting...");
      },
      onReconnected: () => {
        this._connected = true;
        this.logger?.info("feishu", "WebSocket reconnected");
      },
    });

    await this._wsClient.start({ eventDispatcher: this._eventDispatcher });
    this._connected = true;
    this.logger?.info("feishu", "Feishu client started (WS long connection mode)");
  }

  async stop() {
    this._connected = false;
    this._messageHandler = null;
    if (this._wsClient) {
      try {
        this._wsClient.close({ force: true });
      } catch (e) {
        this.logger?.warn("feishu", "WSClient close error", e?.message);
      }
      this._wsClient = null;
    }
    this._eventDispatcher = null;
    this.logger?.info("feishu", "Feishu client stopped");
  }

  async _onSdkEvent(data) {
    const msg = data?.message;
    if (!msg) {
      this.logger?.warn("feishu", "Event missing message data");
      return;
    }
    this.logger?.debug("feishu", "Message event via WS", () => ({
      msgId: msg.message_id,
      chatId: msg.chat_id,
      chatType: msg.chat_type,
      msgType: msg.message_type,
    }));
    if (this._messageHandler) await this._messageHandler(data);
  }

  // --- Messages ---

  async sendText(chatId, text) {
    this._trackCall();
    const data = await feishuRequest("open-apis/im/v1/messages?receive_id_type=chat_id", {
      appId: this.appId,
      appSecret: this.appSecret,
      body: { receive_id: chatId, content: JSON.stringify({ text }), msg_type: "text" },
    });
    return data?.data || {};
  }

  async sendCard(chatId, cardContent) {
    this._trackCall();
    const content = typeof cardContent === "string" ? cardContent : JSON.stringify(cardContent);
    const data = await feishuRequest("open-apis/im/v1/messages?receive_id_type=chat_id", {
      appId: this.appId,
      appSecret: this.appSecret,
      body: { receive_id: chatId, content, msg_type: "interactive" },
    });
    return data?.data || {};
  }

  async sendPost(chatId, postContent) {
    this._trackCall();
    const content = typeof postContent === "string" ? postContent : JSON.stringify(postContent);
    const data = await feishuRequest("open-apis/im/v1/messages?receive_id_type=chat_id", {
      appId: this.appId,
      appSecret: this.appSecret,
      body: { receive_id: chatId, content, msg_type: "post" },
    });
    return data?.data || {};
  }

  async sendImage(chatId, imageKey) {
    this._trackCall();
    const data = await feishuRequest("open-apis/im/v1/messages?receive_id_type=chat_id", {
      appId: this.appId,
      appSecret: this.appSecret,
      body: { receive_id: chatId, content: JSON.stringify({ image_key: imageKey }), msg_type: "image" },
    });
    return data?.data || {};
  }

  async sendPrivateText(openId, text) {
    this._trackCall();
    const data = await feishuRequest("open-apis/im/v1/messages?receive_id_type=open_id", {
      appId: this.appId,
      appSecret: this.appSecret,
      body: { receive_id: openId, content: JSON.stringify({ text }), msg_type: "text" },
    });
    return data?.data || {};
  }

  async sendPrivateCard(openId, cardContent) {
    this._trackCall();
    const content = typeof cardContent === "string" ? cardContent : JSON.stringify(cardContent);
    const data = await feishuRequest("open-apis/im/v1/messages?receive_id_type=open_id", {
      appId: this.appId,
      appSecret: this.appSecret,
      body: { receive_id: openId, content, msg_type: "interactive" },
    });
    return data?.data || {};
  }

  async replyText(messageId, text) {
    this._trackCall();
    const data = await feishuRequest(
      `open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      {
        appId: this.appId,
        appSecret: this.appSecret,
        body: { content: JSON.stringify({ text }), msg_type: "text" },
      }
    );
    return data?.data || {};
  }

  async addReaction(messageId, emojiType = "OnIt") {
    this._trackCall();
    const data = await feishuRequest(
      `open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      {
        appId: this.appId,
        appSecret: this.appSecret,
        body: { reaction_type: { emoji_type: emojiType } },
      }
    );
    return data?.data || {};
  }

  // --- CardKit (streaming updatable card) ---

  async createCardKitCard(cardContent) {
    this._trackCall();
    const data = await feishuRequest("open-apis/cardkit/v1/cards", {
      appId: this.appId,
      appSecret: this.appSecret,
      body: {
        type: "card_json",
        data: typeof cardContent === "string" ? cardContent : JSON.stringify(cardContent),
      },
    });
    return { cardId: trimStr(data?.data?.card_id || data?.card_id) };
  }

  async sendCardKit(chatId, cardId) {
    this._trackCall();
    const data = await feishuRequest("open-apis/im/v1/messages?receive_id_type=chat_id", {
      appId: this.appId,
      appSecret: this.appSecret,
      body: {
        receive_id: chatId,
        msg_type: "interactive",
        content: JSON.stringify({ type: "card", data: { card_id: cardId } }),
      },
    });
    return data?.data || {};
  }

  async updateCardKitCard(cardId, cardContent, sequence) {
    this._trackCall();
    const data = await feishuRequest(`open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}`, {
      method: "PUT",
      appId: this.appId,
      appSecret: this.appSecret,
      body: {
        card: {
          type: "card_json",
          data: typeof cardContent === "string" ? cardContent : JSON.stringify(cardContent),
        },
        sequence,
      },
    });
    return data?.data || {};
  }

  async setCardKitStreamingMode(cardId, enabled, sequence) {
    this._trackCall();
    const data = await feishuRequest(
      `open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/settings`,
      {
        method: "PATCH",
        appId: this.appId,
        appSecret: this.appSecret,
        body: { settings: JSON.stringify({ streaming_mode: enabled === true }), sequence },
      }
    );
    return data?.data || {};
  }

  async streamCardKitElement(cardId, elementId, content, sequence) {
    this._trackCall();
    const data = await feishuRequest(
      `open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}/content`,
      {
        method: "PUT",
        appId: this.appId,
        appSecret: this.appSecret,
        body: { content, sequence },
      }
    );
    return data?.data || {};
  }

  // --- Chats ---

  async createChat(name, ownerId, avatarKey) {
    this._trackCall();
    const body = {
      name,
      chat_mode: "group",
      chat_type: "private",
      user_id_list: [ownerId],
    };
    if (avatarKey) body.avatar = avatarKey;
    const data = await feishuRequest(
      "open-apis/im/v1/chats?user_id_type=open_id&set_bot_manager=true",
      { appId: this.appId, appSecret: this.appSecret, body }
    );
    return data?.data || {};
  }

  async updateChatName(chatId, name) {
    this._trackCall();
    const data = await feishuRequest(
      `open-apis/im/v1/chats/${encodeURIComponent(chatId)}?user_id_type=open_id`,
      { method: "PUT", appId: this.appId, appSecret: this.appSecret, body: { name } }
    );
    return data?.data || {};
  }

  async updateChatAvatar(chatId, avatarKey) {
    this._trackCall();
    const data = await feishuRequest(
      `open-apis/im/v1/chats/${encodeURIComponent(chatId)}?user_id_type=open_id`,
      { method: "PUT", appId: this.appId, appSecret: this.appSecret, body: { avatar: avatarKey } }
    );
    return data?.data || {};
  }

  // --- Images ---

  async uploadImage(imageBuffer, imageName, imageType = "message") {
    this._trackCall();
    const token = await getTenantAccessToken(this.appId, this.appSecret);
    const formData = new FormData();
    const blob = new Blob([imageBuffer], { type: "image/png" });
    formData.set("image_type", imageType);
    formData.set("image", blob, imageName || "image.png");
    const resp = await fetch(`${FEISHU_BASE}/open-apis/im/v1/images`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: formData,
    });
    const data = await resp.json();
    if (!resp.ok || (data.code && data.code !== 0)) {
      throw new Error(`Image upload failed: ${data.msg || "unknown"}`);
    }
    return { image_key: data?.data?.image_key };
  }

  async downloadImageByKey(imageKey, messageId) {
    this._trackCall();
    const token = await getTenantAccessToken(this.appId, this.appSecret);
    const candidates = [
      `${FEISHU_BASE}/open-apis/image/v4/get?image_key=${encodeURIComponent(imageKey)}`,
      `${FEISHU_BASE}/open-apis/im/v1/images/${encodeURIComponent(imageKey)}`,
    ];
    if (messageId) {
      candidates.push(
        `${FEISHU_BASE}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`
      );
    }
    let lastError = null;
    for (const url of candidates) {
      try {
        const resp = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const contentType = (resp.headers.get("content-type") || "").toLowerCase();
        if (contentType.startsWith("image/") || contentType.includes("octet-stream")) {
          return Buffer.from(await resp.arrayBuffer());
        }
        const data = await resp.json().catch(() => null);
        const nested =
          data?.data?.image_url || data?.data?.download_url || data?.data?.url || null;
        if (nested) {
          const resp2 = await fetch(nested, { headers: { authorization: `Bearer ${token}` } });
          if (resp2.ok) return Buffer.from(await resp2.arrayBuffer());
        }
      } catch (e) {
        lastError = e;
      }
    }
    throw new Error(`Image download failed for ${imageKey}: ${lastError?.message || "all candidates failed"}`);
  }

  // --- Test connection ---

  async testConnection() {
    try {
      this._trackCall();
      const data = await feishuRequest("open-apis/bot/v3/info", {
        method: "GET",
        appId: this.appId,
        appSecret: this.appSecret,
      });
      return { success: true, botName: data?.bot?.app_name || "Bot" };
    } catch (e) {
      return { success: false, error: e.message || String(e) };
    }
  }

  _trackCall() {
    try {
      this._onApiCall();
    } catch {
      /* ignore */
    }
  }
}

module.exports = { FeishuClient };
