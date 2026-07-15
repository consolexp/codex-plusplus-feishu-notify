/**
 * Feishu card builder. Produces card JSON for:
 *   - running status (CardKit streaming, updatable) — requirement §7
 *   - completion result (with inline images) — requirement §8, §16
 *   - failure — requirement §17
 *   - group-created DM notification — requirement §5.3
 *   - DM routing: recent sessions list + per-workspace cards — requirement §13
 *
 * Agent-agnostic: takes plain data, returns Feishu card JSON.
 */

const { CARD_TEMPLATE } = require("../shared/constants");

class CardBuilder {
  constructor(t) {
    this.t = t;
  }

  // --- Running (CardKit streaming) ---

  /**
   * Running status card.
   * @param {string} status  running|thinking|executing (drives header word)
   * @param {string} durationText  e.g. "5s"
   * @param {string} sessionTitle
   * @param {string} streamingText  accumulated partial output
   * @param {string} [phase]  thinking|executing|running — the live activity
   *   phase (from the agent). Shown as an animated "思考中…"/"执行中…" footer so
   *   the user sees Codex is actively working even before text streams in.
   */
  runningCardKit(status, durationText, sessionTitle, streamingText = "", phase = "") {
    const statusText = this._statusText(status);
    // §7: header shows only the status word (e.g. "处理中") — no session title.
    const titleText = statusText;
    const content = streamingText.length > 4000 ? streamingText.slice(0, 4000) + "..." : streamingText;
    const phaseText = this._phaseText(phase || status);

    const elements = [
      { tag: "markdown", content: `**🔄 ${titleText}**` },
      {
        tag: "markdown",
        element_id: "streaming_content",
        content: content || " ",
        text_align: "left",
        text_size: "normal_v2",
      },
      // Status line (phase + elapsed). Has its own element_id so it can be
      // refreshed independently via streamCardKitElement — this keeps the
      // elapsed duration updating in lock-step with the streaming text.
      {
        tag: "markdown",
        element_id: "status_line",
        content: this.runningStatusLine(durationText, phaseText),
        text_align: "left",
        text_size: "notation",
      },
    ];

    return {
      schema: "2.0",
      config: {
        streaming_mode: true,
        update_multi: true,
        wide_screen_mode: true,
        summary: { content: `🔄 ${phaseText}` },
      },
      body: { elements },
    };
  }

  /**
   * Build the running status line content: "思考中… · 耗时: 12s".
   * @param {string} durationText  e.g. "12s" (empty -> omit duration)
   * @param {string} phaseText  already-localized phase word
   */
  runningStatusLine(durationText, phaseText) {
    // Animated loading dots: cycles .→..→... so the user sees liveness even
    // when neither the text nor the duration string changed.
    const dots = ".".repeat((Math.floor(Date.now() / 500) % 3) + 1);
    const phaseLine = `${phaseText}${dots}`;
    return durationText ? `${phaseLine}　·　**${this.t("msg_duration")}:** ${durationText}` : phaseLine;
  }

  /** Cleared state applied to the running card once the task completes. */
  clearedCardKit() {
    return {
      schema: "2.0",
      config: {
        update_multi: true,
        wide_screen_mode: true,
        summary: { content: `✅ ${this.t("msg_completed")}` },
      },
      body: {
        elements: [{ tag: "markdown", content: `**✅ ${this.t("msg_completed")}**` }],
      },
    };
  }

  // --- Completion ---

  /**
   * Final result as a single rich-text post: body + blank line + duration.
   * No title (§8): the running card already carried the task title, so the
   * result message stays clean — just the conclusion text and the elapsed time.
   */
  completionPost(summary, durationText, imageSegments) {
    const content = [];

    const parts = imageSegments && imageSegments.length > 0
      ? this._splitTextByImages(summary || "", imageSegments)
      : [{ type: "text", content: summary || "" }];

    for (const part of parts) {
      if (part.type === "image" && part.imageKey) {
        content.push([{ tag: "img", image_key: part.imageKey }]);
        continue;
      }
      if (part.type !== "text" || !part.content) continue;
      for (const line of this._markdownToPostLines(part.content)) {
        content.push(line);
      }
    }

    if (content.length === 0) content.push([{ tag: "text", text: this.t("msg_task_done_generic") }]);

    // Blank line + duration footer.
    if (durationText) {
      content.push([{ tag: "text", text: " " }]);
      content.push([{ tag: "text", text: `${this.t("msg_duration")}: ${durationText}` }]);
    }

    // Empty title so Feishu renders no header line.
    return { zh_cn: { title: "", content } };
  }

  completionCard(summary, durationText, sessionTitle, hasImages, imageSegments) {
    const elements = [];

    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: `**${this.t("msg_completed")}**` },
    });

    if (durationText) {
      elements.push({
        tag: "div",
        text: { tag: "lark_md", content: `**${this.t("msg_duration")}:** ${durationText}` },
      });
    }

    if (hasImages && (!imageSegments || imageSegments.length === 0)) {
      elements.push({
        tag: "div",
        text: { tag: "lark_md", content: `📎 ${this.t("msg_task_result")}` },
      });
    }

    elements.push({
      tag: "note",
      elements: [
        { tag: "plain_text", content: `✅ ${this.t("msg_completed")} · ${new Date().toLocaleTimeString()}` },
      ],
    });

    return { config: { wide_screen_mode: true }, elements };
  }

  failureCard(errorMsg, sessionTitle) {
    return {
      config: { wide_screen_mode: true },
      header: {
        template: CARD_TEMPLATE.RED,
        title: { content: `❌ ${this.t("msg_failed")}`, tag: "plain_text" },
      },
      elements: [
        {
          tag: "div",
          text: { tag: "lark_md", content: errorMsg || this.t("msg_error_generic") },
        },
      ],
    };
  }

  // --- DM routing / guidance ---

  groupCreatedCard(chatId, sessionTitle) {
    const cleanChatId = String(chatId || "").trim();
    const directLink = cleanChatId
      ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(cleanChatId)}`
      : "";
    const elements = [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content: `**${sessionTitle || "Codex Session"}**\n${this.t("msg_group_created_desc")}`,
        },
      },
    ];
    if (directLink) {
      elements.push({
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { content: this.t("btn_open_group"), tag: "plain_text" },
            type: "primary",
            url: directLink,
          },
        ],
      });
    }
    return {
      config: { wide_screen_mode: true },
      header: {
        template: CARD_TEMPLATE.BLUE,
        title: { content: `🔔 ${this.t("msg_group_created")}`, tag: "plain_text" },
      },
      elements,
    };
  }

  sessionsListCard(sessions) {
    if (!sessions || sessions.length === 0) {
      return {
        config: { wide_screen_mode: true },
        header: {
          template: CARD_TEMPLATE.PURPLE,
          title: { content: this.t("msg_recent_sessions"), tag: "plain_text" },
        },
        elements: [
          { tag: "div", text: { tag: "lark_md", content: this.t("msg_no_active_sessions_new") } },
        ],
      };
    }

    const elements = [];
    for (const s of sessions.slice(0, 10)) {
      const title = s.title || "Session";
      const project = s.projectName || "";
      const cwd = s.cwd || "";
      const chatId = String(s.chatId || "").trim();
      const directLink = chatId
        ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
        : "";

      let line;
      if (project && cwd) line = `**${project} - ${title}**\n📁 \`${cwd}\``;
      else if (project) line = `**${project} - ${title}**`;
      else if (cwd) line = `**${title}**\n📁 \`${cwd}\``;
      else line = `**${title}**`;

      elements.push({ tag: "div", text: { tag: "lark_md", content: line } });
      if (directLink) {
        elements.push({
          tag: "action",
          actions: [
            {
              tag: "button",
              text: { tag: "plain_text", content: this.t("btn_open_group") },
              type: "primary",
              url: directLink,
            },
          ],
        });
      }
    }

    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: this.t("msg_new_conversation_hint") }],
    });

    return {
      config: { wide_screen_mode: true },
      header: {
        template: CARD_TEMPLATE.PURPLE,
        title: { content: this.t("msg_recent_sessions"), tag: "plain_text" },
      },
      elements,
    };
  }

  workspaceCard(workspace) {
    return {
      config: { wide_screen_mode: true },
      header: {
        template: CARD_TEMPLATE.BLUE,
        title: { content: `📁 ${workspace.name || "Workspace"}`, tag: "plain_text" },
      },
      elements: [
        {
          tag: "div",
          text: {
            tag: "lark_md",
            content: `**${workspace.name || "Workspace"}**\n\`${workspace.path || ""}\`\n\n${this.t("msg_reply_to_create")}`,
          },
        },
      ],
    };
  }

  welcomeCard() {
    return {
      config: { wide_screen_mode: true },
      header: {
        template: CARD_TEMPLATE.BLUE,
        title: { content: this.t("msg_welcome"), tag: "plain_text" },
      },
      elements: [
        { tag: "div", text: { tag: "lark_md", content: this.t("msg_input_swallowed") } },
      ],
    };
  }

  // --- Helpers ---

  _splitTextByImages(text, imageSegments) {
    const result = [];
    let remaining = text;
    for (const seg of imageSegments) {
      if (!seg.match || !remaining.includes(seg.match)) continue;
      const idx = remaining.indexOf(seg.match);
      if (idx > 0) {
        const before = remaining.slice(0, idx).trim();
        if (before) result.push({ type: "text", content: before });
      }
      result.push({ type: "image", imageKey: seg.imageKey, alt: seg.alt });
      remaining = remaining.slice(idx + seg.match.length);
    }
    if (remaining.trim()) result.push({ type: "text", content: remaining.trim() });
    return result;
  }

  _markdownToPostLines(markdown) {
    const text = String(markdown || "").replace(/\r\n/g, "\n");
    const lines = [];
    let inCode = false;
    for (const raw of text.split("\n")) {
      let line = raw;
      if (/^\s*```/.test(line)) {
        inCode = !inCode;
        continue;
      }
      if (!line.trim()) {
        lines.push([{ tag: "text", text: " " }]);
        continue;
      }
      if (inCode) {
        lines.push([{ tag: "text", text: line }]);
        continue;
      }

      const header = line.match(/^\s{0,3}#{1,6}\s+(.+)$/);
      if (header) line = header[1];
      line = line.replace(/^\s*>\s?/, "");
      line = line.replace(/^\s*[-*+]\s+/, "- ");
      line = line.replace(/^\s*\d+\.\s+/, (m) => m.trim() + " ");

      lines.push(this._inlineMarkdownToPost(line));
    }
    return lines;
  }

  _inlineMarkdownToPost(line) {
    const items = [];
    const rx = /(\*\*([^*]+)\*\*)|(`([^`]+)`)|(\[([^\]]+)\]\((https?:\/\/[^)]+)\))/g;
    let last = 0;
    let m;
    while ((m = rx.exec(line)) !== null) {
      if (m.index > last) items.push({ tag: "text", text: line.slice(last, m.index) });
      if (m[2]) items.push({ tag: "text", text: m[2], style: ["bold"] });
      else if (m[4]) items.push({ tag: "text", text: m[4] });
      else if (m[6] && m[7]) items.push({ tag: "a", text: m[6], href: m[7] });
      last = rx.lastIndex;
    }
    if (last < line.length) items.push({ tag: "text", text: line.slice(last) });
    return items.length ? items : [{ tag: "text", text: line }];
  }

  _statusText(status) {
    const map = {
      running: this.t("msg_running"),
      thinking: this.t("msg_thinking"),
      executing: this.t("msg_executing"),
    };
    return map[status] || this.t("msg_running");
  }

  /** Live activity phase word for the footer indicator. */
  _phaseText(phase) {
    const map = {
      thinking: this.t("msg_thinking"),
      executing: this.t("msg_executing"),
      running: this.t("msg_running"),
    };
    return map[phase] || this.t("msg_thinking");
  }
}

module.exports = { CardBuilder };
