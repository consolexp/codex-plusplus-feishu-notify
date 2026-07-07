/**
 * Shared constants used across main and renderer processes.
 */

// Default config values (internal shape).
const DEFAULT_CONFIG = {
  enabled: false,
  appId: "",
  appSecret: "",
  openId: "",
  showProjectName: true,
  recentSessionsCount: 5,
  recentWorkspacesCount: 5,
  // Single debug switch that gates BOTH log-string assembly and disk write.
  debugLog: false,
  language: "zh",
};

// Persisted state keys (state.json / api.storage).
const STATE_KEYS = {
  SESSION_MAP: "sessionMap", // codexSessionId -> { chatId, chatName, sessionTitle, projectName, cwd, ... }
  WORKSPACE_LIST: "workspaceList", // [{ id, name, path, lastUsed }]
  API_STATS: "apiStats", // { count, resetDate, daily }
  AVATARS: "avatars", // { running: {...}|null, complete: {...}|null }
  ACTIVE_CARDS: "activeCards", // codexSessionId -> running card info
  PENDING_IMAGES: "pendingImages", // openId -> [{ imageKey, messageId }]
  PENDING_INPUTS: "pendingInputs", // codexSessionId -> [{ type, imageKey, messageId }]
  WORKSPACE_MSG_MAP: "workspaceMsgMap", // feishu card message_id -> workspace id
  MESSAGE_CUTOFF_TS: "messageCutoffTs",
  ACTIVE_SESSION_IDS: "activeSessionIds",
};

// Feishu message types.
const MSG_TYPE = {
  TEXT: "text",
  IMAGE: "image",
  INTERACTIVE: "interactive",
  POST: "post",
};

// Card header colour templates.
const CARD_TEMPLATE = {
  BLUE: "blue",
  GREEN: "green",
  ORANGE: "orange",
  RED: "red",
  PURPLE: "purple",
  GREY: "grey",
};

// Agent (Codex) run status semantics.
const RUN_STATUS = {
  IDLE: "idle",
  RUNNING: "running",
  THINKING: "thinking",
  EXECUTING: "executing",
  COMPLETED: "completed",
  FAILED: "failed",
};

// Running status card refresh cadence (ms) — requirement §7.5 (3s).
const REFRESH_INTERVAL = 3000;

// Image limits (requirement §19).
const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10 MB
const IMAGE_FORMATS = ["image/png", "image/jpeg", "image/jpg", "image/webp"];

// Feishu developer console URL (requirement §20.3).
const FEISHU_CONSOLE_URL = "https://open.feishu.cn/app";

module.exports = {
  DEFAULT_CONFIG,
  STATE_KEYS,
  MSG_TYPE,
  CARD_TEMPLATE,
  RUN_STATUS,
  REFRESH_INTERVAL,
  MAX_IMAGE_SIZE,
  IMAGE_FORMATS,
  FEISHU_CONSOLE_URL,
};
