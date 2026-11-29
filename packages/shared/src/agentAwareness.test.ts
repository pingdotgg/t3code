import { describe, expect, it } from "@effect/vitest";

import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  PluginRun,
  PluginRunAttention,
  PluginRunRoleState,
  Project,
  ThreadId,
} from "@t3tools/contracts";
import { ProviderInstanceId, RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  projectRunAttentionAwareness,
  projectThreadAwarenessV2,
  runAttentionClearedSlugs,
} from "./agentAwareness.ts";

const NOW = "2026-05-22T12:00:00.000Z";

const project = {
  title: "t3code",
} satisfies Pick<Project, "title">;

const SUPERVISOR = "supervisor" as ThreadId;
const DRIVER = "driver" as ThreadId;
const OLD_SUPERVISOR = "old-supervisor" as ThreadId;
const role = (role: PluginRunRoleState["role"], threadId: ThreadId | null) =>
  ({
    role,
    sessionId: null,
    threadId,
    incarnation: 1,
    incarnations: 1,
    threadIds: [],
    model: role === "supervisor" ? "Opus" : "Sonnet",
    name: null,
    paneId: null,
    attachCommand: null,
  }) satisfies PluginRunRoleState;
const run: PluginRun = {
  slug: "phone-run",
  dir: "/workspace/phone-run",
  state: "running",
  stateReason: "Private pair state reason",
  stateAt: null,
  admission: "open",
  done: false,
  needsPersonCount: 0,
  flags: [],
  flagsAt: null,
  lastCheckIn: null,
  spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
  roles: { driver: role("driver", DRIVER), supervisor: role("supervisor", SUPERVISOR) },
  messages: [],
  updatedAt: "2026-05-21T12:00:00.000Z",
  closedAt: null,
};

describe("projectRunAttentionAwareness", () => {
  it.each([
    ["needs-you", "Phone Run needs you", "Run needs you", "A decision is waiting for you."],
    ["degraded", "Phone Run degraded", "Run degraded", "The run reported a problem."],
  ] as const)(
    "projects %s with fixed copy and the current supervisor",
    (kind, title, headline, detail) => {
      expect(
        projectRunAttentionAwareness({
          environmentId: "env-1" as EnvironmentId,
          attention: { slug: run.slug, kind, threadId: null, at: NOW },
          run,
          initiativeTitle: "Phone Run",
          projectTitle: "t3code",
        }),
      ).toEqual({
        environmentId: "env-1",
        threadId: "supervisor",
        projectTitle: "t3code",
        threadTitle: title,
        phase: "waiting_for_input",
        headline,
        detail,
        modelTitle: "Opus",
        updatedAt: NOW,
        deepLink: "/threads/env-1/supervisor",
      });
    },
  );

  it.each([
    {
      name: "uses the attention thread even when the role threads differ",
      kind: "needs-you",
      attentionThread: "attention/1" as ThreadId,
      roles: run.roles,
      initiativeTitle: "Phone Run",
      expected: {
        threadId: "attention/1",
        threadTitle: "Phone Run needs you",
        modelTitle: "Opus",
        deepLink: "/threads/env%2F1/attention%2F1",
      },
    },
    {
      name: "uses the driver and the default supervisor model when the supervisor is missing",
      kind: "needs-you",
      attentionThread: null,
      roles: { ...run.roles, supervisor: { ...role("supervisor", null), model: null } },
      initiativeTitle: null,
      expected: {
        threadId: "driver",
        threadTitle: "phone-run needs you",
        modelTitle: "Claude",
        deepLink: "/threads/env%2F1/driver",
      },
    },
    {
      name: "keeps an empty initiative title rather than replacing it with the slug",
      kind: "degraded",
      attentionThread: null,
      roles: run.roles,
      initiativeTitle: "",
      expected: { threadTitle: " degraded" },
    },
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly kind: PluginRunAttention["kind"];
    readonly attentionThread: ThreadId | null;
    readonly roles: PluginRun["roles"];
    readonly initiativeTitle: string | null;
    readonly expected: object;
  }>)("$name", ({ kind, attentionThread, roles, initiativeTitle, expected }) => {
    expect(
      projectRunAttentionAwareness({
        environmentId: "env/1" as EnvironmentId,
        attention: { slug: run.slug, kind, threadId: attentionThread, at: NOW },
        run: { ...run, roles },
        initiativeTitle,
        projectTitle: "t3code",
      }),
    ).toMatchObject(expected);
  });

  it.each([
    ["done", run.roles],
    ["needs-you", { driver: role("driver", null), supervisor: role("supervisor", null) }],
    ["degraded", { driver: role("driver", null), supervisor: role("supervisor", null) }],
  ] as const)("suppresses %s when done or when both role threads are missing", (kind, roles) => {
    expect(
      projectRunAttentionAwareness({
        environmentId: "env-1" as EnvironmentId,
        attention: { slug: run.slug, kind, threadId: null, at: NOW },
        run: { ...run, roles },
        initiativeTitle: "Phone Run",
        projectTitle: "t3code",
      }),
    ).toBeNull();
  });
});

describe("runAttentionClearedSlugs", () => {
  const needy = { ...run, needsPersonCount: 1 };
  const degraded = { ...run, state: "degraded" } as const;
  const closed = { ...needy, state: "closed" } as const;
  const SLUG = run.slug;

  it.each([
    ["person count reaches zero", [needy], [run], [SLUG]],
    ["person count falls below zero", [needy], [{ ...run, needsPersonCount: -1 }], [SLUG]],
    ["person count decreases but stays positive", [{ ...run, needsPersonCount: 2 }], [needy], []],
    ["person count reaches zero while degraded", [needy], [degraded], []],
    ["degradation clears while a person is still needed", [degraded], [needy], []],
    ["degradation clears", [degraded], [run], [SLUG]],
    ["both conditions clear", [{ ...degraded, needsPersonCount: 1 }], [run], [SLUG]],
    ["already clear", [run], [run], []],
    ["negative previous count", [{ ...run, needsPersonCount: -1 }], [run], []],
    ["no snapshots contain runs", [], [], []],
    ["run first appears", [], [run], []],
    ["run closes while a person is still counted", [needy], [closed], [SLUG]],
    ["run closes while degraded", [degraded], [{ ...degraded, state: "closed" }], [SLUG]],
    ["run was already closed", [closed], [run], []],
    ["run disappears", [needy], [], [SLUG]],
    ["run that was fine disappears", [run], [], []],
    ["run is replaced by a different slug", [needy], [{ ...run, slug: "other-run" }], [SLUG]],
    [
      "current role threads change or go missing",
      [{ ...needy, roles: { ...run.roles, supervisor: role("supervisor", OLD_SUPERVISOR) } }],
      [{ ...run, roles: { supervisor: role("supervisor", null), driver: role("driver", null) } }],
      [SLUG],
    ],
    [
      "snapshot reordered",
      [needy, { ...run, slug: "other-run" }],
      [{ ...run, slug: "other-run", needsPersonCount: 1 }, run],
      [SLUG],
    ],
  ] satisfies ReadonlyArray<
    readonly [string, ReadonlyArray<PluginRun>, ReadonlyArray<PluginRun>, ReadonlyArray<string>]
  >)("resolves clears by slug when %s", (_name, previous, next, expected) => {
    expect(runAttentionClearedSlugs(previous, next)).toEqual(expected);
  });
});

describe("projectThreadAwarenessV2", () => {
  const updatedAt = DateTime.makeUnsafe(NOW);
  const v2Thread = (
    overrides: Partial<
      Pick<
        OrchestrationV2ThreadShell,
        | "activityRunStatus"
        | "latestRunBackgroundWake"
        | "latestRunStopRequested"
        | "status"
        | "pendingBackgroundTasks"
        | "pendingRuntimeRequest"
        | "lineage"
        | "settledOverride"
      >
    > = {},
  ) => ({
    id: "thread-2" as ThreadId,
    lineage: {
      rootThreadId: "thread-2" as ThreadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    title: "Integrate orchestration",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    status: "running" as const,
    pendingRuntimeRequest: null,
    settledOverride: null,
    updatedAt,
    ...overrides,
  });

  it("does not announce completion after a manual stop", () => {
    const input = {
      environmentId: "env-1" as EnvironmentId,
      project,
      thread: v2Thread({ status: "completed" }),
    };
    expect(projectThreadAwarenessV2(input)?.phase).toBe("completed");
    expect(
      projectThreadAwarenessV2({
        ...input,
        thread: { ...input.thread, latestRunStopRequested: true },
      }),
    ).toBeNull();
  });

  it.each([
    ["holds a wake run", true, [{ taskId: "watch", kind: "monitor" as const }], "running"],
    ["completes a wake run once its monitor ends", true, [], "completed"],
    [
      "holds a wake run while a monitor remains beside other work",
      true,
      [
        { taskId: "build", kind: "command" as const },
        { taskId: "watch", kind: "monitor" as const },
      ],
      "running",
    ],
    [
      "completes a wake run with only a command pending",
      true,
      [{ taskId: "build", kind: "command" as const }],
      "completed",
    ],
    [
      "completes a run the user started",
      false,
      [{ taskId: "watch", kind: "monitor" as const }],
      "completed",
    ],
  ] as const)("%s while a monitor wakes the thread", (_, latestRunBackgroundWake, tasks, phase) => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({
          status: "completed",
          latestRunBackgroundWake,
          pendingBackgroundTasks: [...tasks],
        }),
      })?.phase,
    ).toBe(phase);
  });

  it.each([
    ["running", "subagent"],
    ["completed", "subagent"],
    ["failed", "subagent"],
    ["running", "side chat"],
  ] as const)("does not publish %s %s activity", (status, kind) => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({
          status,
          lineage: {
            rootThreadId: "parent" as ThreadId,
            parentThreadId: "parent" as ThreadId,
            ...(kind === "subagent"
              ? { relationshipToParent: "subagent" }
              : { relationshipToParent: "fork", sideChat: true }),
          },
        }),
      }),
    ).toBeNull();
  });

  it("keeps an older activity run visible over a newer cancelled run", () => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({ status: "cancelled", activityRunStatus: "running" }),
      }),
    ).toMatchObject({ phase: "running", headline: "Agent is working" });
  });

  it.each([
    ["completed", "completed", false],
    ["failed", "failed", false],
    ["monitor-held", "completed", true],
  ] as const)("removes settled %s work", (_, status, latestRunBackgroundWake) => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({
          status,
          settledOverride: "settled",
          latestRunBackgroundWake,
          pendingBackgroundTasks: [{ taskId: "watch", kind: "monitor" }],
        }),
      }),
    ).toBeNull();
  });

  it.each(["starting", "running", "waiting"] as const)(
    "keeps settled %s work visible",
    (status) => {
      expect(
        projectThreadAwarenessV2({
          environmentId: "env-1" as EnvironmentId,
          project,
          thread: v2Thread({ status, settledOverride: "settled" }),
        }),
      ).toMatchObject({ phase: status === "starting" ? "starting" : "running" });
    },
  );

  it.each(["user_input", "command"] as const)(
    "keeps a settled terminal thread with a pending %s request",
    (kind) => {
      expect(
        projectThreadAwarenessV2({
          environmentId: "env-1" as EnvironmentId,
          project,
          thread: v2Thread({
            status: "completed",
            settledOverride: "settled",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request-settled"),
              kind,
              createdAt: updatedAt,
            },
          }),
        }),
      ).toMatchObject({
        phase: kind === "user_input" ? "waiting_for_input" : "waiting_for_approval",
      });
    },
  );

  it("keeps settled work held open by an awaited monitor", () => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({
          status: "completed",
          settledOverride: "settled",
          pendingBackgroundTasks: [{ taskId: "watch", kind: "monitor", awaited: true }],
        }),
      }),
    ).toMatchObject({ phase: "running" });
  });

  it.each([
    ["only a dev server", "completed", [{ taskId: "dev", kind: "command" }]],
    ["a dev server's watchdog monitor", "completed", [{ taskId: "watch", kind: "monitor" }]],
    [
      "a command the agent waits on",
      "running",
      [{ taskId: "tests", kind: "command", awaited: true }],
    ],
    [
      "a dev server and a subagent",
      "running",
      [
        { taskId: "dev", kind: "command" },
        { taskId: "review", kind: "subagent" },
      ],
    ],
  ] as const)("reports a completed run waiting on %s as %s", (_case, phase, tasks) => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({ status: "completed", pendingBackgroundTasks: tasks }),
      }),
    ).toMatchObject({ phase });
  });

  it("reports an async question as input while the run keeps working", () => {
    const input = {
      environmentId: "env-1" as EnvironmentId,
      project,
      thread: v2Thread({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request-async"),
          kind: "user_input",
          createdAt: updatedAt,
          blocking: false,
        },
      }),
    };
    expect(projectThreadAwarenessV2(input)).toMatchObject({
      phase: "waiting_for_input",
      headline: "Waiting for input",
    });
  });

  it("does not present authentication refreshes as user approvals", () => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: v2Thread({
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-auth-refresh"),
            kind: "auth_refresh",
            createdAt: updatedAt,
          },
        }),
      }),
    ).toMatchObject({ phase: "running", headline: "Agent is working" });
  });
});
