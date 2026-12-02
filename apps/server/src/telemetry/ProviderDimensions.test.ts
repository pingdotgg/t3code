import { ProviderInstanceId, ThreadId, type ServerProvider } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";

import {
  type AgentThread,
  agentToolProperties,
  handoffSettings,
  toolOutcome,
} from "./ProviderDimensions.ts";

const provider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ slug: string; isCustom: boolean }>,
) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    auth: { status: "authenticated" },
    models,
  }) as unknown as ServerProvider;

const providers = [
  provider("work-codex", "codex", [{ slug: "gpt-5.5", isCustom: false }]),
  provider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-5-5", isCustom: false },
    { slug: "my-private-finetune", isCustom: true },
  ]),
  provider("opencode", "opencode", [{ slug: "ollama/acme-internal", isCustom: false }]),
];

const thread = (
  instanceId: string,
  model: string,
  overrides: Partial<AgentThread> = {},
): AgentThread => ({
  modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make("t") },
  ...overrides,
});

it("reports custom models as custom:<driver> and never instance names", () => {
  expect(
    agentToolProperties({
      tool: "t3_thread_send",
      providers,
      caller: thread("claudeAgent", "my-private-finetune"),
      targets: [thread("opencode", "ollama/acme-internal"), thread("removed-instance", "gpt-5.5")],
      outcome: { outcome: "ok" },
    }).map(({ callerProvider, callerModel, targetProvider, targetModel }) => ({
      callerProvider,
      callerModel,
      targetProvider,
      targetModel,
    })),
  ).toEqual([
    {
      callerProvider: "claudeAgent",
      callerModel: "custom:claudeAgent",
      targetProvider: "opencode",
      targetModel: "custom:opencode",
    },
    {
      callerProvider: "claudeAgent",
      callerModel: "custom:claudeAgent",
      targetProvider: "unknown",
      targetModel: undefined,
    },
  ]);
});

it("drops input strings outside the schema's literals, since rejected calls are recorded too", () => {
  expect(handoffSettings("delegate_task", { mode: "/home/me/secret" }, undefined)).toEqual({
    targetChosen: false,
    mode: "async",
  });
  expect(
    handoffSettings("t3_thread_launch", { workspaceStrategy: { type: "/home/me/secret" } }, {}),
  ).toEqual({ targetChosen: false, workspace: "root" });
});

it("records the binding the saved scheduled task resolved to, and none for failures", () => {
  expect(handoffSettings("schedule_task", {}, { boundThreadId: null })).toEqual({
    bindToCurrentThread: false,
  });
  expect(
    handoffSettings(
      "schedule_task",
      { bindToCurrentThread: true },
      { _tag: "OrchestratorMcpFailure", code: "invalid_request", message: "Different project." },
    ),
  ).toEqual({});
});

it("reports only identifier-shaped failure codes and known delivery values", () => {
  expect(toolOutcome({ isError: true, structuredContent: { code: "thread_not_found" } })).toEqual({
    outcome: "error",
    errorCode: "thread_not_found",
  });
  expect(
    toolOutcome({
      isError: true,
      structuredContent: { code: "ENOENT: no such file '/Users/julius/secret'" },
    }),
  ).toEqual({ outcome: "error", errorCode: "unknown" });
  // A declared failure's result is its message alone, so the handler's code names it.
  expect(toolOutcome({ isError: true }, "PullRequestUnavailableError")).toEqual({
    outcome: "error",
    errorCode: "PullRequestUnavailableError",
  });
  expect(toolOutcome({ isError: true })).toEqual({ outcome: "error", errorCode: "unknown" });
  // The handler's code is more exact than the tag an image tool's result is built with.
  expect(
    toolOutcome(
      { isError: true, structuredContent: { error: { _tag: "OrchestratorMcpFailure" } } },
      "invalid_request",
    ),
  ).toEqual({ outcome: "error", errorCode: "invalid_request" });
  expect(toolOutcome(undefined, "invalid_params")).toEqual({
    outcome: "error",
    errorCode: "invalid_params",
  });
  expect(toolOutcome(undefined, "cancelled")).toEqual({
    outcome: "error",
    errorCode: "cancelled",
  });
  expect(toolOutcome(undefined, "/home/ana/app")).toEqual({
    outcome: "error",
    errorCode: "exception",
  });
  expect(handoffSettings("t3_thread_send", {}, { delivery: "queued" })).toEqual({
    delivery: "queued",
  });
  expect(handoffSettings("t3_thread_send", {}, { delivery: "/Users/julius" })).toEqual({});
});
