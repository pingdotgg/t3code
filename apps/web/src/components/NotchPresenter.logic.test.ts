import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildNotchThreads,
  NOTCH_MAX_THREADS,
  type NotchThreadInput,
  type NotchThreadShell,
} from "./NotchPresenter.logic";

const environmentId = EnvironmentId.make("env-1");

const running = {
  status: "running" as const,
  providerName: "Codex",
  providerInstanceId: ProviderInstanceId.make("codex"),
  activeRunId: "turn-1" as never,
  lastError: null,
  updatedAt: "2026-03-09T10:00:00.000Z",
};

function shell(id: string, overrides: Partial<NotchThreadShell> = {}): NotchThreadShell {
  return {
    environmentId,
    id: ThreadId.make(id),
    title: `Thread ${id}`,
    updatedAt: "2026-03-09T10:00:00.000Z",
    archivedAt: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    interactionMode: "default",
    latestRun: null,
    runtime: null,
    ...overrides,
  };
}

const input = (thread: NotchThreadShell, lastVisitedAt?: string): NotchThreadInput => ({
  thread,
  lastVisitedAt,
  project: "Website",
});

const completed = (id: string, completedAt: string) =>
  shell(id, {
    latestRun: {
      runId: "run-1" as never,
      status: "completed",
      requestedAt: null,
      startedAt: null,
      completedAt,
      assistantMessageId: null,
    },
  });

describe("buildNotchThreads", () => {
  it("puts threads that need the user ahead of finished and working ones", () => {
    const { threads } = buildNotchThreads(
      [
        input(shell("working", { runtime: running })),
        input(completed("done", "2026-03-09T11:00:00.000Z"), "2026-03-09T10:00:00.000Z"),
        input(shell("approval", { hasPendingApprovals: true })),
        input(shell("question", { hasPendingUserInput: true })),
      ],
      (label) => label,
    );
    expect(threads.map((thread) => [thread.threadId, thread.tone, thread.label])).toEqual([
      ["approval", "approval", "Pending Approval"],
      ["question", "input", "Awaiting Input"],
      ["done", "done", "Completed"],
      ["working", "working", "Working"],
    ]);
  });

  it("leaves out idle, already seen, archived, waiting, and offline threads", () => {
    const { threads, moreCount } = buildNotchThreads(
      [
        input(shell("idle")),
        input(completed("seen", "2026-03-09T10:00:00.000Z"), "2026-03-09T11:00:00.000Z"),
        input(shell("archived", { runtime: running, archivedAt: "2026-03-09T09:00:00.000Z" })),
        input(shell("waiting", { runtime: running, blockedOnThreadWait: true })),
        input(shell("offline", { runtime: running, connectionPhase: "offline" })),
      ],
      (label) => label,
    );
    expect(threads).toEqual([]);
    expect(moreCount).toBe(0);
  });

  it(`shows at most ${NOTCH_MAX_THREADS} threads and counts the rest`, () => {
    const inputs = Array.from({ length: NOTCH_MAX_THREADS + 2 }, (_, index) =>
      input(shell(`t${index}`, { runtime: running })),
    );
    const { threads, moreCount } = buildNotchThreads(inputs, (label) => label);
    expect(threads).toHaveLength(NOTCH_MAX_THREADS);
    expect(moreCount).toBe(2);
  });

  it("translates the status label", () => {
    const { threads } = buildNotchThreads(
      [input(shell("working", { runtime: running }))],
      (label) => `[${label}]`,
    );
    expect(threads[0]).toMatchObject({ label: "[Working]", project: "Website" });
  });
});
