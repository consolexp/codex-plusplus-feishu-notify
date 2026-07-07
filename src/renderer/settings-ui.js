/**
 * Settings page for Feishu Notify.
 * Vanilla DOM + Codex Tailwind tokens. Sections:
 *   General (enable + test connection), Feishu config, Appearance (avatars),
 *   Display counts, Debug logging, API usage stats, Help.
 */

const IPC = require("../shared/ipc-channels");
const { FEISHU_CONSOLE_URL } = require("../shared/constants");

class SettingsUI {
  constructor(api, t) {
    this.api = api;
    this.t = t;
    this.config = null;
    this.state = null;
  }

  async register() {
    this.config = await this.api.ipc.invoke(IPC.CONFIG_GET);
    this.state = await this.api.ipc.invoke(IPC.STATE_GET);

    this.api.ipc.on(IPC.CONFIG_CHANGED, (config) => {
      this.config = config;
      this._refresh();
    });
    this.api.ipc.on(IPC.STATE_CHANGED, (state) => {
      this.state = state;
      this._refresh();
    });
    this.api.ipc.on(IPC.API_STATS_UPDATED, () => this._loadApiStats());

    this.api.settings.registerPage({
      id: "main",
      title: this.t("settings_title"),
      description: this.t("settings_subtitle"),
      render: (root) => this._render(root),
    });
  }

  _render(root) {
    root.innerHTML = "";
    this._root = root;
    this._general(root);
    this._feishuConfig(root);
    this._appearance(root);
    this._display(root);
    this._debug(root);
    this._apiUsage(root);
    this._help(root);
  }

  _general(root) {
    const { titleRow, card } = this._section(this.t("general"), this.t("general_subtitle"));
    root.appendChild(titleRow);

    const toggleRow = this._row(this.t("enable_plugin"), this.t("enable_plugin_desc"));
    const toggle = this._toggle(this.config.enabled, async () => {
      this.state = await this.api.ipc.invoke(IPC.TOGGLE);
      this._refresh();
    });
    toggleRow.appendChild(toggle);
    card.appendChild(toggleRow);

    const statusRow = this._row(
      this.t("test_connection"),
      this.state?.connected ? this.t("status_connected") : this.t("status_disconnected")
    );
    const testBtn = this._button(this.t("test_connection"), async () => {
      testBtn.textContent = this.t("testing");
      testBtn.disabled = true;
      const result = await this.api.ipc.invoke(IPC.FEISHU_TEST);
      testBtn.textContent = result.success ? this.t("test_success") : this.t("test_failed");
      testBtn.disabled = false;
    });
    statusRow.appendChild(testBtn);
    card.appendChild(statusRow);

    root.appendChild(card);
  }

  _feishuConfig(root) {
    const { titleRow, card } = this._section(this.t("feishu_config"), this.t("feishu_config_desc"));
    root.appendChild(titleRow);
    card.appendChild(this._inputRow(this.t("app_id"), this.config.appId, (v) => this.api.ipc.invoke(IPC.CONFIG_SET, "appId", v)));
    card.appendChild(this._inputRow(this.t("app_secret"), this.config.appSecret, (v) => this.api.ipc.invoke(IPC.CONFIG_SET, "appSecret", v), true));
    card.appendChild(this._inputRow(this.t("open_id"), this.config.openId, (v) => this.api.ipc.invoke(IPC.CONFIG_SET, "openId", v), false, this.t("open_id_desc")));
    root.appendChild(card);
  }

  _appearance(root) {
    const { titleRow, card } = this._section(this.t("appearance"), this.t("appearance_desc"));
    root.appendChild(titleRow);
    const pnRow = this._row(this.t("show_project_name"), this.t("show_project_name_desc"));
    pnRow.appendChild(this._toggle(this.config.showProjectName, (on) => this.api.ipc.invoke(IPC.CONFIG_SET, "showProjectName", on)));
    card.appendChild(pnRow);
    card.appendChild(this._avatarRow(this.t("running_avatar"), "running"));
    card.appendChild(this._avatarRow(this.t("done_avatar"), "complete"));
    root.appendChild(card);
  }

  _display(root) {
    const { titleRow, card } = this._section(this.t("display_settings"), this.t("display_settings_desc"));
    root.appendChild(titleRow);
    card.appendChild(this._numberRow(this.t("recent_sessions_count"), this.config.recentSessionsCount, (v) => this.api.ipc.invoke(IPC.CONFIG_SET, "recentSessionsCount", v)));
    card.appendChild(this._numberRow(this.t("recent_workspaces_count"), this.config.recentWorkspacesCount, (v) => this.api.ipc.invoke(IPC.CONFIG_SET, "recentWorkspacesCount", v)));
    root.appendChild(card);
  }

  _debug(root) {
    const { titleRow, card } = this._section(this.t("debug_settings"), this.t("debug_settings_desc"));
    root.appendChild(titleRow);
    const row = this._row(this.t("debug_log_enabled"), this.t("debug_log_enabled_desc"));
    row.appendChild(this._toggle(!!this.config.debugLog, (on) => this.api.ipc.invoke(IPC.CONFIG_SET, "debugLog", on)));
    card.appendChild(row);
    root.appendChild(card);
  }

  _apiUsage(root) {
    const { titleRow, card } = this._section(this.t("api_usage"), this.t("api_usage_desc"));
    root.appendChild(titleRow);

    this._apiCountRow = this._row(this.t("api_usage_count"), "—");
    card.appendChild(this._apiCountRow);

    this._apiDailyTitle = document.createElement("div");
    this._apiDailyTitle.className = "text-token-text-secondary text-xs font-medium px-3 pt-3 pb-1";
    this._apiDailyTitle.textContent = this.t("api_usage_daily");
    card.appendChild(this._apiDailyTitle);

    this._apiDailyContainer = document.createElement("div");
    card.appendChild(this._apiDailyContainer);

    this._loadApiStats();

    const resetRow = this._row("");
    const resetBtn = this._dangerPill(this.t("api_usage_reset"), async () => {
      await this.api.ipc.invoke(IPC.API_STATS_RESET);
      this._loadApiStats();
    });
    resetRow.appendChild(resetBtn);
    card.appendChild(resetRow);

    root.appendChild(card);
  }

  async _loadApiStats() {
    const stats = await this.api.ipc.invoke(IPC.API_STATS_GET);
    if (this._apiCountRow) {
      const valueEl = this._apiCountRow.querySelector('[class*="text-token-text-secondary"]');
      if (valueEl) valueEl.textContent = `${stats.count}`;
    }
    if (this._apiDailyContainer) this._renderDaily(this._apiDailyContainer, stats.daily || {});
  }

  _renderDaily(container, daily) {
    container.innerHTML = "";
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    for (let i = 0; i < 7; i++) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().slice(0, 10);
      const count = daily[dateStr] || 0;
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      const label = dateStr === todayStr ? `${m}-${day} *` : `${m}-${day}`;
      const row = document.createElement("div");
      row.className = "flex items-center justify-between px-3 py-1";
      const labelEl = document.createElement("span");
      labelEl.className = "text-token-text-secondary text-xs";
      labelEl.textContent = label;
      const countEl = document.createElement("span");
      countEl.className = "text-token-text-secondary text-xs tabular-nums";
      countEl.textContent = `${count}`;
      row.append(labelEl, countEl);
      container.appendChild(row);
    }
  }

  _help(root) {
    const { titleRow, card } = this._section(this.t("help"), this.t("help_desc"));
    root.appendChild(titleRow);

    let open = false;
    const headerRow = this._row(this.t("help"), this.t("help_desc"));
    const toggleBtn = this._linkButton(this.t("help_show"), () => {
      open = !open;
      toggleBtn.textContent = open ? this.t("help_hide") : this.t("help_show");
      body.style.display = open ? "" : "none";
    });
    headerRow.appendChild(toggleBtn);
    card.appendChild(headerRow);

    const body = document.createElement("div");
    body.style.display = "none";

    const permRow = this._row(this.t("help_permissions"));
    const permContent = document.createElement("div");
    permContent.className = "text-token-text-secondary text-sm whitespace-pre-line py-2";
    permContent.textContent = this.t("help_permissions_content");
    permRow.querySelector(".flex.min-w-0.flex-col").appendChild(permContent);
    body.appendChild(permRow);

    const eventRow = this._row(this.t("help_events"));
    const eventContent = document.createElement("div");
    eventContent.className = "text-token-text-secondary text-sm whitespace-pre-line py-2";
    eventContent.textContent = this.t("help_events_content");
    eventRow.querySelector(".flex.min-w-0.flex-col").appendChild(eventContent);
    body.appendChild(eventRow);

    const linkRow = this._row("");
    linkRow.appendChild(this._linkButton(this.t("help_open_console"), () => window.open(FEISHU_CONSOLE_URL, "_blank")));
    body.appendChild(linkRow);

    card.appendChild(body);
    root.appendChild(card);
  }

  // --- Avatar row ---

  _avatarRow(label, type) {
    const row = document.createElement("div");
    row.className = "flex items-center gap-4 p-3";

    const previewImg = document.createElement("img");
    previewImg.className = "shrink-0 rounded-full border border-token-border shadow-sm";
    previewImg.style.width = "48px";
    previewImg.style.height = "48px";
    previewImg.style.objectFit = "contain";
    previewImg.style.backgroundColor = "var(--color-token-bg-fog, #f0f0f0)";
    previewImg.alt = label;
    row.appendChild(previewImg);

    const left = document.createElement("div");
    left.className = "flex min-w-0 flex-1 flex-col gap-1";
    const labelEl = document.createElement("div");
    labelEl.className = "min-w-0 text-sm text-token-text-primary";
    labelEl.textContent = label;
    left.appendChild(labelEl);
    const statusEl = document.createElement("div");
    statusEl.className = "text-token-text-secondary min-w-0 text-sm";
    statusEl.textContent = this.t("using_default");
    left.appendChild(statusEl);
    row.appendChild(left);

    this._loadAvatarPreview(type, previewImg, statusEl);

    const btns = document.createElement("div");
    btns.className = "flex items-center gap-2";
    btns.appendChild(this._linkButton(this.t("upload_avatar"), () => this._uploadAvatar(type, statusEl, previewImg)));
    btns.appendChild(this._linkButton(this.t("reset_avatar"), async () => {
      statusEl.textContent = this.t("uploading");
      await this.api.ipc.invoke(IPC.AVATAR_RESET, type);
      await this._loadAvatarPreview(type, previewImg, statusEl);
    }));
    row.appendChild(btns);
    return row;
  }

  async _loadAvatarPreview(type, imgEl, statusEl) {
    try {
      const result = await this.api.ipc.invoke(IPC.AVATAR_GET_PREVIEW, type);
      if (result && (result.dataUrl || result.dataBase64)) {
        imgEl.src = result.dataUrl || `data:${result.mimeType || "image/png"};base64,${result.dataBase64}`;
        imgEl.style.display = "";
        const isCustom = result.name && result.name.startsWith("avatar-");
        if (statusEl) statusEl.textContent = isCustom ? this.t("using_custom") : this.t("using_default");
      } else {
        imgEl.style.display = "none";
        if (statusEl) statusEl.textContent = this.t("using_default");
      }
    } catch {
      imgEl.style.display = "none";
    }
  }

  _uploadAvatar(type, statusEl, previewImg) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp";
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return;
      if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
        statusEl.textContent = this.t("format_error");
        return;
      }
      statusEl.textContent = this.t("uploading");
      try {
        const reader = new FileReader();
        reader.onload = async () => {
          const base64 = reader.result.split(",")[1];
          const result = await this.api.ipc.invoke(IPC.AVATAR_UPLOAD, type, base64, file.type);
          if (result.success) {
            await this._loadAvatarPreview(type, previewImg, statusEl);
          } else {
            const map = { format: this.t("format_error"), size: this.t("size_error") };
            statusEl.textContent = map[result.error] || this.t("read_error");
          }
        };
        reader.onerror = () => (statusEl.textContent = this.t("read_error"));
        reader.readAsDataURL(file);
      } catch {
        statusEl.textContent = this.t("read_error");
      }
    };
    input.click();
  }

  // --- Component helpers ---

  _section(title, subtitle) {
    const titleRow = document.createElement("div");
    titleRow.className = "flex h-toolbar items-center justify-between gap-2 px-0 py-0 mt-4";
    const inner = document.createElement("div");
    inner.className = "flex min-w-0 flex-1 flex-col gap-1";
    const tt = document.createElement("div");
    tt.className = "text-base font-medium text-token-text-primary";
    tt.textContent = title;
    inner.appendChild(tt);
    if (subtitle) {
      const sub = document.createElement("div");
      sub.className = "text-token-text-secondary text-sm";
      sub.textContent = subtitle;
      inner.appendChild(sub);
    }
    titleRow.appendChild(inner);

    const card = document.createElement("div");
    card.className = "border-token-border flex flex-col divide-y-[0.5px] divide-token-border rounded-lg border mt-2";
    card.style.backgroundColor = "var(--color-background-panel, var(--color-token-bg-fog))";
    return { titleRow, card };
  }

  _row(label, value) {
    const row = document.createElement("div");
    row.className = "flex items-center justify-between gap-4 p-3";
    const left = document.createElement("div");
    left.className = "flex min-w-0 flex-col gap-1";
    if (label) {
      const labelEl = document.createElement("div");
      labelEl.className = "min-w-0 text-sm text-token-text-primary";
      labelEl.textContent = label;
      left.appendChild(labelEl);
    }
    if (value !== undefined && value !== null) {
      const valueEl = document.createElement("div");
      valueEl.className = "text-token-text-secondary min-w-0 text-sm";
      valueEl.textContent = value;
      left.appendChild(valueEl);
    }
    row.appendChild(left);
    return row;
  }

  _inputRow(label, value, onChange, isPassword, desc) {
    const row = this._row(label, desc);
    const input = document.createElement("input");
    input.type = isPassword ? "password" : "text";
    input.value = value || "";
    input.className = "border-token-border bg-token-foreground/5 h-8 w-[240px] rounded-md border px-2 text-sm text-token-text-primary";
    input.placeholder = label;
    let timer;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => onChange(input.value), 500);
    });
    row.appendChild(input);
    return row;
  }

  _numberRow(label, value, onChange) {
    const row = this._row(label);
    const input = document.createElement("input");
    input.type = "number";
    input.min = "1";
    input.max = "20";
    input.value = value || 5;
    input.className = "border-token-border bg-token-foreground/5 h-8 w-[80px] rounded-md border px-2 text-sm text-token-text-primary";
    input.addEventListener("change", () => onChange(parseInt(input.value) || 5));
    row.appendChild(input);
    return row;
  }

  _toggle(initial, onChange) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "switch");
    const pill = document.createElement("span");
    const knob = document.createElement("span");
    knob.className = "rounded-full border border-[color:var(--gray-0)] bg-[color:var(--gray-0)] shadow-sm transition-transform duration-200 ease-out h-4 w-4";
    pill.appendChild(knob);
    const apply = (on) => {
      btn.setAttribute("aria-checked", String(on));
      btn.className = "inline-flex items-center text-sm focus-visible:outline-none cursor-interaction";
      pill.className =
        "relative inline-flex shrink-0 items-center rounded-full transition-colors duration-200 ease-out h-5 w-8 " +
        (on ? "bg-token-charts-blue" : "bg-token-foreground/20");
      knob.style.transform = on ? "translateX(14px)" : "translateX(2px)";
    };
    apply(initial);
    btn.appendChild(pill);
    btn.addEventListener("click", async () => {
      const next = btn.getAttribute("aria-checked") !== "true";
      apply(next);
      await onChange?.(next);
    });
    return btn;
  }

  _button(text, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "h-8 rounded-md px-3 text-sm font-medium bg-token-foreground/5 text-token-text-primary hover:bg-token-foreground/10 cursor-interaction";
    btn.textContent = text;
    btn.addEventListener("click", onClick);
    return btn;
  }

  _linkButton(text, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "inline-flex items-center gap-1 text-sm text-token-text-link-foreground hover:underline cursor-interaction";
    btn.textContent = text;
    btn.addEventListener("click", onClick);
    return btn;
  }

  _dangerPill(text, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rounded-full px-2 py-0.5 text-sm bg-token-charts-red/10 text-token-charts-red hover:bg-token-charts-red/20 cursor-interaction";
    btn.textContent = text;
    btn.addEventListener("click", onClick);
    return btn;
  }

  _refresh() {
    if (this._root) this._render(this._root);
  }
}

module.exports = { SettingsUI };
