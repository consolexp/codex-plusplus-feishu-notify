/**
 * Agent event contract.
 *
 * The agent layer (Codex today, potentially DingTalk-side agents or other
 * assistants tomorrow) speaks ONLY in these normalized events + commands so
 * the core orchestration never depends on Codex internals. This is the seam
 * that keeps "agent control" and "Feishu control" decoupled (technical
 * requirement #4).
 *
 * Events emitted by an AgentBridge (bridge.onEvent(cb)):
 *   { type: "task_started",       sessionId, title, projectName, cwd, question }
 *   { type: "question_sent",      sessionId, question, cwd }
 *   { type: "status_update",      sessionId, status: "running"|"thinking"|"executing", title, cwd }
 *   { type: "streaming_content",  sessionId, content, phase }
 *   { type: "task_completed",     sessionId, result, duration, images[], title, projectName, cwd }
 *   { type: "task_failed",        sessionId, error, title, cwd }
 *   { type: "title_changed",      sessionId, title, projectName, cwd }
 *   { type: "workspace_update",   workspaces: [{ id, name, path }] }
 *   { type: "active_sessions_update", sessionIds: [] }
 *
 * Commands an AgentBridge must implement:
 *   async sendMessage(sessionId, text, attachments) -> result
 *   async startConversation(text, cwd, attachments) -> { conversationId }
 *   async getWorkspaces() -> [{ id, name, path }]
 *   async probe() -> diagnostic object
 *   onEvent(cb): register the event sink
 *   start(): begin monitoring
 *   stop(): tear down
 */

const AGENT_EVENT_TYPES = Object.freeze({
  TASK_STARTED: "task_started",
  QUESTION_SENT: "question_sent",
  STATUS_UPDATE: "status_update",
  STREAMING_CONTENT: "streaming_content",
  TASK_COMPLETED: "task_completed",
  TASK_FAILED: "task_failed",
  TITLE_CHANGED: "title_changed",
  WORKSPACE_UPDATE: "workspace_update",
  ACTIVE_SESSIONS_UPDATE: "active_sessions_update",
});

module.exports = { AGENT_EVENT_TYPES };
