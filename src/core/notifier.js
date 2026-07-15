/**
 * Notifier: consumes normalized AGENT events and drives Feishu output via the
 * SessionManager. This is the "agent -> Feishu" direction.
 *
 * It also tracks which questions were RELAYED from Feishu into the agent so
 * they are not echoed back to the group as if they came from the desktop
 * (avoids duplicate "Q: ..." messages), per §9/§10/§11.
 *
 * Requirements: §4 notifications, §7 running, §8 completion, §9 question
 * sync, §16 image output, §17 failure feedback.
 */

const { AGENT_EVENT_TYPES } = require("../agent/agent-events");

class Notifier {
  constructor(stateStore, sessionManager, feishuClient, imageHandler, logger) {
    this.store = stateStore;
    this.sessions = sessionManager;
    this.client = feishuClient;
    this.images = imageHandler;
    this.logger = logger;

    // question(lowercased) -> timestamp; relayed from Feishu, suppress echo.
    this._relayed = new Map();
    // sessionId -> Set(question) already mirrored to Feishu (avoid dup).
    this._synced = new Map();
  }

  // --- Relay tracking (called by the router when forwarding to the agent) ---

  markRelayed(sessionId, question) {
    if (!question) return;
    const key = question.trim().toLowerCase();
    if (!key) return;
    this._relayed.set(key, Date.now());
    setTimeout(() => this._relayed.delete(key), 30 * 60 * 1000);
  }

  _isRelayed(question) {
    if (!question) return false;
    const key = question.trim().toLowerCase();
    if (!key) return false;
    if (this._relayed.has(key)) {
      this._relayed.delete(key);
      return true;
    }
    return false;
  }

  _hasRelayed(question) {
    if (!question) return false;
    return this._relayed.has(question.trim().toLowerCase());
  }

  clearTerminal(sessionId) {
    this.sessions.clearTerminal(sessionId);
  }

  // --- Main agent-event handler ---

  async handleAgentEvent(event) {
    if (!this.store.getConfig().enabled) return;
    const { type } = event || {};
    if (!type) return;

    this.logger?.info("notifier", "Handling agent event", {
      type,
      sessionId: String(event.sessionId || "").slice(0, 12),
    });

    try {
      switch (type) {
        case AGENT_EVENT_TYPES.ACTIVE_SESSIONS_UPDATE:
          await this.store.setState(
            "activeSessionIds",
            Array.isArray(event.sessionIds) ? event.sessionIds.filter(Boolean) : []
          );
          break;

        case AGENT_EVENT_TYPES.WORKSPACE_UPDATE:
          await this._onWorkspaceUpdate(event.workspaces);
          break;

        case AGENT_EVENT_TYPES.TITLE_CHANGED:
          if (this.store.getSessionChat(event.sessionId)) {
            await this.sessions.updateChatName(event.sessionId, event.title, event.projectName);
          }
          break;

        case AGENT_EVENT_TYPES.TASK_STARTED:
          await this._onTaskStarted(event);
          break;

        case AGENT_EVENT_TYPES.QUESTION_SENT:
          await this._onQuestionSent(event);
          break;

        case AGENT_EVENT_TYPES.STATUS_UPDATE:
          if (this.sessions.isTerminal(event.sessionId)) break;
          await this.sessions.updateRunningStatus(event.sessionId, event.status, event.title, event.cwd);
          break;

        case AGENT_EVENT_TYPES.STREAMING_CONTENT:
          // Forward even when content is empty as long as a phase is present,
          // so the "思考中/执行中" indicator updates before any text streams.
          if ((!event.content || !String(event.content).trim()) && !event.phase) break;
          await this.sessions.updateStreamingContent(event.sessionId, event.content || "", event.phase);
          break;

        case AGENT_EVENT_TYPES.TASK_COMPLETED:
          await this._onTaskCompleted(event);
          break;

        case AGENT_EVENT_TYPES.TASK_FAILED:
          await this.sessions.failRunningCard(event.sessionId, event.error, event.title);
          break;
      }
    } catch (e) {
      this.logger?.error("notifier", "handleAgentEvent error", { type, error: e?.message });
    }
  }

  async _onWorkspaceUpdate(workspaces) {
    const list = Array.isArray(workspaces) ? workspaces : [];
    if (list.length === 0) return;
    const now = Date.now();
    const mapped = list
      .map((ws) => ({
        id: ws.id || "ws-" + String(ws.path || "").replace(/[\\/]/g, "-").slice(-40),
        name: ws.name || String(ws.path || "").split(/[\\/]/).pop() || "Workspace",
        path: ws.path || "",
        lastUsed: now,
        source: "agent",
      }))
      .filter((ws) => ws.path);
    if (mapped.length) await this.store.updateWorkspaces(mapped);
  }

  async _onTaskStarted(event) {
    const { sessionId, title, projectName, cwd, question } = event;
    if (!cwd || !cwd.trim()) return; // no project -> no group (§5/§12)

    const existing = this.store.getSessionChat(sessionId);
    if (!existing?.chatId) {
      // Do NOT pass the question as initialMessage here; the dedicated
      // sendQuestionToChat below mirrors it as "Q: ..." (§9). Passing it in
      // both places would post the prompt twice.
      await this.sessions.ensureChat(sessionId, title, projectName, this.store.getConfig().openId, cwd);
    } else {
      await this.sessions.updateChatName(sessionId, title, projectName);
    }

    // Mirror the question BEFORE any completion card (§9).
    if (question && question.trim()) {
      if (this._hasRelayed(question)) {
        // relayed from Feishu -> already visible, skip echo
      } else {
        const set = this._synced.get(sessionId) || new Set();
        const key = question.trim().toLowerCase();
        if (!set.has(key)) {
          set.add(key);
          this._synced.set(sessionId, set);
          try {
            await this.sessions.sendQuestionToChat(sessionId, question);
          } catch {
            set.delete(key);
          }
        }
      }
    }

    await this.sessions.switchAvatar(sessionId, false);
  }

  async _onQuestionSent(event) {
    const { sessionId, question } = event;
    if (!question) return;
    // Skip if task_started already mirrored it.
    const set = this._synced.get(sessionId);
    if (set && set.has(question.trim().toLowerCase())) return;
    // Skip if relayed from Feishu (would duplicate the user's own message).
    if (this._isRelayed(question)) return;
    await this.sessions.sendQuestionToChat(sessionId, question);
  }

  async _onTaskCompleted(event) {
    const { sessionId, title, projectName, cwd, result, duration, images } = event;

    if (!this.store.getSessionChat(sessionId)) {
      try {
        await this.sessions.ensureChat(sessionId, title || "(completed)", projectName || "", this.store.getConfig().openId, cwd || "");
      } catch {
        /* completeRunningCard will retry recovery */
      }
    }
    await this.sessions.updateChatName(sessionId, title, projectName);

    // Parse markdown image references pointing at local files and upload them.
    const imageSegments = [];
    if (result && typeof result === "string" && this.images) {
      const rx = /!\[([^\]]*)\]\(([^)]+)\)/g;
      let m;
      while ((m = rx.exec(result)) !== null) {
        const alt = m[1] || "image";
        const p = m[2];
        if (p && !p.startsWith("http://") && !p.startsWith("https://") && !p.startsWith("data:")) {
          try {
            const buffer = this.images.readLocalImage(p);
            if (buffer) {
              const ext = p.split(".").pop().toLowerCase() || "png";
              const key = await this.images.uploadImage(buffer, `result-${Date.now()}.${ext}`);
              if (key) imageSegments.push({ type: "image", imageKey: key, alt, match: m[0] });
            }
          } catch (e) {
            this.logger?.warn("notifier", "result image upload failed", { p, error: e?.message });
          }
        }
      }
    }

    await this.sessions.completeRunningCard(
      sessionId,
      result,
      duration,
      title,
      (images && images.length > 0) || imageSegments.length > 0,
      imageSegments.length > 0 ? imageSegments : undefined
    );

    // Additional standalone images from the images array.
    if (images && images.length > 0 && this.images) {
      const chatInfo = this.store.getSessionChat(sessionId);
      if (chatInfo) {
        for (const p of images) {
          try {
            const buffer = this.images.readLocalImage(p);
            if (buffer) {
              const key = await this.images.uploadImage(buffer, "result.png");
              if (key) await this.client.sendImage(chatInfo.chatId, key);
            }
          } catch (e) {
            this.logger?.warn("notifier", "send result image failed", { p, error: e?.message });
          }
        }
      }
    }
  }
}

module.exports = { Notifier };
