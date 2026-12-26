import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpToolExposure from "./McpToolExposure.ts";

describe("McpToolExposure", () => {
  const sampleTools: ReadonlyArray<McpToolExposure.SearchableTool> = [
    {
      name: "orchestrator_capabilities",
      description: "Inspect orchestration capabilities.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "delegate_task",
      description: "Delegate work to a subagent.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "task_status",
      description: "Inspect a delegated task.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "workflow_phase",
      description: "Track server-owned thread workflow phases.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "preview_open",
      description: "Open a browser preview.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: McpToolExposure.TOOL_SEARCH,
      description: "Search deferred tools.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: McpToolExposure.TOOL_CALL,
      description: "Call deferred tools.",
      inputSchema: { type: "object", properties: {} },
    },
  ];

  it.effect("lists workflow_phase directly in both deferred and deferred-proxy modes", () =>
    Effect.gen(function* () {
      let notifications = 0;
      const exposure = McpToolExposure.make(
        () => sampleTools,
        () =>
          Effect.sync(() => {
            notifications += 1;
          }),
      );

      for (const tool of [
        "orchestrator_capabilities",
        "delegate_task",
        "task_status",
        "workflow_phase",
        McpToolExposure.TOOL_SEARCH,
      ]) {
        assert.isTrue(exposure.isListed("session-deferred", tool, "deferred"));
        assert.isTrue(exposure.isListed("session-proxy", tool, "deferred-proxy"));
      }

      assert.isFalse(exposure.isListed("session-deferred", McpToolExposure.TOOL_CALL, "deferred"));
      assert.isTrue(
        exposure.isListed("session-proxy", McpToolExposure.TOOL_CALL, "deferred-proxy"),
      );
      assert.isFalse(exposure.isListed("session-deferred", "preview_open", "deferred"));
      assert.isFalse(exposure.isListed("session-proxy", "preview_open", "deferred-proxy"));

      const found = yield* exposure.search("session-deferred", "browser", { mode: "deferred" });
      assert.deepEqual(
        found.tools.map((entry) => entry.name),
        ["preview_open"],
      );
      assert.equal(notifications, 1);
      assert.isTrue(exposure.isListed("session-deferred", "preview_open", "deferred"));
      assert.isFalse(exposure.isListed("session-proxy", "preview_open", "deferred-proxy"));
    }),
  );
});
