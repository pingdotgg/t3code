import { expect, it } from "@effect/vitest";
import { EnvironmentId, type OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import { assertBroadestAccess, assertTargetWithinLimits, readThread } from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const claudeCode: McpInvocationContext.McpClientCaller = {
  sessionId: "thread-access",
  label: "Claude Code",
  access: "full-access",
};
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: claudeCode,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const linksHint =
  "Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";

const readBare = (
  existing: ReadonlyArray<OrchestrationV2ThreadShell | ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) => {
  const shells = existing.map((shell) =>
    typeof shell === "string" ? liveThreadShell(shell) : shell,
  );
  return readThread(threadId).pipe(
    Effect.flip,
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
      }),
    ),
  );
};

it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
  Effect.gen(function* () {
    const error = yield* readBare([ThreadId.make(`mcp:${bareId}`)]);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`mcp:${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("points an attached thread's thread_ context id at the thread it names", () =>
  Effect.gen(function* () {
    const error = yield* readBare([bareId], client, ThreadId.make(`thread_${bareId}`));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("identifies the target and effective caller ceiling when a thread write is refused", () =>
  Effect.gen(function* () {
    for (const [runtimeMode, interactionMode, code] of [
      ["approval-required", "default", "runtime_mode_escalation_denied"],
      ["full-access", "plan", "interaction_mode_escalation_denied"],
      ["approval-required", "plan", "runtime_mode_escalation_denied"],
    ] as const) {
      const target = liveThreadShell(bareId, { runtimeMode: "full-access" });
      const error = yield* assertTargetWithinLimits({ runtimeMode, interactionMode }, target).pipe(
        Effect.flip,
      );

      expect(error.code).toBe(code);
      expect(error.message).toContain(bareId);
      expect(error.message).toContain("full-access/default");
      expect(error.message).toContain(`${runtimeMode}/${interactionMode}`);
      expect(error.message).not.toMatch(/child|parent mode/i);
    }
  }),
);

it.effect("identifies an external MCP client's permission limit in broadest-access refusals", () =>
  Effect.gen(function* () {
    const threads = {} as ThreadManagement.ThreadManagementService["Service"];
    const what = "start or change workflow runs, or read hook paths";

    const autoClient = yield* assertBroadestAccess(
      {
        scope: { ...client, client: { ...claudeCode, access: "auto" } },
        threads,
        caller: undefined,
        limits: { runtimeMode: "auto", interactionMode: "default" },
      },
      what,
    ).pipe(Effect.flip);
    expect(autoClient.code).toBe("capability_denied");
    expect(autoClient.message).toContain("This MCP client (Claude Code)");
    expect(autoClient.message).toContain("approved with auto access");
    expect(autoClient.message).toContain("full-access/default");
    expect(autoClient.message).toMatch(/thread's permission mode/i);
    expect(autoClient.message).toContain("Full access");

    const belowCeiling = yield* assertBroadestAccess(
      {
        scope: {
          ...client,
          runtimeModeCeiling: "auto",
          client: { ...claudeCode, access: "approval-required" },
        },
        threads,
        caller: undefined,
        limits: { runtimeMode: "approval-required", interactionMode: "default" },
      },
      what,
    ).pipe(Effect.flip);
    expect(belowCeiling.message).toContain("approved with approval-required access");
    expect(belowCeiling.message).toContain("auto/default");
    expect(belowCeiling.message).toContain("auto access");

    const narrowedRequest = yield* assertBroadestAccess(
      {
        scope: {
          ...client,
          runtimeModeCeiling: "auto",
          client: {
            ...claudeCode,
            access: "full-access",
            narrowedTo: { runtimeMode: "approval-required", interactionMode: "default" },
          },
        },
        threads,
        caller: undefined,
        limits: { runtimeMode: "approval-required", interactionMode: "default" },
      },
      what,
    ).pipe(Effect.flip);
    expect(narrowedRequest.message).toContain(
      "This MCP client (Claude Code) is limited to approval-required/default on this request",
    );
    expect(narrowedRequest.message).not.toContain("was approved with");

    const threadRefusal = yield* assertBroadestAccess(
      {
        scope: {
          ...client,
          client: undefined,
          thread: {
            threadId: bareId,
            providerSessionId: "provider-session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        },
        threads,
        caller: liveThreadShell(bareId, { runtimeMode: "auto" }),
        limits: { runtimeMode: "auto", interactionMode: "default" },
      },
      what,
    ).pipe(Effect.flip);
    expect(threadRefusal.message).toContain("Only a caller with full-access/default access");
    expect(threadRefusal.message).toContain("This caller is limited to auto/default.");
    expect(threadRefusal.message).not.toContain("MCP client");
  }),
);
