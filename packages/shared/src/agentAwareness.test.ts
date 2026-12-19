import { describe, expect, it } from "@effect/vitest";

import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  Project,
  ThreadId,
} from "@t3tools/contracts";
import { ProviderInstanceId, RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { projectThreadAwarenessV2, subagentUserWait } from "./agentAwareness.ts";

const NOW = "2026-05-22T12:00:00.000Z";

const project = {
  title: "t3code",
} satisfies Pick<Project, "title">;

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

  it.each(["completed", "cancelled", "interrupted", "idle", "queued", "rolled_back"] as const)(
    "restores a snoozed %s inbox row until its wake is acknowledged",
    (status) => {
      const snoozedUntil = DateTime.makeUnsafe("2026-05-22T13:00:00.000Z");
      const base = {
        environmentId: "env-1" as EnvironmentId,
        project,
        now: Date.parse("2026-05-22T13:01:00.000Z"),
        thread: { ...v2Thread({ status }), snoozedUntil, lastVisitedAt: updatedAt },
      };
      expect(projectThreadAwarenessV2(base)).toMatchObject({
        phase: "woke",
        headline: "Snooze ended",
        retained: true,
        updatedAt: "2026-05-22T13:00:00.000Z",
      });
      expect(projectThreadAwarenessV2({ ...base, now: Date.parse(NOW) })).toBeNull();
      expect(
        projectThreadAwarenessV2({ ...base, thread: { ...base.thread, archivedAt: updatedAt } }),
      ).toBeNull();
      expect(
        projectThreadAwarenessV2({
          ...base,
          thread: { ...base.thread, settledOverride: "settled" },
        }),
      ).toBeNull();
      if (status === "completed") {
        expect(
          projectThreadAwarenessV2({
            ...base,
            thread: { ...base.thread, latestRunCompletedAt: snoozedUntil },
          }),
        ).toMatchObject({ phase: "completed", unread: true });
      }
      for (const visit of [snoozedUntil, DateTime.makeUnsafe("2026-05-22T13:01:00.000Z")]) {
        expect(
          projectThreadAwarenessV2({ ...base, thread: { ...base.thread, lastVisitedAt: visit } })
            ?.phase ?? null,
        ).toBe(status === "completed" ? "completed" : null);
      }
      expect(
        projectThreadAwarenessV2({ ...base, thread: { ...base.thread, snoozedUntil: null } })
          ?.phase ?? null,
      ).toBe(status === "completed" ? "completed" : null);
      expect(
        projectThreadAwarenessV2({ ...base, thread: { ...base.thread, lastVisitedAt: null } })
          ?.phase,
      ).toBe("woke");
    },
  );

  it.each([
    { visit: null, unread: false },
    { visit: "2026-05-22T11:59:00.000Z", unread: true },
    { visit: NOW, unread: false },
    { visit: "2026-05-22T12:01:00.000Z", unread: false },
  ])("projects the desktop completion read state: $visit", ({ visit, unread }) => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        thread: {
          ...v2Thread({ status: "completed" }),
          latestRunCompletedAt: updatedAt,
          lastVisitedAt: visit === null ? null : DateTime.makeUnsafe(visit),
        },
      }),
    ).toMatchObject({ phase: "completed", unread, completedAt: NOW, retained: true });
  });

  it.each([
    { kind: "user_input", createdAt: "2026-05-22T11:59:00.000Z", phase: null },
    { kind: "user_input", createdAt: "2026-05-22T12:01:00.000Z", phase: "waiting_for_input" },
    { kind: "command", createdAt: "2026-05-22T11:59:00.000Z", phase: "waiting_for_approval" },
  ] as const)(
    "matches the inbox for a $kind request created $createdAt during a snooze",
    ({ kind, createdAt, phase }) => {
      const state = projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        now: Date.parse("2026-05-22T12:02:00.000Z"),
        thread: {
          ...v2Thread({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request-snoozed"),
              kind,
              createdAt: DateTime.makeUnsafe(createdAt),
            },
          }),
          snoozedAt: updatedAt,
          snoozedUntil: DateTime.makeUnsafe("2026-05-22T14:00:00.000Z"),
        },
      });
      expect(state?.phase ?? null).toBe(phase);
    },
  );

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

  it("lets a side chat's wait on the user reach its parent, but not its own cards", () => {
    const sideChat = (overrides: Parameters<typeof v2Thread>[0]) =>
      subagentUserWait({
        creationSource: "web",
        ...v2Thread({
          lineage: {
            rootThreadId: "parent" as ThreadId,
            parentThreadId: "parent" as ThreadId,
            relationshipToParent: "fork",
            sideChat: true,
          },
          ...overrides,
        }),
      });
    expect(
      sideChat({
        status: "completed",
        pendingBackgroundTasks: [
          { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
        ],
      }),
    ).toEqual({ id: "background:login", waitsForInput: true });
    expect(
      sideChat({
        activityRunStatus: "running",
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("side-chat-approval"),
          kind: "command",
          createdAt: updatedAt,
          blocking: true,
        },
      }),
    ).toBeNull();
  });

  it("keeps a subagent's link card waiting on the user after its run ends", () => {
    const finishedChild = (userOnly: boolean) =>
      subagentUserWait({
        creationSource: "mcp",
        ...v2Thread({
          status: "completed",
          activityRunStatus: null,
          lineage: {
            rootThreadId: "parent" as ThreadId,
            parentThreadId: "parent" as ThreadId,
            relationshipToParent: "subagent",
          },
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-link-card"),
            kind: "user_input",
            createdAt: updatedAt,
            userOnly,
          },
        }),
      });
    expect(finishedChild(true)).toEqual({ id: "request-link-card", waitsForInput: true });
    // An ordinary question from a finished subagent still does not reach the user.
    expect(finishedChild(false)).toBeNull();
  });

  it("still reports outcomes for threads stored with a null delegatedFrom", () => {
    expect(
      projectThreadAwarenessV2({
        environmentId: "env-1" as EnvironmentId,
        project,
        // MCP-launched threads store `delegatedFrom: null` at runtime.
        thread: { ...v2Thread({ status: "completed" }), delegatedFrom: null as never },
      })?.phase,
    ).toBe("completed");
  });

  it.each([
    ["completed", "completed", false],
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
    [
      "a command the agent waits on",
      "running",
      [{ taskId: "tests", kind: "command", awaited: true }],
    ],
    [
      "a sign-in only the user can approve",
      "waiting_for_input",
      [{ taskId: "login", kind: "command", awaited: true, needsUserAction: true }],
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
