const { ipcMain, webContents } = require("electron");
const IPC = require("../shared/ipc-channels");
const { DEFAULT_CONFIG, STATE_KEYS } = require("../shared/constants");
const DEFAULT_AVATARS = require("../shared/default-avatars");
const { setLanguage, t } = require("../shared/i18n");
const { StateStore } = require("../core/state-store");
const { Logger } = require("../shared/logger");
const { FeishuClient } = require("../feishu/client");
const { ImageHandler } = require("../feishu/images");
const { CardBuilder } = require("../feishu/cards");
const { SessionManager } = require("../core/session-manager");
const { Notifier } = require("../core/notifier");
const { MessageRouter } = require("../core/router");
const { CodexBridge } = require("../agent/codex-bridge");
const { AGENT_EVENT_TYPES } = require("../agent/agent-events");

let api;
let store;
let logger;
let client;
let images;
let sessions;
let notifier;
let router;
let bridge;
let runToken = 0;

const HANDLED_CHANNELS = Object.values(IPC).filter(
  (channel) => !channel.endsWith(":changed") && channel !== IPC.API_STATS_UPDATED
);

function removeIpcHandlers() {
  const id = api?.manifest?.id;
  if (!id) return;
  for (const channel of HANDLED_CHANNELS) ipcMain.removeHandler(`codexpp:${id}:${channel}`);
}

function broadcast(channel, payload) {
  const fullChannel = `codexpp:${api.manifest.id}:${channel}`;
  for (const wc of webContents.getAllWebContents()) {
    if (!wc.isDestroyed()) wc.send(fullChannel, payload);
  }
}

function currentState() {
  return { enabled: store.getConfig().enabled, connected: client.isConnected() };
}

async function resolveAttachments(refs) {
  const attachments = [];
  for (const ref of Array.isArray(refs) ? refs : []) {
    try {
      attachments.push(await images.resolveImage(ref.imageKey, ref.messageId));
    } catch (error) {
      logger.warn("router", "Failed to resolve Feishu image", error?.message);
    }
  }
  return attachments;
}

async function setRuntimeEnabled(enabled, resetCutoff = false) {
  const token = ++runToken;
  await bridge.stop();
  await client.stop();
  if (!enabled) {
    broadcast(IPC.STATE_CHANGED, currentState());
    return;
  }
  if (resetCutoff) await store.setState(STATE_KEYS.MESSAGE_CUTOFF_TS, Date.now());
  try {
    await client.start((data) => router.handleMessage(data));
    if (token !== runToken || !store.getConfig().enabled) {
      await client.stop();
      return;
    }
    bridge.start();
  } catch (error) {
    logger.error("main", "Failed to start Feishu bridge", error?.message);
  }
  broadcast(IPC.STATE_CHANGED, currentState());
}

function normalizeConfigValue(key, value) {
  if (key === "recentSessionsCount" || key === "recentWorkspacesCount") {
    return Math.max(0, Math.min(20, Number.parseInt(value, 10) || 0));
  }
  if (["enabled", "showProjectName", "debugLog"].includes(key)) return value === true;
  return String(value ?? "");
}

async function setConfig(key, value) {
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, key)) throw new Error(`Unknown config key: ${key}`);
  const previous = store.getConfig();
  await store.setConfig(key, normalizeConfigValue(key, value));
  const next = store.getConfig();
  setLanguage(next.language);
  logger.updateConfig(next);
  const reconnect = client.updateConfig(next);
  if (previous.enabled !== next.enabled || (next.enabled && reconnect)) {
    await setRuntimeEnabled(next.enabled, true);
  }
  broadcast(IPC.CONFIG_CHANGED, next);
  broadcast(IPC.STATE_CHANGED, currentState());
  return next;
}

function registerIpc() {
  removeIpcHandlers();
  api.ipc.handle(IPC.CONFIG_GET, () => store.getConfig());
  api.ipc.handle(IPC.CONFIG_SET, (key, value) => setConfig(key, value));
  api.ipc.handle(IPC.STATE_GET, () => currentState());
  api.ipc.handle(IPC.TOGGLE, async () => {
    await setConfig("enabled", !store.getConfig().enabled);
    return currentState();
  });
  api.ipc.handle(IPC.API_STATS_GET, () => store.getApiStats());
  api.ipc.handle(IPC.API_STATS_RESET, async () => {
    const stats = await store.resetApiStats();
    broadcast(IPC.API_STATS_UPDATED, stats);
    return stats;
  });
  api.ipc.handle(IPC.FEISHU_TEST, () => client.testConnection());
  api.ipc.handle(IPC.LANGUAGE_GET, () => store.getConfig().language);
  api.ipc.handle(IPC.WORKSPACES_GET, () => store.getWorkspaces());
  api.ipc.handle(IPC.SESSIONS_GET, () => sessions.getRecentSessions(store.getConfig().recentSessionsCount));
  api.ipc.handle(IPC.AVATAR_GET_PREVIEW, (type) => {
    if (!DEFAULT_AVATARS[type]) return null;
    return store.getState(STATE_KEYS.AVATARS)?.[type] || DEFAULT_AVATARS[type];
  });
  api.ipc.handle(IPC.AVATAR_UPLOAD, async (type, dataBase64, mimeType) => {
    if (!DEFAULT_AVATARS[type]) return { success: false, error: "format" };
    const buffer = Buffer.from(String(dataBase64 || ""), "base64");
    const validation = images.validateImage(buffer, mimeType);
    if (!validation.valid) return { success: false, error: validation.error };
    const ext = mimeType === "image/jpeg" ? "jpg" : mimeType.split("/")[1];
    const name = `avatar-${type}-${Date.now()}.${ext}`;
    const imageKey = await images.uploadImage(buffer, name, "avatar");
    const avatars = store.getState(STATE_KEYS.AVATARS) || { running: null, complete: null };
    avatars[type] = { imageKey, name, mimeType, dataBase64, assetVersion: `custom-${Date.now()}` };
    await store.saveAvatars(avatars);
    await sessions.applyAvatarToAll(type);
    return { success: true };
  });
  api.ipc.handle(IPC.AVATAR_RESET, async (type) => {
    if (!DEFAULT_AVATARS[type]) return { success: false };
    const avatars = store.getState(STATE_KEYS.AVATARS) || { running: null, complete: null };
    avatars[type] = null;
    await store.saveAvatars(avatars);
    await sessions.applyAvatarToAll(type);
    return { success: true };
  });
}

async function start(mainApi) {
  api = mainApi;
  store = new StateStore(api, api.fs.dataDir);
  await store.load();
  setLanguage(store.getConfig().language);
  logger = new Logger(store.getConfig(), api.fs.dataDir);
  client = new FeishuClient(store.getConfig(), logger, () => {
    void store.incrementApiCount().then((stats) => broadcast(IPC.API_STATS_UPDATED, stats));
  });
  images = new ImageHandler(client, logger, api.fs.dataDir);
  const cards = new CardBuilder(t);
  sessions = new SessionManager(store, client, cards, images, logger);
  notifier = new Notifier(store, sessions, client, images, logger);
  bridge = new CodexBridge(logger);
  bridge.onEvent((event) => void notifier.handleAgentEvent(event));
  router = new MessageRouter({
    store,
    client,
    cards,
    sessions,
    images,
    notifier,
    logger,
    t,
    onAgentMessage: async (sessionId, text, refs) => {
      notifier.markRelayed(sessionId, text);
      notifier.clearTerminal(sessionId);
      return bridge.sendMessage(sessionId, text, await resolveAttachments(refs));
    },
    onCreateTask: async (workspaceId, text, refs) => {
      const workspace = store.getWorkspaces().find((item) => item.id === workspaceId);
      if (!workspace?.path) return false;
      try {
        return !!(await bridge.startConversation(text, workspace.path, await resolveAttachments(refs)));
      } catch (error) {
        logger.error("router", "Failed to create Codex task", error?.message);
        return false;
      }
    },
    onRefreshWorkspaces: async () => {
      const workspaces = await bridge.getWorkspaces();
      await notifier.handleAgentEvent({ type: AGENT_EVENT_TYPES.WORKSPACE_UPDATE, workspaces });
    },
  });
  registerIpc();
  void setRuntimeEnabled(store.getConfig().enabled, true);
  logger.info("main", "Feishu Notify started");
}

async function stop() {
  runToken++;
  removeIpcHandlers();
  router?.destroy();
  sessions?.destroy();
  await bridge?.stop();
  await client?.stop();
  images?.cleanupTmpImages();
}

module.exports = { start, stop };
