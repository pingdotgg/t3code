import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpToolExposure from "./McpToolExposure.ts";

const makeTool = (
  name: string,
  description: string,
  overrides: Partial<McpToolExposure.SearchableTool> = {},
): McpToolExposure.SearchableTool => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
  ...overrides,
});

const fullCatalog: ReadonlyArray<McpToolExposure.SearchableTool> = [
  makeTool("t3_brain_find", "Look up company records in company/."),
  makeTool("t3_brain_save", "Create or update a company record."),
  makeTool("t3_team_activity", "See what company people and AI employees are working on."),
  makeTool("t3_bot_message", "Message an AI teammate."),
  makeTool("t3_company_inbox", "List a company email inbox."),
  makeTool("t3_company_message", "Read one company inbox message."),
  makeTool("t3_company_draft", "Draft an email or post into the company outbox."),
  makeTool("t3_bridge_inbox", "Collect bridge tasks.", { isEnabled: () => false }),
  makeTool("t3_connectors_search", "Search connected SaaS services."),
  makeTool("t3_connector_tool", "Get one connector tool schema."),
  makeTool("t3_connector_call", "Call a connector tool."),
  makeTool("preview_status", "Report preview tab state."),
  makeTool("preview_open", "Open a preview tab."),
  makeTool("preview_navigate", "Navigate the preview tab."),
  makeTool("preview_snapshot", "Take a preview snapshot."),
  makeTool("preview_act", "Act on the preview tab."),
  makeTool("preview_evaluate", "Run JS in the preview tab."),
  makeTool("preview_dialog", "Handle a preview dialog."),
  makeTool("preview_resize", "Resize the preview tab."),
  makeTool("preview_set_appearance", "Set preview color scheme."),
  makeTool("preview_wait_for", "Wait for a preview locator."),
  makeTool("preview_recording_start", "Start preview recording."),
  makeTool("preview_recording_stop", "Stop preview recording."),
  makeTool("t3_preview_list", "List preview tabs."),
  makeTool("t3_preview_close", "Close a preview tab."),
  makeTool("device_list", "List simulators and emulators."),
  makeTool("device_open", "Open a simulator or emulator."),
  makeTool("device_screenshot", "Take a device screenshot."),
  makeTool("device_close", "Close a device."),
  makeTool("t3_workflow", "Run a workflow."),
  makeTool("t3_workflow_stop", "Stop a workflow."),
  makeTool("schedule_task", "Schedule a recurring or one-shot task."),
  makeTool("list_scheduled_tasks", "List scheduled tasks."),
  makeTool("delete_scheduled_task", "Delete a scheduled task."),
  makeTool("t3_environment_links", "List linked environments."),
  makeTool("t3_environment_link", "Link another machine."),
  makeTool("t3_environment_read", "Read server identity and preferences."),
  makeTool("t3_worktree_list", "List branch refs and worktrees."),
  makeTool("pull_request_read", "Read pull request state."),
  makeTool("ci_logs", "Read failing CI check logs."),
  makeTool("list_issues", "List issues in the tracker."),
  makeTool("request_secret", "Request a secret from the user."),
  makeTool("t3_pending_request", "Manage pending user questions."),
];

describe("McpToolExposure", () => {
  it.effect("discovers and activates a full T4 domain in one deferred search", () =>
    Effect.gen(function* () {
      let notifications = 0;
      const exposure = McpToolExposure.make(
        () => fullCatalog,
        () =>
          Effect.sync(() => {
            notifications += 1;
          }),
      );

      const { tools: brain } = yield* exposure.search("session-1", "brain");
      expect(brain.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          "t3_brain_find",
          "t3_brain_save",
          "t3_team_activity",
          "t3_bot_message",
        ]),
      );
      expect(brain).toHaveLength(4);
      expect(notifications).toBe(1);
      expect(exposure.isListed("session-1", "t3_brain_find", "deferred")).toBe(true);
      expect(exposure.isListed("session-1", "t3_bot_message", "deferred")).toBe(true);
      expect(exposure.isListed("session-1", "t3_company_inbox", "deferred")).toBe(false);

      // Browser domain has 14 tools; a single domain query activates all of them past MAX_RESULTS=10.
      const { tools: browser } = yield* exposure.search("session-1", "browser");
      expect(browser).toHaveLength(14);
      expect(browser.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["preview_open", "preview_snapshot", "t3_preview_close"]),
      );
      expect(notifications).toBe(2);
    }),
  );

  it.effect("supports explicit domain: filters, multi-domain queries, and alias queries", () =>
    Effect.gen(function* () {
      const exposure = McpToolExposure.make(
        () => fullCatalog,
        () => Effect.void,
      );

      // Explicit domain: filter excludes tools outside the domain even when remaining terms match them.
      const { tools: brainSave } = yield* exposure.search("session-2", "domain:brain save");
      expect(brainSave.map((tool) => tool.name)[0]).toBe("t3_brain_save");
      expect(
        brainSave.every((tool) => McpToolExposure.resolveToolDomains(tool.name).includes("brain")),
      ).toBe(true);

      // Multi-domain explicit filter activates both domains together.
      const { tools: multi } = yield* exposure.search(
        "session-2",
        "domain:mobile domain:connectors",
      );
      expect(multi.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          "device_list",
          "device_open",
          "device_screenshot",
          "device_close",
          "t3_connectors_search",
          "t3_connector_tool",
          "t3_connector_call",
        ]),
      );

      // Alias queries resolve to every T4/core domain while skipping disabled tools.
      const { tools: channels } = yield* exposure.search("session-2", "email");
      expect(channels.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["t3_company_inbox", "t3_company_message", "t3_company_draft"]),
      );
      expect(channels.map((tool) => tool.name)).not.toContain("t3_bridge_inbox");

      const { tools: mobile } = yield* exposure.search("session-2", "ios simulator");
      expect(mobile.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["device_list", "device_open", "device_screenshot", "device_close"]),
      );

      const { tools: workflows } = yield* exposure.search("session-2", "remind me tomorrow");
      expect(workflows[0]?.name).toBe("schedule_task");
      expect(workflows.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["schedule_task", "list_scheduled_tasks", "t3_workflow"]),
      );

      const { tools: machines } = yield* exposure.search("session-2", "vps");
      expect(machines.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["t3_environment_links", "t3_environment_link", "t3_team_activity"]),
      );

      const { tools: code } = yield* exposure.search("session-2", "code");
      expect(code.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["t3_worktree_list", "pull_request_read", "ci_logs", "list_issues"]),
      );

      const { tools: policy } = yield* exposure.search("session-2", "policy");
      expect(policy.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["request_secret", "t3_pending_request"]),
      );
    }),
  );

  it.effect("enforces the 8 KB byte budget in deferred-proxy mode for large domain queries", () =>
    Effect.gen(function* () {
      let notifications = 0;
      const heavyBrowserTools: ReadonlyArray<McpToolExposure.SearchableTool> = Array.from(
        { length: 12 },
        (_, idx) =>
          makeTool(`preview_heavy_${idx}`, `Browser operation ${idx}.`, {
            inputSchema: {
              type: "object",
              properties: {
                selector: { type: "string", description: "a".repeat(900) },
              },
            },
          }),
      );
      const exposure = McpToolExposure.make(
        () => heavyBrowserTools,
        () =>
          Effect.sync(() => {
            notifications += 1;
          }),
      );

      const { tools: results } = yield* exposure.search("proxy-session", "browser", {
        mode: "deferred-proxy",
      });
      const bytes = Buffer.byteLength(JSON.stringify({ tools: results }), "utf8");
      expect(bytes).toBeLessThanOrEqual(8_000);
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((tool) => tool.inputSchema !== undefined)).toBe(true);
      expect(results.some((tool) => tool.inputSchema === undefined)).toBe(true);
      expect(notifications).toBe(0);
      expect(exposure.isListed("proxy-session", "preview_heavy_0", "deferred-proxy")).toBe(false);
      expect(exposure.isListed("proxy-session", McpToolExposure.TOOL_CALL, "deferred-proxy")).toBe(
        true,
      );
    }),
  );

  it.effect("discovers custom T4 extension domain bindings registered dynamically", () =>
    Effect.gen(function* () {
      const customTools: ReadonlyArray<McpToolExposure.SearchableTool> = [
        makeTool("t4_website_run_recipe", "Run a saved browser recipe."),
        makeTool("t4_policy_enqueue_decision", "Enqueue an approval decision."),
        makeTool("t4_policy_check", "Evaluate an action against policy rules."),
      ];
      const exposure = McpToolExposure.make(
        () => customTools,
        () => Effect.void,
        {
          domainBindings: [
            {
              toolName: "t4_website_run_recipe",
              domains: ["browser"],
              aliases: ["website_recipe", "saved_login"],
            },
            {
              toolName: "t4_policy_enqueue_decision",
              domains: ["policy"],
              aliases: ["decision_queue"],
            },
            {
              toolName: "t4_policy_check",
              domains: ["policy"],
              aliases: ["decision_queue"],
            },
          ],
        },
      );

      const { tools: recipes } = yield* exposure.search("session-3", "saved_login");
      expect(recipes.map((tool) => tool.name)).toEqual(["t4_website_run_recipe"]);

      const { tools: decisions } = yield* exposure.search("session-3", "decision_queue");
      expect(decisions.map((tool) => tool.name)).toEqual([
        "t4_policy_enqueue_decision",
        "t4_policy_check",
      ]);
    }),
  );

  it.effect(
    "keeps exact tool name match ranked first and caps non-domain keyword queries at 10",
    () =>
      Effect.gen(function* () {
        const manyTools: ReadonlyArray<McpToolExposure.SearchableTool> = Array.from(
          { length: 15 },
          (_, idx) => makeTool(`custom_widget_${idx}`, "Generic widget helper."),
        );
        const exposure = McpToolExposure.make(
          () => manyTools,
          () => Effect.void,
        );

        const { tools: keywordResults } = yield* exposure.search("session-4", "widget");
        expect(keywordResults).toHaveLength(10);

        const { tools: exactResults } = yield* exposure.search("session-4", "custom_widget_12");
        expect(exactResults[0]?.name).toBe("custom_widget_12");
      }),
  );
});
