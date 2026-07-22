const assert = require("node:assert/strict");
const { SessionManager } = require("../src/core/session-manager");

async function main() {
  let savedCards = null;
  const sessionId = "session-1";
  const store = {
    getState(key) {
      return key === "activeCards"
        ? {
            [sessionId]: {
              cardId: "stale-card",
              sequence: 7,
              status: "running",
              phase: "thinking",
              startTime: Date.now(),
              lastUpdate: Date.now(),
              sessionTitle: "Research",
              streamingText: "latest text",
            },
          }
        : {};
    },
    getSessionChat() {
      return { chatId: "chat-1", sessionTitle: "Research", cwd: "C:\\work" };
    },
    async saveActiveCards(cards) {
      savedCards = cards;
    },
  };
  const client = {
    async streamCardKitElement(cardId) {
      if (cardId === "stale-card") throw new Error("Feishu API error 300317: sequence number compare failed");
    },
    async createCardKitCard() {
      return { cardId: "replacement-card" };
    },
    async setCardKitStreamingMode() {},
    async sendCardKit() {
      return { message_id: "message-2" };
    },
  };
  const cards = {
    runningCardKit() {
      return {};
    },
    runningStatusLine() {
      return "running";
    },
    _phaseText(value) {
      return value;
    },
  };
  const manager = new SessionManager(store, client, cards, null, null);

  await manager.updateStreamingContent(sessionId, "latest text", "thinking");

  assert.equal(manager.activeCards.get(sessionId)?.cardId, "replacement-card");
  assert.equal(savedCards[sessionId]?.cardId, "replacement-card");
  manager.destroy();
  console.log("sequence recovery: ok");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
