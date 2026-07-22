const assert = require("node:assert/strict");
const { Notifier } = require("../src/core/notifier");

async function main() {
  const state = { sentQuestions: [] };
  let sends = 0;
  const store = {
    getConfig: () => ({ enabled: true }),
    getState: (key) => state[key],
    setState: async (key, value) => { state[key] = value; },
    getSessionChat: () => ({ chatId: "chat-1" }),
  };
  const sessions = {
    sendQuestionToChat: async () => { sends += 1; },
    clearTerminal() {},
    ensureChat: async () => {},
    updateChatName: async () => {},
    switchAvatar: async () => {},
  };
  const event = { type: "question_sent", sessionId: "session-1", question: " Same   question " };
  const started = { type: "task_started", sessionId: "session-1", question: "same question", cwd: "C:\\work" };

  const first = new Notifier(store, sessions, null, null, null);
  await Promise.all([first.handleAgentEvent(started), first.handleAgentEvent(event)]);
  assert.equal(sends, 1);
  assert.equal(state.sentQuestions.length, 1);

  const reloaded = new Notifier(store, sessions, null, null, null);
  await reloaded.handleAgentEvent({ ...event, question: "same question" });
  assert.equal(sends, 1);
  console.log("question dedup: ok");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
