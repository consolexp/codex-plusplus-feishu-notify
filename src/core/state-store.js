/**
 * Persistent state store.
 *
 * Backed by api.storage plus direct JSON files for the data that must survive
 * plugin hot-reload reliably (api.storage has proven unreliable in the main
 * process). Files live under tweak-data/<id>/.
 *
 * Holds: config, session<->chat map, workspace list, API quota stats,
 * avatars, active running cards, pending images/inputs, workspace routing map.
 */

const fs = require("fs");
const path = require("path");
const { DEFAULT_CONFIG, STATE_KEYS } = require("../shared/constants");

// Map internal config keys <-> persisted field names (kept human-readable in
// state.json so the file is easy to inspect).
const FIELD_MAP = {
  openId: "targetOpenId",
  showProjectName: "showProjectNameInGroupTitle",
  recentSessionsCount: "recentConversationLimit",
  recentWorkspacesCount: "recentWorkspaceLimit",
  debugLog: "debugLoggingEnabled",
  language: "localeOverride",
};
const REVERSE_FIELD_MAP = Object.fromEntries(Object.entries(FIELD_MAP).map(([k, v]) => [v, k]));

function toInternalConfig(external) {
  const result = { ...DEFAULT_CONFIG };
  if (!external || typeof external !== "object") return result;
  for (const [extKey, value] of Object.entries(external)) {
    const intKey = REVERSE_FIELD_MAP[extKey] || extKey;
    if (intKey in DEFAULT_CONFIG || intKey === extKey) result[intKey] = value;
  }
  return result;
}

function toExternalConfig(internal) {
  const result = {};
  for (const [intKey, value] of Object.entries(internal)) {
    result[FIELD_MAP[intKey] || intKey] = value;
  }
  return result;
}

class StateStore {
  constructor(api, dataDir) {
    this.api = api;
    this.dataDir = dataDir;
    this.config = { ...DEFAULT_CONFIG };
    this.state = {};
    this._files = {
      sessionMap: path.join(dataDir, "session-map.json"),
      activeCards: path.join(dataDir, "active-cards.json"),
      workspaceMsgMap: path.join(dataDir, "workspace-msg-map.json"),
      avatars: path.join(dataDir, "avatars.json"),
      sentQuestions: path.join(dataDir, "sent-questions.json"),
    };
    this._sessionMapWriteQueue = Promise.resolve();
  }

  async load() {
    let settings = null;
    try {
      settings = await this.api.storage.get("settings", null);
    } catch {
      /* ignore */
    }

    // Fallback / enrichment from state.json.
    if (!settings) {
      try {
        const stateFile = path.join(this.dataDir, "state.json");
        if (fs.existsSync(stateFile)) {
          const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
          settings = parsed?.settings || null;
        }
      } catch {
        /* ignore */
      }
    }

    if (settings && typeof settings === "object") this.config = toInternalConfig(settings);
    for (const [k, v] of Object.entries(DEFAULT_CONFIG)) {
      if (this.config[k] === undefined) this.config[k] = v;
    }

    this.state[STATE_KEYS.SESSION_MAP] = this._loadFile("sessionMap") || (await this._get("sessionMap", {}));
    this.state[STATE_KEYS.WORKSPACE_LIST] = await this._get("workspaceList", []);
    this.state[STATE_KEYS.API_STATS] =
      (await this._get("apiStats", null)) || { count: 0, resetDate: new Date().toISOString().slice(0, 7), daily: {} };
    this.state[STATE_KEYS.ACTIVE_CARDS] = this._loadFile("activeCards") || (await this._get("activeCards", {}));
    this.state[STATE_KEYS.AVATARS] = this._loadFile("avatars") || (await this._get("avatars", { running: null, complete: null }));
    this.state[STATE_KEYS.PENDING_IMAGES] = await this._get("pendingImages", {});
    this.state[STATE_KEYS.PENDING_INPUTS] = await this._get("pendingInputs", {});
    this.state[STATE_KEYS.WORKSPACE_MSG_MAP] = this._loadFile("workspaceMsgMap") || (await this._get("workspaceMsgMap", {}));
    this.state.sentQuestions = this._loadFile("sentQuestions") || (await this._get("sentQuestions", []));
  }

  async _get(key, dflt) {
    try {
      const v = await this.api.storage.get(key, dflt);
      return v === undefined || v === null ? dflt : v;
    } catch {
      return dflt;
    }
  }

  _loadFile(name) {
    try {
      const p = this._files[name];
      if (fs.existsSync(p)) {
        const data = JSON.parse(fs.readFileSync(p, "utf8"));
        if (data && typeof data === "object") return data;
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  _saveFile(name, data) {
    try {
      fs.writeFileSync(this._files[name], JSON.stringify(data, null, 2), "utf8");
    } catch {
      /* ignore */
    }
  }

  // --- Config ---

  getConfig() {
    return { ...this.config };
  }

  async setConfig(key, value) {
    this.config[key] = value;
    await this._saveSettings();
  }

  async _saveSettings() {
    try {
      await this.api.storage.set("settings", toExternalConfig(this.config));
    } catch {
      /* ignore */
    }
  }

  // --- Generic state ---

  getState(key) {
    return this.state[key];
  }

  async setState(key, value) {
    this.state[key] = value;
    if (key === STATE_KEYS.WORKSPACE_MSG_MAP) this._saveFile("workspaceMsgMap", value || {});
    if (key === "sentQuestions") this._saveFile("sentQuestions", value || []);
    try {
      await this.api.storage.set(key, value);
    } catch {
      /* ignore */
    }
  }

  // --- Session map ---

  getSessionMap() {
    return this.state[STATE_KEYS.SESSION_MAP] || {};
  }

  getSessionChat(sessionId) {
    return this.getSessionMap()[sessionId];
  }

  async setSessionChat(sessionId, chatInfo) {
    const map = this.getSessionMap();
    map[sessionId] = chatInfo;
    this.state[STATE_KEYS.SESSION_MAP] = map;
    this._sessionMapWriteQueue = this._sessionMapWriteQueue
      .then(async () => {
        const latest = this.getSessionMap();
        this._saveFile("sessionMap", latest);
        try {
          await this.api.storage.set(STATE_KEYS.SESSION_MAP, latest);
        } catch {
          /* ignore */
        }
      })
      .catch(() => {});
    await this._sessionMapWriteQueue;
  }

  // --- Workspaces ---

  getWorkspaces() {
    return this.state[STATE_KEYS.WORKSPACE_LIST] || [];
  }

  async updateWorkspaces(workspaces) {
    const seen = new Set();
    const deduped = [];
    for (const ws of workspaces) {
      if (!ws || !ws.path || seen.has(ws.path)) continue;
      seen.add(ws.path);
      deduped.push(ws);
      if (deduped.length >= 50) break;
    }
    await this.setState(STATE_KEYS.WORKSPACE_LIST, deduped);
  }

  // --- API stats (quota accounting) ---

  getApiStats() {
    const stats = this.state[STATE_KEYS.API_STATS];
    if (!stats) return { count: 0, resetDate: "", daily: {} };
    if (!stats.daily || typeof stats.daily !== "object") stats.daily = {};
    return stats;
  }

  async incrementApiCount(amount = 1) {
    const stats = this.getApiStats();
    const now = new Date();
    const month = now.toISOString().slice(0, 7);
    const today = now.toISOString().slice(0, 10);
    if (stats.resetDate !== month) {
      stats.count = 0;
      stats.resetDate = month;
      stats.daily = {};
    }
    if (!stats.daily) stats.daily = {};
    stats.count += amount;
    stats.daily[today] = (stats.daily[today] || 0) + amount;
    const cutoff = new Date(now.getTime() - 7 * 864e5).toISOString().slice(0, 10);
    for (const d of Object.keys(stats.daily)) if (d < cutoff) delete stats.daily[d];
    await this.setState(STATE_KEYS.API_STATS, stats);
  }

  async resetApiStats() {
    const stats = { count: 0, resetDate: new Date().toISOString().slice(0, 7), daily: {} };
    await this.setState(STATE_KEYS.API_STATS, stats);
    return stats;
  }

  // --- Avatars ---

  async saveAvatars(avatars) {
    this.state[STATE_KEYS.AVATARS] = avatars;
    this._saveFile("avatars", avatars);
    try {
      await this.api.storage.set("avatars", avatars);
    } catch {
      /* ignore */
    }
  }

  // --- Active running cards ---

  async saveActiveCards(cards) {
    this.state[STATE_KEYS.ACTIVE_CARDS] = cards;
    this._saveFile("activeCards", cards);
    try {
      await this.api.storage.set("activeCards", cards);
    } catch {
      /* ignore */
    }
  }

  // --- Pending images (DM image + text flow) ---

  getPendingImages(openId) {
    return (this.state[STATE_KEYS.PENDING_IMAGES] || {})[openId] || [];
  }

  async addPendingImage(openId, imageInfo) {
    const pending = this.state[STATE_KEYS.PENDING_IMAGES] || {};
    if (!pending[openId]) pending[openId] = [];
    pending[openId].push(imageInfo);
    await this.setState(STATE_KEYS.PENDING_IMAGES, pending);
  }

  async clearPendingImages(openId) {
    const pending = this.state[STATE_KEYS.PENDING_IMAGES] || {};
    delete pending[openId];
    await this.setState(STATE_KEYS.PENDING_IMAGES, pending);
  }

  // --- Pending inputs (group image + text flow) ---

  getPendingInputs(sessionId) {
    return (this.state[STATE_KEYS.PENDING_INPUTS] || {})[sessionId] || [];
  }

  async addPendingInput(sessionId, inputItem) {
    const pending = this.state[STATE_KEYS.PENDING_INPUTS] || {};
    if (!pending[sessionId]) pending[sessionId] = [];
    pending[sessionId].push(inputItem);
    await this.setState(STATE_KEYS.PENDING_INPUTS, pending);
  }

  async clearPendingInputs(sessionId) {
    const pending = this.state[STATE_KEYS.PENDING_INPUTS] || {};
    delete pending[sessionId];
    await this.setState(STATE_KEYS.PENDING_INPUTS, pending);
  }
}

module.exports = { StateStore };
