import { assert, it } from "@effect/vitest";

import { normalizeMcpAppTool } from "./copilotSdkClient.ts";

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

it("preserves MCP App tool metadata and defaults a missing input schema", () => {
  assert.deepEqual(normalizeMcpAppTool(WEATHER_TOOL), WEATHER_TOOL);
  assert.deepEqual(normalizeMcpAppTool(MINIMAL_TOOL), { ...MINIMAL_TOOL, inputSchema: {} });
});
