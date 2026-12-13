import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { makeCopilotSdkClient } from "./copilotSdkClient.ts";

const WEATHER_TOOL = {
  name: "forecast",
  title: "Forecast",
  description: "Shows the forecast for a city.",
  inputSchema: { type: "object", properties: { city: { type: "string" } } },
  outputSchema: { type: "object", properties: { summary: { type: "string" } } },
  _meta: { ui: { resourceUri: "ui://weather/card" } },
};

const MINIMAL_TOOL = {
  name: "ping",
  description: "Checks connectivity.",
};

vi.mock("@microsoft/copilot-sdk", () => ({
  RuntimeConnection: { forSpawnedStdio: () => ({ kind: "spawned-stdio" }) },
  CopilotClient: class {
    async createSession() {
      return {
        sessionId: "session-1",
        rpc: {
          mcp: { apps: { listTools: async () => ({ tools: [WEATHER_TOOL, MINIMAL_TOOL] }) } },
        },
      };
    }
  },
}));

it("passes an MCP App tool's description, title, and output schema through to the app", async () => {
  const client = makeCopilotSdkClient({ command: "copilot", args: [], env: undefined });
  const session = await client.createSession({ clientName: "t3-code" });

  const tools = await session.mcpAppTools("weather");

  assert.deepEqual(tools, [WEATHER_TOOL, { ...MINIMAL_TOOL, inputSchema: {} }]);
});
