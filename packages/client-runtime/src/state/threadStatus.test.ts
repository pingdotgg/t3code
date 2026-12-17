import { ProviderInstanceId, RunId, RuntimeRequestId } from "@t3tools/contracts";
import { mSource, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadRuntimeSummary } from "./models.ts";
import { v2Now } from "./orchestrationV2TestFixtures.ts";
import { THREAD_STATUS_TEXT } from "./threadActivityAnnouncement.ts";
import {
  resolveSideChatStatus,
  resolveSideChatsAttention,
  sideChatStatusLabel,
  type ThreadListStatusInput,
} from "./threadStatus.ts";

function makeRuntime(status: ThreadRuntimeSummary["status"]): ThreadRuntimeSummary {
  return {
    status,
    activeRunId:
      status === "preparing" ||
      status === "queued" ||
      status === "starting" ||
      status === "running" ||
      status === "waiting"
        ? RunId.make("run-active")
        : null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: "2026-06-20T00:00:00.000Z",
  };
}

function makeSideChat(overrides: Partial<ThreadListStatusInput> = {}): ThreadListStatusInput {
  return {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    pendingBackgroundTasks: [],
    source: { pendingRuntimeRequest: null },
    ...overrides,
  };
}

describe("resolveSideChatStatus", () => {
  it("resolves approval, action, input, request, running, and idle in priority order", () => {
    const running = makeRuntime("running");
    const userActionTask = [
      {
        taskId: "login",
        kind: "command" as const,
        awaited: true as const,
        needsUserAction: true as const,
      },
    ];
    const userInputRequest = {
      id: RuntimeRequestId.make("question-1"),
      kind: "user_input" as const,
      createdAt: v2Now,
    };

    expect(
      resolveSideChatStatus(
        makeSideChat({
          hasPendingApprovals: true,
          hasPendingUserInput: true,
          pendingBackgroundTasks: userActionTask,
          pendingGuestMessageCount: 2,
          runtime: running,
          remoteWorking: true,
        }),
      ),
    ).toBe("approval");

    expect(
      resolveSideChatStatus(
        makeSideChat({
          pendingSubagentRequest: "approval",
          hasPendingUserInput: true,
          runtime: running,
        }),
      ),
    ).toBe("approval");

    expect(
      resolveSideChatStatus(
        makeSideChat({
          hasPendingUserInput: true,
          pendingBackgroundTasks: userActionTask,
          pendingGuestMessageCount: 2,
          runtime: running,
        }),
      ),
    ).toBe("action");

    expect(
      resolveSideChatStatus(
        makeSideChat({
          hasPendingUserInput: true,
          pendingBackgroundTasks: userActionTask,
          source: { pendingRuntimeRequest: userInputRequest },
          pendingGuestMessageCount: 2,
          runtime: running,
        }),
      ),
    ).toBe("input");

    expect(
      resolveSideChatStatus(
        makeSideChat({
          pendingSubagentRequest: "user_input",
          pendingGuestMessageCount: 2,
          runtime: running,
        }),
      ),
    ).toBe("input");

    expect(
      resolveSideChatStatus(
        makeSideChat({
          pendingGuestMessageCount: 1,
          runtime: running,
        }),
      ),
    ).toBe("request");

    for (const activeStatus of ["preparing", "queued", "starting", "running", "waiting"] as const) {
      expect(resolveSideChatStatus(makeSideChat({ runtime: makeRuntime(activeStatus) }))).toBe(
        "running",
      );
    }

    expect(resolveSideChatStatus(makeSideChat())).toBeNull();
    expect(resolveSideChatStatus(makeSideChat({ runtime: makeRuntime("completed") }))).toBeNull();
    expect(resolveSideChatStatus(makeSideChat({ runtime: makeRuntime("failed") }))).toBeNull();
  });

  it("returns null for a completed side chat with an idle runtime and no pending request", () => {
    expect(resolveSideChatStatus(makeSideChat({ runtime: makeRuntime("idle") }))).toBeNull();
  });

  it("returns running when remoteWorking is true even if runtime is null", () => {
    expect(resolveSideChatStatus(makeSideChat({ runtime: null, remoteWorking: true }))).toBe(
      "running",
    );
  });
});

describe("sideChatStatusLabel", () => {
  it("maps each side chat status to the shared thread status text", () => {
    expect(sideChatStatusLabel("approval")).toBe("Needs approval");
    expect(sideChatStatusLabel("input")).toBe("Needs your input");
    expect(sideChatStatusLabel("action")).toBe("Needs your input");
    expect(sideChatStatusLabel("request")).toBe("Needs your input");
    expect(sideChatStatusLabel("running")).toBe("Working");
    expect(sideChatStatusLabel(null)).toBeNull();
  });

  it("resolves labels through the provided message resolver using THREAD_STATUS_TEXT", () => {
    const seen: unknown[] = [];
    const customResolve: M = ((message: Parameters<M>[0]) => {
      seen.push(message);
      return `[t:${mSource(message)}]`;
    }) as M;

    expect(sideChatStatusLabel("approval", customResolve)).toBe("[t:Needs approval]");
    expect(sideChatStatusLabel("input", customResolve)).toBe("[t:Needs your input]");
    expect(sideChatStatusLabel("action", customResolve)).toBe("[t:Needs your input]");
    expect(sideChatStatusLabel("request", customResolve)).toBe("[t:Needs your input]");
    expect(sideChatStatusLabel("running", customResolve)).toBe("[t:Working]");
    expect(sideChatStatusLabel(null, customResolve)).toBeNull();

    expect(seen).toEqual([
      THREAD_STATUS_TEXT.approval,
      THREAD_STATUS_TEXT.input,
      THREAD_STATUS_TEXT.input,
      THREAD_STATUS_TEXT.input,
      THREAD_STATUS_TEXT.working,
    ]);
  });
});

describe("resolveSideChatsAttention", () => {
  it("prioritizes approval over input, action, and request and ignores running or idle side chats", () => {
    const approval = makeSideChat({ hasPendingApprovals: true });
    const input = makeSideChat({ hasPendingUserInput: true });
    const action = makeSideChat({
      hasPendingUserInput: true,
      pendingBackgroundTasks: [
        { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
      ],
    });
    const request = makeSideChat({ pendingGuestMessageCount: 1 });
    const running = makeSideChat({ runtime: makeRuntime("running") });
    const remote = makeSideChat({ remoteWorking: true });
    const idle = makeSideChat({ runtime: makeRuntime("idle") });

    expect(resolveSideChatsAttention([input, approval])).toBe("approval");
    expect(resolveSideChatsAttention([approval, input])).toBe("approval");
    expect(resolveSideChatsAttention([running, action, approval])).toBe("approval");

    expect(resolveSideChatsAttention([running, input, idle])).toBe("input");
    expect(resolveSideChatsAttention([running, action])).toBe("input");
    expect(resolveSideChatsAttention([idle, request])).toBe("input");

    expect(resolveSideChatsAttention([])).toBeNull();
    expect(resolveSideChatsAttention([running, remote, idle])).toBeNull();
  });
});
