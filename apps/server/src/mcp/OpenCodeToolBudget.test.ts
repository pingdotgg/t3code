import { describe, expect, it } from "@effect/vitest";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { MCP_TOOL_EXPOSURE_HEADER } from "@t3tools/provider-core/server/mcpSession";
import { CUE_PRODUCT_FLAGS } from "@t3tools/shared/productFlags";
import * as Effect from "effect/Effect";

import { COMPUTER_USE_TOOLS } from "../../../../packages/computer-use-server/src/computerUse/ComputerUseToolDefinitions.ts";
import {
  OPENCODE_T3_TOOL_SEARCH_INSTRUCTIONS,
  openCodePermissionRules,
  openCodeT3McpHeaders,
} from "../../../../packages/provider-opencode/src/server/adapter.ts";
import { BotToolkit } from "../../../../packages/tasks-server/src/bots/BotToolDefinitions.ts";
import { ParleyRemyToolkit } from "../../../../packages/tasks-server/src/parley/ParleyRemyToolDefinitions.ts";
import { ReleaseToolkit } from "../../../../packages/tasks-server/src/releases/ReleaseToolDefinitions.ts";
import { TASK_TOOL_SPECS } from "../../../../packages/tasks-server/src/tools/TaskToolDefinitions.ts";
import { WorkspaceToolkit } from "../linkedProjects/WorkspaceMcpTools.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { CuePanelsToolkit } from "./toolkits/cuePanels/tools.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { ProviderToolkit } from "./toolkits/provider/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

/** The limit OpenAI-compatible APIs put on one request's tools. */
const API_TOOL_LIMIT = 128;
/** OpenCode 1.19 sends about 15 tools of its own; leave room for more. */
const OPENCODE_OWN_TOOLS_ALLOWANCE = 24;

const listed = (toolkit: {
  readonly tools: Record<
    string,
    { readonly name: string; readonly description?: string | undefined }
  >;
}) =>
  Object.values(toolkit.tools).map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
  }));

/**
 * Every tool `/mcp` serves in the Cue product: McpHttpServer.layer plus
 * its features, where a feature's tool replaces a core tool of the same name.
 */
const cueT3Tools = [
  ...new Map(
    [
      ...listed(PreviewToolkit),
      ...listed(OrchestratorToolkit),
      ...listed(ThreadToolkit),
      ...listed(AttachmentToolkit),
      ...listed(ProjectToolkit),
      ...listed(EnvironmentToolkit),
      ...listed(CuePanelsToolkit),
      ...listed(FeedbackToolkit),
      ...listed(PreviewControlsToolkit),
      ...listed(WorktreeToolkit),
      ...(CUE_PRODUCT_FLAGS.pullRequestAgentTools ? listed(PullRequestsToolkit) : []),
      ...listed(IssuesToolkit),
      ...(CUE_PRODUCT_FLAGS.devices ? listed(DeviceToolkit) : []),
      ...listed(HtmlToolkit),
      ...listed(ThemeToolkit),
      ...listed(MessageToolkit),
      ...listed(ProviderToolkit),
      ...listed(WorkspaceToolkit),
      ...TASK_TOOL_SPECS.map(({ name, description }) => ({ name, description })),
      ...listed(BotToolkit),
      ...listed(ReleaseToolkit),
      ...listed(ParleyRemyToolkit),
      ...COMPUTER_USE_TOOLS.map(({ name, description }) => ({ name, description })),
      ...listed(ToolSearchToolkit),
    ].map((tool) => [tool.name, tool] as const),
  ).values(),
];

const SESSION = "opencode-session";

/** What McpHttpServer lists the session in a listing mode, by OpenCode's tool name. */
const sentToModel = (
  exposure: McpToolExposure.McpToolExposure["Service"],
  mode: McpToolExposure.ListingMode = "core",
) =>
  cueT3Tools
    .filter((tool) => exposure.isListed(SESSION, tool.name, mode))
    .map((tool) => `t3-code_${tool.name}`);

const exposureFor = () =>
  McpToolExposure.make(
    () => cueT3Tools,
    () => Effect.void,
  );

const withinLimit = (sent: ReadonlyArray<string>) =>
  expect(sent.length + OPENCODE_OWN_TOOLS_ALLOWANCE).toBeLessThanOrEqual(API_TOOL_LIMIT);

describe("OpenCode session tools", () => {
  it("ask the T3 MCP server for the core listing and deny none of its tools", () => {
    expect(openCodeT3McpHeaders("Bearer token")).toEqual({
      Authorization: "Bearer token",
      [MCP_TOOL_EXPOSURE_HEADER]: "core",
    });
    const rules = openCodePermissionRules(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      }),
    );
    expect(rules.filter((rule) => rule.permission.startsWith("t3-code"))).toEqual([]);
  });

  it("list core orchestration/thread tools up front and keep product/optional groups behind tool_search", () => {
    const sent = sentToModel(exposureFor());
    for (const tool of [
      "t3_thread_launch",
      "t3_thread_read",
      "create_threads",
      "delegate_task",
      "task_cancel",
      "task_create",
      "task_get",
      "task_update",
      "orchestrator_capabilities",
      "html_render",
      "link_pull_request",
      "watch_pull_request",
      "send_to_user",
      "request_secret",
      "provider_sign_in",
      "t3_report_problem",
      "tool_search",
    ]) {
      expect(sent).toContain(`t3-code_${tool}`);
    }
    // Computer use, browser, bots, automations, admin/migration task tools, parley, deploy and attachments stay behind tool_search.
    for (const tool of [
      "computer_screenshot",
      "computer_click",
      "preview_open",
      "t3_preview_list",
      "task_search",
      "agent_create",
      "bot_memory",
      "automation_create",
      "instructions_update",
      "parley_ask",
      "thread_deploy",
      "t3_thread_send_attachments",
    ]) {
      expect(sent).not.toContain(`t3-code_${tool}`);
    }
    withinLimit(sent);
  });

  it.effect("stay within the API's 128-tool limit and load computer use and the browser", () =>
    Effect.gen(function* () {
      const exposure = exposureFor();
      // Listing everything would go over the limit.
      expect(cueT3Tools.length + OPENCODE_OWN_TOOLS_ALLOWANCE).toBeGreaterThan(API_TOOL_LIMIT);

      const computerUse = yield* exposure.search(SESSION, "computer");
      expect(computerUse.map((tool) => tool.name).sort()).toEqual(
        COMPUTER_USE_TOOLS.map((tool) => tool.name).sort(),
      );
      // "use" also matches send_to_user, so the loosest query still finds the screenshot tool.
      expect((yield* exposure.search(SESSION, "computer use")).map((tool) => tool.name)).toContain(
        "computer_screenshot",
      );
      const browser = yield* exposure.search(SESSION, "browser preview");
      expect(browser.map((tool) => tool.name)).toContain("preview_open");
      // The search words OPENCODE_T3_TOOL_SEARCH_INSTRUCTIONS names, one tool each finds.
      for (const [query, tool] of [
        ["preview", "preview_open"],
        ["issue", "create_issue"],
        ["pull_request", "pull_request_create"],
        ["ci", "ci_logs"],
        ["device", "device_open"],
        ["environment", "t3_environment_link"],
        ["theme", "t3_theme_set"],
        ["attachment", "t3_attachment_prepare_upload"],
        ["worktree", "t3_worktree_handoff"],
        ["scheduled", "schedule_task"],
        ["task", "task_search"],
        ["agent", "agent_create"],
        ["bot", "bot_memory"],
        ["automation", "automation_create"],
        ["instructions", "instructions_update"],
        ["parley", "parley_ask"],
        ["deploy", "thread_deploy"],
      ] as const) {
        expect(OPENCODE_T3_TOOL_SEARCH_INSTRUCTIONS).toContain(`\`${query}\``);
        expect((yield* exposureFor().search(SESSION, query)).map((found) => found.name)).toContain(
          tool,
        );
      }

      const sent = sentToModel(exposure);
      for (const tool of ["computer_screenshot", "computer_click", "preview_open"]) {
        expect(sent).toContain(`t3-code_${tool}`);
      }
      withinLimit(sent);
    }),
  );

  it.effect("stay within the limit after a long session searched for every tool", () =>
    Effect.gen(function* () {
      const exposure = exposureFor();
      const searchable = cueT3Tools.filter((tool) => tool.name !== McpToolExposure.TOOL_SEARCH);
      for (const tool of searchable) yield* exposure.search(SESSION, tool.name);

      for (const mode of ["core", "deferred"] as const) {
        const sent = sentToModel(exposure, mode);
        withinLimit(sent);
        expect(sent).toContain("t3-code_tool_search");
        expect(sent).toContain("t3-code_delegate_task");
        expect(sent).toContain(`t3-code_${searchable.at(-1)?.name}`);
      }
      expect(sentToModel(exposure, "core")).toContain("t3-code_t3_thread_launch");
    }),
  );

  it("keep the deferred listing Copilot asks for: only the direct tools before a search", () => {
    expect(sentToModel(exposureFor(), "deferred").sort()).toEqual(
      [
        "t3-code_delegate_task",
        "t3-code_orchestrator_capabilities",
        "t3-code_task_status",
        "t3-code_tool_search",
      ].sort(),
    );
  });
});
