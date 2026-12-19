import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";

import {
  asksToContinue,
  matchesHumanGate,
  MAX_NUDGES_SINCE_HUMAN,
  planSweep,
  STUCK_AFTER_MS,
  type SupervisorLedgerState,
  type SupervisorThreadFacts,
} from "./ThreadSupervisorClassifier.ts";

const NOW = 1_800_000_000_000;

const facts = (
  overrides: Partial<SupervisorThreadFacts> & { id: string },
): SupervisorThreadFacts => {
  const { id, ...rest } = overrides;
  return {
    threadId: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    title: id,
    status: "completed",
    latestRunId: `run-${id}`,
    isSubagent: false,
    parentPresent: true,
    readOnly: false,
    pendingRequestId: null,
    hasActionablePlan: false,
    snoozed: false,
    usageLimited: false,
    busyWithChildren: false,
    lastMessage: { role: "assistant", text: "Tests pass. Should I proceed with the refactor?" },
    cwd: `/repo/${id}`,
    updatedAtMs: NOW - 60_000,
    runsSinceHuman: 1,
    noProgressStreak: 0,
    ...rest,
  };
};

const plan = (
  threads: ReadonlyArray<SupervisorThreadFacts>,
  ledger: ReadonlyArray<[string, SupervisorLedgerState]> = [],
) =>
  planSweep({
    threads,
    ledger: new Map(ledger.map(([id, state]) => [ThreadId.make(id), state])),
    nowMs: NOW,
  });

describe("ThreadSupervisorClassifier", () => {
  it("nudges a thread that stopped only to ask permission to continue", () => {
    const [decision] = plan([facts({ id: "a" })]);
    expect(decision).toMatchObject({ classification: "FALSE_STOP", action: "NUDGE" });
  });

  it("treats a completed run with a pending question as a human gate, never a nudge", () => {
    const [decision] = plan([facts({ id: "a", pendingRequestId: "req-1" })]);
    expect(decision).toMatchObject({
      classification: "HUMAN_GATE",
      action: "ESCALATE",
      notify: true,
    });
  });

  it("escalates instead of nudging when the step needs a person", () => {
    for (const text of [
      "Build is green. Should I proceed and deploy to production?",
      "Pronto para o merge. Posso seguir?",
      "Want me to delete the old tables?",
      "Quer que eu envie o e-mail para o cliente?",
    ]) {
      const [decision] = plan([facts({ id: "a", lastMessage: { role: "assistant", text } })]);
      expect(decision?.action, text).toBe("ESCALATE");
      expect(decision?.classification, text).toBe("HUMAN_GATE");
    }
  });

  it("does nothing when the agent finished without asking", () => {
    const [decision] = plan([
      facts({ id: "a", lastMessage: { role: "assistant", text: "Done. All 42 tests pass." } }),
    ]);
    expect(decision).toMatchObject({ classification: "IDLE_ADVISORY", action: "NOOP" });
  });

  it("never wakes subagents, snoozed, read-only or limited threads", () => {
    const decisions = plan([
      facts({ id: "sub", isSubagent: true }),
      facts({ id: "snoozed", snoozed: true }),
      facts({ id: "ro", readOnly: true }),
      facts({ id: "limited", usageLimited: true }),
      facts({ id: "busy", busyWithChildren: true }),
    ]);
    expect(decisions.every((decision) => decision.action !== "NUDGE")).toBe(true);
  });

  it("nudges once per run and stops after the per-human cap", () => {
    const [again] = plan(
      [facts({ id: "a" })],
      [["a", { nudgedRunId: "run-a", nudgesSinceHuman: 1, alertFingerprint: null }]],
    );
    expect(again?.action).toBe("NOOP");

    const [capped] = plan(
      [facts({ id: "a", latestRunId: "run-a-4" })],
      [
        [
          "a",
          {
            nudgedRunId: "run-a-3",
            nudgesSinceHuman: MAX_NUDGES_SINCE_HUMAN,
            alertFingerprint: null,
          },
        ],
      ],
    );
    expect(capped).toMatchObject({ classification: "THRASHING", action: "THRASH_ALERT" });
  });

  it("flags runs that loop without changing files", () => {
    const [decision] = plan([facts({ id: "a", noProgressStreak: 4, runsSinceHuman: 4 })]);
    expect(decision).toMatchObject({ classification: "THRASHING", action: "THRASH_ALERT" });
  });

  it("flags two live threads in one directory and holds a nudge there", () => {
    const decisions = plan([
      facts({ id: "run1", status: "running", cwd: "/repo" }),
      facts({ id: "run2", status: "running", cwd: "/repo" }),
      facts({ id: "stopped", cwd: "/repo" }),
    ]);
    const byId = new Map(decisions.map((decision) => [decision.threadId, decision]));
    expect(byId.get(ThreadId.make("run1"))).toMatchObject({
      classification: "COLLISION",
      collidesWith: ["run2"],
    });
    expect(byId.get(ThreadId.make("stopped"))).toMatchObject({
      classification: "FALSE_STOP",
      action: "NOOP",
    });
  });

  it("resumes only the longest-waiting of two false stops sharing a directory", () => {
    const decisions = plan([
      facts({ id: "newer", cwd: "/repo", updatedAtMs: NOW - 1_000 }),
      facts({ id: "older", cwd: "/repo", updatedAtMs: NOW - 9_000 }),
    ]);
    expect(decisions.map((decision) => [decision.threadId, decision.action])).toEqual([
      ["newer", "NOOP"],
      ["older", "NUDGE"],
    ]);
  });

  it("reports a stuck run and an orphaned subagent", () => {
    const decisions = plan([
      facts({ id: "stuck", status: "running", updatedAtMs: NOW - STUCK_AFTER_MS - 1 }),
      facts({ id: "orphan", status: "running", isSubagent: true, parentPresent: false }),
    ]);
    expect(decisions.map((decision) => decision.classification)).toEqual([
      "STUCK_OR_ORPHANED",
      "STUCK_OR_ORPHANED",
    ]);
  });

  it("notifies only when the block is new or changed", () => {
    const [first] = plan([facts({ id: "a", pendingRequestId: "req-1" })]);
    expect(first?.notify).toBe(true);
    const [repeat] = plan(
      [facts({ id: "a", pendingRequestId: "req-1" })],
      [["a", { nudgedRunId: null, nudgesSinceHuman: 0, alertFingerprint: first!.fingerprint }]],
    );
    expect(repeat?.notify).toBe(false);
    const [changed] = plan(
      [facts({ id: "a", pendingRequestId: "req-2" })],
      [["a", { nudgedRunId: null, nudgesSinceHuman: 0, alertFingerprint: first!.fingerprint }]],
    );
    expect(changed?.notify).toBe(true);
  });

  it("recognizes continue questions in English and Portuguese only near the end", () => {
    expect(asksToContinue("Want me to proceed?")).toBe(true);
    expect(asksToContinue("Fiz a primeira parte. Posso seguir com a segunda?")).toBe(true);
    expect(asksToContinue("Should I proceed. I already did.")).toBe(false);
    expect(asksToContinue(`Should I proceed? ${"x".repeat(700)}`)).toBe(false);
    expect(matchesHumanGate("ready to deploy")).toBe(true);
    expect(matchesHumanGate("the merge sort is faster now")).toBe(true);
    expect(matchesHumanGate("tests pass")).toBe(false);
  });
});
