import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";

const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const active = new Map();

const handlers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] }),
  "session/new": () => ({
    sessionId: NodeCrypto.randomUUID(),
    models: {
      currentModelId: "plugin-turn",
      availableModels: [{ modelId: "plugin-turn", name: "Fixture replay" }],
    },
  }),
  "session/prompt": async ({ sessionId, prompt }) => {
    const gate = prompt
      .filter((part) => part.type === "text")
      .map((part) => /^DD785_GATE (http:\/\/127\.0\.0\.1:\d+\/\w+)$/m.exec(part.text)?.[1])
      .find(Boolean);
    if (gate !== undefined) {
      const controller = new AbortController();
      active.set(sessionId, controller);
      try {
        await fetch(gate, {
          method: "POST",
          body: JSON.stringify({
            endpoint: process.env.T3_ACP_MCP_ENDPOINT,
            authorization: process.env.T3_ACP_MCP_AUTHORIZATION,
          }),
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) return { stopReason: "cancelled" };
        throw error;
      } finally {
        active.delete(sessionId);
      }
    }
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Fixture work complete." },
        },
      },
    });
    return { stopReason: "end_turn" };
  },
  "session/cancel": ({ sessionId }) => active.get(sessionId)?.abort(),
};

NodeReadline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  try {
    const result = await handlers[method]?.(params);
    if (id !== undefined) send({ id, result: result ?? {} });
  } catch (error) {
    if (id !== undefined) send({ id, error: { code: -32603, message: error.message } });
  }
});
