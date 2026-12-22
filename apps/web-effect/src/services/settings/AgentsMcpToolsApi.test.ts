import { assert, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { serverConfig } from "../../../testkit/fixtures/ServerConfig.ts";
import { agentMcpServerOnPatch } from "./AgentsMcpToolsApi.ts";

it("turns an agent's server back on alone, or rewrites the list on servers without that, as apps/web", () => {
  const settings = { disabledAgentMcpServers: ["Linear", "plugin-docs"] };
  assert.deepStrictEqual(
    agentMcpServerOnPatch(
      Option.some(
        serverConfig({ settings, environment: { capabilities: { agentMcpServerUpdates: true } } }),
      ),
      "Linear",
    ),
    { setAgentMcpServerOff: { name: "Linear", off: false } },
  );
  assert.deepStrictEqual(agentMcpServerOnPatch(Option.some(serverConfig({ settings })), "Linear"), {
    disabledAgentMcpServers: ["plugin-docs"],
  });
});
