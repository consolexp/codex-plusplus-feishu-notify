/**
 * IPC channel name suffixes shared between main and renderer.
 * The framework auto-prefixes with "codexpp:<tweak-id>:".
 */

module.exports = {
  // Renderer -> Main (request/response)
  CONFIG_GET: "config:get",
  CONFIG_SET: "config:set",
  STATE_GET: "state:get",
  TOGGLE: "toggle",
  API_STATS_GET: "api-stats:get",
  API_STATS_RESET: "api-stats:reset",
  FEISHU_TEST: "feishu:test",
  AVATAR_UPLOAD: "avatar:upload",
  AVATAR_RESET: "avatar:reset",
  AVATAR_GET_PREVIEW: "avatar:get-preview",
  WORKSPACES_GET: "workspaces:get",
  SESSIONS_GET: "sessions:get",
  LANGUAGE_GET: "language:get",

  // Main -> Renderer (push via webContents.send)
  CONFIG_CHANGED: "config:changed",
  STATE_CHANGED: "state:changed",
  API_STATS_UPDATED: "api-stats:updated",
};
