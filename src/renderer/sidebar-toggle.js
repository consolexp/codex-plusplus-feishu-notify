/**
 * Sidebar toggle: adds a quick on/off switch to Codex's sidebar.
 * Mounts inline right after the Settings button using the inline-row
 * wrapper approach from the reference project.
 */

const IPC = require("../shared/ipc-channels");

const NODE_KEY = "__feishuNotifySidebarToggle";
const SIDEBAR_TOGGLE_ROW = "__feishuNotifySidebarToggleRow";
const SIDEBAR_TOGGLE_CONTAINER = "__feishuNotifySidebarToggleContainer";
const MOUNT_RETRY_MS = 60000;
const MOUNT_THROTTLE_MS = 250;

class SidebarToggle {
  constructor(api, t) {
    this.api = api;
    this.t = t;
    this.enabled = false;
    this._disposed = false;
    this._mounted = null;
    this._mountRetryTimer = null;
    this._mountThrottleTimer = null;
    this._observer = null;
  }

  async init() {
    try {
      const state = await this.api.ipc.invoke(IPC.STATE_GET);
      this.enabled = state?.enabled || false;
    } catch {}

    this.api.ipc.on(IPC.STATE_CHANGED, (state) => {
      this.enabled = state.enabled;
      if (this._mounted) this._paint(this._mounted, this.enabled);
      this._scheduleMount();
    });

    this._startObserver();
    this._mount();
    this._startRetryTimer();

    window.addEventListener("focus", () => this._scheduleMount());
    document.addEventListener("visibilitychange", () => this._scheduleMount());
  }

  // ---- Observer ----

  _startObserver() {
    if (!document.body) {
      setTimeout(() => this._startObserver(), 200);
      return;
    }
    this._observer = new MutationObserver((mutations) => {
      if (!this._mutationCouldAffectMount(mutations)) return;
      this._scheduleMount();
    });
    this._observer.observe(document.body, { childList: true, subtree: true });
  }

  _mutationCouldAffectMount(mutations) {
    if (!Array.isArray(mutations) || mutations.length === 0) {
      return !this._hasConnectedMount();
    }
    if (!this._hasConnectedMount()) return true;
    for (const m of mutations) {
      for (const node of m.addedNodes || []) {
        if (this._nodeCouldAffectMount(node)) return true;
      }
      for (const node of m.removedNodes || []) {
        if (node === this._mounted?.container || node === this._mounted?.anchor) return true;
        if (this._nodeCouldAffectMount(node)) return true;
      }
    }
    return false;
  }

  _nodeCouldAffectMount(node) {
    if (!(node instanceof HTMLElement)) return false;
    if (node.querySelector?.("button, a, [role='button'], [aria-label]")) return true;
    return this._isSettingsControl(node);
  }

  _hasConnectedMount() {
    return Boolean(
      this._mounted?.container?.isConnected &&
      this._mounted?.anchor?.isConnected,
    );
  }

  // ---- Mount scheduling ----

  _scheduleMount() {
    if (this._disposed || this._mountThrottleTimer) return;
    this._mountThrottleTimer = setTimeout(() => {
      this._mountThrottleTimer = null;
      this._mount();
    }, MOUNT_THROTTLE_MS);
  }

  _startRetryTimer() {
    this._mountRetryTimer = setInterval(() => {
      if (!this._hasConnectedMount()) this._mount();
    }, MOUNT_RETRY_MS);
  }

  // ---- DOM targeting ----

  _findSettingsFooterTarget() {
    const controls = Array.from(
      document.querySelectorAll("button, a, [role='button'], [aria-label]"),
    );
    const settingsControls = controls.filter((ctrl) => this._isSettingsControl(ctrl));
    if (settingsControls.length === 0) return null;

    const ranked = settingsControls
      .map((control) => {
        const footerRow = this._findSidebarFooterRow(control);
        const group = footerRow || this._findControlButtonGroup(control);
        return group
          ? {
              control,
              group,
              placement: footerRow ? "footer-row" : "inline-row",
              score: this._scoreFooterGroup(group),
            }
          : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score);

    const best = ranked[0];
    if (!best) return null;
    return {
      anchor: best.group,
      control: best.control,
      insertAfter: this._directChildOf(best.control, best.group),
      placement: best.placement,
    };
  }

  _isSettingsControl(control) {
    if (!(control instanceof HTMLElement)) return false;
    if (!control.isConnected || !this._isVisible(control)) return false;

    const label = [
      control.getAttribute("aria-label"),
      control.getAttribute("title"),
      control.textContent,
    ]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();

    const rect = control.getBoundingClientRect();
    if (rect.width < 18 || rect.height < 18) return false;
    if (rect.left > Math.max(420, window.innerWidth * 0.45)) return false;
    if (rect.top < window.innerHeight * 0.45) return false;

    const isSettings =
      /(^|\s)(settings)(\s|$)/i.test(label) || label.includes("设置");
    if (isSettings) return true;

    // Codex 26.715 moved Settings into the profile menu. Its visible sidebar
    // control is now the wide menu trigger in the footer, independent of locale.
    return (
      control.getAttribute("aria-haspopup") === "menu" &&
      rect.width >= 64 &&
      Boolean(this._findSidebarFooterRow(control))
    );
  }

  _findSidebarFooterRow(control) {
    let node = control.parentElement;
    for (let depth = 0; node && node !== document.body && depth < 5; depth += 1) {
      if (!(node instanceof HTMLElement)) break;
      const rect = node.getBoundingClientRect();
      const className = String(node.className || "");
      const isFooterRow =
        rect.width >= 120 &&
        rect.width < 420 &&
        rect.height >= 24 &&
        rect.height < 72 &&
        rect.left < Math.max(420, window.innerWidth * 0.45) &&
        rect.top > window.innerHeight * 0.45 &&
        /(^|\s)h-toolbar(\s|$)/.test(className) &&
        /(^|\s)items-center(\s|$)/.test(className);
      if (isFooterRow) return node;
      node = node.parentElement;
    }
    return null;
  }

  _findControlButtonGroup(control) {
    let node = control.parentElement;
    while (node && node !== document.body) {
      if (!(node instanceof HTMLElement)) break;
      if (node.dataset?.[SIDEBAR_TOGGLE_ROW] === "true") {
        node = node.parentElement;
        continue;
      }
      const rect = node.getBoundingClientRect();
      const controlCount = Array.from(node.querySelectorAll("button, a, [role='button']"))
        .filter((item) => !item.closest(`[data-${SIDEBAR_TOGGLE_CONTAINER}="true"]`)).length;
      const className = String(node.className || "");
      const looksLikeFooterGroup =
        controlCount >= 1 &&
        controlCount <= 5 &&
        rect.width > 48 &&
        rect.width < 420 &&
        rect.height >= 24 &&
        rect.height < 96 &&
        /flex|items-center|gap/.test(className);
      if (looksLikeFooterGroup) return node;
      node = node.parentElement;
    }
    return null;
  }

  _scoreFooterGroup(group) {
    const rect = group.getBoundingClientRect();
    let score = 0;
    score += Math.max(0, rect.top);
    if (rect.left < 360) score += 500;
    if (rect.top > window.innerHeight * 0.65) score += 500;
    if (/flex/.test(String(group.className || ""))) score += 50;
    return score;
  }

  _directChildOf(descendant, ancestor) {
    let node = descendant;
    while (node?.parentElement && node.parentElement !== ancestor) {
      node = node.parentElement;
    }
    return node?.parentElement === ancestor ? node : descendant;
  }

  _isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0;
  }

  // ---- Mount ----

  _mount() {
    if (this._disposed) return;
    const target = this._findSettingsFooterTarget();
    if (!target?.anchor) {
      this._removeMounted();
      return;
    }

    const { anchor, control, insertAfter, placement } = target;

    // Already mounted in the correct spot
    if (
      this._mounted?.anchor === anchor &&
      this._mounted?.control === control &&
      this._mounted?.placement === placement &&
      this._mounted.container.isConnected
    ) {
      this._paint(this._mounted, this.enabled);
      return;
    }

    this._removeMounted();

    const toggle = this._createToggleElement();
    this._mounted = { anchor, control, placement, ...toggle };
    anchor[NODE_KEY] = this._mounted;

    if (placement === "inline-row") {
      this._mountInlineRow(this._mounted, insertAfter);
    } else if (insertAfter?.parentElement === anchor) {
      anchor.insertBefore(toggle.container, insertAfter.nextSibling);
    } else {
      anchor.appendChild(toggle.container);
    }

    toggle.button.addEventListener("click", () => {
      if (this._disposed || toggle.button.disabled) return;
      this._toggle();
    });

    this._paint(this._mounted, this.enabled);
  }

  _mountInlineRow(toggle, settingsNode) {
    const anchor = toggle.anchor;
    if (!(settingsNode instanceof HTMLElement) || settingsNode.parentElement !== anchor) {
      anchor.appendChild(toggle.container);
      return;
    }

    const anchorStyle = window.getComputedStyle(anchor);
    const useContentsWrapper =
      anchorStyle.display === "flex" &&
      (!anchorStyle.flexDirection || anchorStyle.flexDirection.startsWith("row"));

    const wrapper = document.createElement("div");
    wrapper.dataset[SIDEBAR_TOGGLE_ROW] = "true";

    if (useContentsWrapper) {
      wrapper.className = "contents";
      wrapper.style.display = "contents";
      settingsNode.style.flex = "0 0 auto";
    } else {
      wrapper.className = "flex min-w-0 w-full items-center gap-2";
      wrapper.style.display = "flex";
      wrapper.style.alignItems = "center";
      wrapper.style.gap = "8px";
      wrapper.style.width = "100%";
      wrapper.style.minWidth = "0";
      wrapper.style.maxWidth = "100%";
      wrapper.style.boxSizing = "border-box";
      settingsNode.style.flex = "1 1 0";
      settingsNode.style.maxWidth = "100%";
    }

    // Save original styles for cleanup
    toggle.movedNode = settingsNode;
    toggle.wrapper = wrapper;
    toggle.movedNodeStyle = {
      alignSelf: settingsNode.style.alignSelf,
      flex: settingsNode.style.flex,
      maxWidth: settingsNode.style.maxWidth,
      minWidth: settingsNode.style.minWidth,
      width: settingsNode.style.width,
    };

    settingsNode.style.alignSelf = "center";
    settingsNode.style.minWidth = "0";
    settingsNode.style.width = "auto";
    toggle.container.style.flex = "0 0 auto";
    toggle.container.style.maxWidth = "max-content";

    anchor.insertBefore(wrapper, settingsNode);
    wrapper.appendChild(settingsNode);
    wrapper.appendChild(toggle.container);
  }

  _removeMounted() {
    if (!this._mounted) return;
    try {
      if (this._mounted.anchor?.[NODE_KEY] === this._mounted) {
        delete this._mounted.anchor[NODE_KEY];
      }
    } catch {}
    try {
      this._restoreMovedNode(this._mounted);
    } catch {}
    try { this._mounted.container.remove(); } catch {}
    this._mounted = null;
  }

  _restoreMovedNode(toggle) {
    if (!toggle?.wrapper || !toggle?.movedNode || !(toggle.anchor instanceof HTMLElement)) {
      return;
    }
    const movedNode = toggle.movedNode;
    const style = toggle.movedNodeStyle || {};
    movedNode.style.alignSelf = style.alignSelf || "";
    movedNode.style.flex = style.flex || "";
    movedNode.style.maxWidth = style.maxWidth || "";
    movedNode.style.minWidth = style.minWidth || "";
    movedNode.style.width = style.width || "";
    if (toggle.wrapper.parentElement === toggle.anchor) {
      toggle.anchor.insertBefore(movedNode, toggle.wrapper);
      toggle.wrapper.remove();
    }
  }

  // ---- UI ----

  _createToggleElement() {
    const container = document.createElement("div");
    container.dataset[SIDEBAR_TOGGLE_CONTAINER] = "true";
    container.className =
      "flex h-full shrink-0 items-center gap-2 rounded-lg px-2 text-sm text-token-text-secondary";

    const label = document.createElement("span");
    label.className = "font-medium text-inherit leading-none";
    label.textContent = this.t("sidebar_label");

    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "switch");
    button.className =
      "inline-flex items-center text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-token-focus-border focus-visible:rounded-full cursor-interaction";

    const track = document.createElement("span");
    track.className =
      "relative inline-flex h-5 w-8 shrink-0 items-center rounded-full transition-colors duration-200 ease-out";

    const thumb = document.createElement("span");
    thumb.className =
      "h-4 w-4 rounded-full border border-[color:var(--gray-0)] bg-[color:var(--gray-0)] shadow-sm transition-transform duration-200 ease-out";

    track.appendChild(thumb);
    button.appendChild(track);
    container.append(label, button);

    return { container, button, track, thumb };
  }

  _paint(mounted, enabled) {
    if (!mounted) return;
    const state = enabled ? "checked" : "unchecked";
    mounted.button.setAttribute("aria-checked", String(enabled));
    mounted.button.setAttribute("aria-label", enabled
      ? this.t("sidebar_toggle_on")
      : this.t("sidebar_toggle_off"));
    mounted.button.dataset.state = state;
    mounted.track.dataset.state = state;
    mounted.thumb.dataset.state = state;

    mounted.track.className = [
      "relative inline-flex h-5 w-8 shrink-0 items-center rounded-full transition-colors duration-200 ease-out",
      enabled ? "bg-token-charts-blue" : "bg-token-foreground/10",
    ].join(" ");
    mounted.thumb.style.transform = enabled ? "translateX(14px)" : "translateX(2px)";
  }

  // ---- Toggle action ----

  async _toggle() {
    const button = this._mounted?.button;
    if (button) button.disabled = true;

    try {
      const result = await this.api.ipc.invoke(IPC.TOGGLE);
      this.enabled = result.enabled;
      if (this._mounted) this._paint(this._mounted, this.enabled);
    } catch {}

    if (button) button.disabled = false;
  }

  // ---- Cleanup ----

  destroy() {
    this._disposed = true;
    if (this._observer) {
      this._observer.disconnect();
      this._observer = null;
    }
    if (this._mountThrottleTimer) {
      clearTimeout(this._mountThrottleTimer);
      this._mountThrottleTimer = null;
    }
    if (this._mountRetryTimer) {
      clearInterval(this._mountRetryTimer);
      this._mountRetryTimer = null;
    }
    window.removeEventListener("focus", this._scheduleMount);
    document.removeEventListener("visibilitychange", this._scheduleMount);
    this._removeMounted();
  }
}

module.exports = { SidebarToggle };
