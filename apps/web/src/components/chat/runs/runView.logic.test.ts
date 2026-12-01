import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
  type ConnectionCatalogEntry,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import type { RunSpendView, RunStatus } from "@t3tools/client-runtime/runs/presentation";
import {
  CliSessionError,
  EnvironmentId,
  PluginCardError,
  ThreadId,
  type DesktopSshEnvironmentTarget,
  type PluginLiveDecision,
  type PluginLiveState,
  type PluginRun,
  type PluginRunRoleState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  currentRoleThread,
  commandForEnvironment,
  runBudget,
  closePairOutcome,
  runCommandOutcome,
  runMenuEntries,
  statusCardLines,
  toRunConnection,
  wavesMerged,
} from "./runView.logic";

const environmentId = EnvironmentId.make("environment-1");
const at = "2026-11-28T12:00:00.000Z";
const driverThread = ThreadId.make("driver-2");
const oldDriverThread = ThreadId.make("driver-1");
const supervisorThread = ThreadId.make("supervisor-1");

const driver: PluginRunRoleState = {
  role: "driver",
  sessionId: "driver-session",
  threadId: driverThread,
  incarnation: 2,
  incarnations: 2,
  threadIds: [oldDriverThread, driverThread],
  model: null,
  name: null,
  paneId: "%1",
  attachCommand: "tmux attach -t main:rc-driver",
};
const run: PluginRun = {
  slug: "checkout",
  dir: "/work/checkout",
  state: "running",
  stateReason: null,
  stateAt: null,
  admission: "open",
  done: false,
  needsPersonCount: 0,
  flags: [],
  flagsAt: null,
  lastCheckIn: null,
  spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
  roles: {
    driver,
    supervisor: {
      ...driver,
      role: "supervisor",
      sessionId: "supervisor-session",
      threadId: supervisorThread,
      incarnation: 1,
      incarnations: 1,
      threadIds: [supervisorThread],
      paneId: "%2",
      attachCommand: "tmux attach -t main:rc-super",
    },
  },
  messages: [],
  updatedAt: at,
  closedAt: null,
};
const live: PluginLiveState = {
  asOf: at,
  initiatives: [],
  children: [],
  decisions: [],
  waitingThreadIds: [],
};
const running: RunStatus = {
  kind: "running",
  flagCount: 0,
  resumesAt: null,
  lastSeenAt: null,
  stale: false,
};

describe("toRunConnection", () => {
  it.each<[EnvironmentConnectionPhase, ReturnType<typeof toRunConnection>]>([
    ["connected", { kind: "connected" }],
    ["connecting", { kind: "reconnecting" }],
    ["reconnecting", { kind: "reconnecting" }],
    ["available", { kind: "offline", lastSeenAt: at }],
    ["offline", { kind: "offline", lastSeenAt: at }],
    ["error", { kind: "offline", lastSeenAt: at }],
    ["unsupported", { kind: "offline", lastSeenAt: at }],
  ])("maps %s", (phase, expected) => {
    expect(toRunConnection({ phase, error: null, traceId: null }, at)).toEqual(expected);
  });

  it("keeps an unknown last-seen time when no snapshot arrived", () => {
    expect(toRunConnection({ phase: "offline", error: null, traceId: null }, null)).toEqual({
      kind: "offline",
      lastSeenAt: null,
    });
  });
});

describe("commandForEnvironment", () => {
  const entry = (
    target: ConnectionCatalogEntry["target"],
    profile: ConnectionCatalogEntry["profile"] = Option.none(),
  ): ConnectionCatalogEntry => ({ target, profile, enabled: true });
  const sshEntry = (target: DesktopSshEnvironmentTarget): ConnectionCatalogEntry =>
    entry(
      new SshConnectionTarget({ environmentId, label: "devbox", connectionId: "ssh-1" }),
      Option.some(
        new SshConnectionProfile({
          connectionId: "ssh-1",
          environmentId,
          label: "devbox",
          target,
        }),
      ),
    );
  const ssh = sshEntry({ alias: "devbox", hostname: "devbox.lan", username: "dev", port: 22 });

  it("copies the command verbatim for the primary environment", () => {
    const primary = entry(
      new PrimaryConnectionTarget({
        environmentId,
        label: "This Mac",
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
      }),
    );
    expect(commandForEnvironment("tmux attach -t main:rc-driver", primary)).toEqual({
      command: "tmux attach -t main:rc-driver",
      runsOnThisMachine: true,
    });
  });

  it("copies the command verbatim for a desktop-local backend", () => {
    const local = entry(
      new BearerConnectionTarget({ environmentId, label: "Local", connectionId: "local:b1" }),
    );
    expect(commandForEnvironment("tmux attach", local)).toEqual({
      command: "tmux attach",
      runsOnThisMachine: true,
    });
  });

  it("wraps the command in ssh -t with the saved user, port and alias and single quotes", () => {
    expect(commandForEnvironment("tmux attach -t main:rc-driver", ssh)).toEqual({
      command: "ssh -t -p 22 dev@devbox 'tmux attach -t main:rc-driver'",
      runsOnThisMachine: true,
    });
  });

  it("escapes single quotes inside the quoted command", () => {
    expect(commandForEnvironment("tmux attach -t 'my pair'", ssh)).toEqual({
      command: "ssh -t -p 22 dev@devbox 'tmux attach -t '\\''my pair'\\'''",
      runsOnThisMachine: true,
    });
  });

  it.each<[string, DesktopSshEnvironmentTarget, string]>([
    [
      "neither user nor port",
      { alias: "devbox", hostname: "devbox.lan", username: null, port: null },
      "ssh -t devbox 'tmux attach'",
    ],
    [
      "a port but no user",
      { alias: "devbox", hostname: "devbox.lan", username: null, port: 2222 },
      "ssh -t -p 2222 devbox 'tmux attach'",
    ],
    [
      "a user but no port",
      { alias: "devbox", hostname: "devbox.lan", username: "dev", port: null },
      "ssh -t dev@devbox 'tmux attach'",
    ],
    [
      "a user that differs from the alias's own user",
      { alias: "devbox", hostname: "devbox.lan", username: "work", port: null },
      "ssh -t work@devbox 'tmux attach'",
    ],
    [
      "an empty user, which is not prefixed",
      { alias: "devbox", hostname: "devbox.lan", username: "", port: null },
      "ssh -t devbox 'tmux attach'",
    ],
    [
      "a blank alias, which falls back to the hostname",
      { alias: "  ", hostname: "devbox.lan", username: null, port: null },
      "ssh -t devbox.lan 'tmux attach'",
    ],
    [
      "a blank alias with a user and port, which falls back to the hostname",
      { alias: "", hostname: "devbox.lan", username: "dev", port: 22 },
      "ssh -t -p 22 dev@devbox.lan 'tmux attach'",
    ],
  ])("builds the attach command from %s", (_label, target, expected) => {
    expect(commandForEnvironment("tmux attach", sshEntry(target))).toEqual({
      command: expected,
      runsOnThisMachine: true,
    });
  });

  it("says it runs elsewhere when the saved SSH target has neither alias nor hostname", () => {
    expect(
      commandForEnvironment(
        "tmux attach",
        sshEntry({ alias: " ", hostname: "", username: "dev", port: 22 }),
      ),
    ).toEqual({ command: "tmux attach", runsOnThisMachine: false });
  });

  it("copies verbatim when the SSH environment has no saved profile yet", () => {
    const unprofiled = entry(
      new SshConnectionTarget({ environmentId, label: "devbox", connectionId: "ssh-1" }),
    );
    expect(commandForEnvironment("tmux attach", unprofiled)).toEqual({
      command: "tmux attach",
      runsOnThisMachine: false,
    });
  });

  it("copies verbatim and says it runs elsewhere for a relay environment", () => {
    const relay = entry(new RelayConnectionTarget({ environmentId, label: "devbox" }));
    expect(commandForEnvironment("tmux attach", relay)).toEqual({
      command: "tmux attach",
      runsOnThisMachine: false,
    });
  });

  it("copies verbatim and says it runs elsewhere for a remote bearer environment", () => {
    const remote = entry(
      new BearerConnectionTarget({ environmentId, label: "devbox", connectionId: "lan-1" }),
      Option.some(
        new BearerConnectionProfile({
          connectionId: "lan-1",
          environmentId,
          label: "devbox",
          httpBaseUrl: "http://devbox.lan:3000",
          wsBaseUrl: "ws://devbox.lan:3000",
        }),
      ),
    );
    expect(commandForEnvironment("tmux attach", remote).runsOnThisMachine).toBe(false);
  });
});

describe("runMenuEntries", () => {
  const ready = { takeOver: { driver: true, supervisor: true }, closePair: true };
  const disabled = (entries: ReturnType<typeof runMenuEntries>) =>
    entries.filter((entry) => entry.disabled).map((entry) => entry.id);

  it("lists the five actions in menu order, all enabled for a live pair", () => {
    const entries = runMenuEntries(run, running, ready);
    expect(entries.map((entry) => entry.id)).toEqual([
      "open-driver-terminal",
      "open-supervisor-terminal",
      "close-pair",
      "take-over-driver",
      "take-over-supervisor",
    ]);
    expect(disabled(entries)).toEqual([]);
  });

  it("disables a role's terminal action when its attach command is missing", () => {
    const noDriverAttach: PluginRun = {
      ...run,
      roles: { ...run.roles, driver: { ...driver, attachCommand: null } },
    };
    expect(disabled(runMenuEntries(noDriverAttach, running, ready))).toEqual([
      "open-driver-terminal",
    ]);
  });

  it("disables take-over for a role whose session cannot be taken over", () => {
    expect(
      disabled(
        runMenuEntries(run, running, { ...ready, takeOver: { driver: true, supervisor: false } }),
      ),
    ).toEqual(["take-over-supervisor"]);
    expect(
      disabled(
        runMenuEntries(run, running, { ...ready, takeOver: { driver: false, supervisor: true } }),
      ),
    ).toEqual(["take-over-driver"]);
  });

  it("disables close without permission to close pairs", () => {
    expect(disabled(runMenuEntries(run, running, { ...ready, closePair: false }))).toEqual([
      "close-pair",
    ]);
  });

  it("disables close and take-over for a closed pair but keeps terminal access", () => {
    expect(disabled(runMenuEntries({ ...run, state: "closed" }, running, ready))).toEqual([
      "close-pair",
      "take-over-driver",
      "take-over-supervisor",
    ]);
  });

  it("keeps close for a closing pair, so a close stuck on its supervisor can be finished", () => {
    expect(disabled(runMenuEntries({ ...run, state: "closing" }, running, ready))).toEqual([
      "take-over-driver",
      "take-over-supervisor",
    ]);
  });

  it.each([
    { kind: "offline", lastSeenAt: at },
    { kind: "reconnecting", lastSeenAt: null },
  ] as const)("disables close and take-over while $kind", ({ kind, lastSeenAt }) => {
    const status: RunStatus = { kind, flagCount: 0, resumesAt: null, lastSeenAt, stale: true };
    expect(disabled(runMenuEntries(run, status, ready))).toEqual([
      "close-pair",
      "take-over-driver",
      "take-over-supervisor",
    ]);
  });
});

describe("statusCardLines", () => {
  const decision: PluginLiveDecision = {
    cardId: "dispatch.decision:d1",
    decisionId: "d1",
    dir: "/work/checkout",
    kind: "order",
    question: "Part 3: fresh driver on wave 3 first, or skip it?",
    initiative: "checkout",
    part: "part-3",
    threadId: supervisorThread,
    needsPerson: true,
    raisedAt: "2026-11-28T11:40:00.000Z",
    applyAfter: null,
  };

  it("is only the status line and History for a run with nothing to report", () => {
    expect(statusCardLines(run, live, running)).toEqual([{ kind: "status" }, { kind: "history" }]);
  });

  it("does not count the run-done flag as something to report", () => {
    const done: PluginRun = { ...run, flags: [{ kind: "run-done", raw: "run-done" }] };
    expect(statusCardLines(done, live, running)).toEqual([{ kind: "status" }, { kind: "history" }]);
  });

  it("orders status, decisions, flags, the last check-in, then History", () => {
    const flagged: PluginRun = {
      ...run,
      flags: [{ kind: "heartbeat-late", raw: "heartbeat-late" }],
      lastCheckIn: { at, text: "Wave 2 on track" },
    };
    const withDecisions: PluginLiveState = {
      ...live,
      decisions: [
        decision,
        { ...decision, cardId: "other", initiative: "elsewhere" },
        { ...decision, cardId: "auto", needsPerson: false },
      ],
    };
    expect(statusCardLines(flagged, withDecisions, running)).toEqual([
      { kind: "status" },
      {
        kind: "decision",
        cardId: "dispatch.decision:d1",
        question: "Part 3: fresh driver on wave 3 first, or skip it?",
        threadId: supervisorThread,
        raisedAt: "2026-11-28T11:40:00.000Z",
      },
      { kind: "flag", flag: { kind: "heartbeat-late", raw: "heartbeat-late" } },
      { kind: "check-in", at, text: "Wave 2 on track", note: null },
      { kind: "history" },
    ]);
  });

  it("lists a decision without flags or a check-in", () => {
    expect(
      statusCardLines(run, { ...live, decisions: [decision] }, running).map((line) => line.kind),
    ).toEqual(["status", "decision", "history"]);
  });

  it.each(["rate-limited", "offline", "reconnecting"] as const)(
    "notes the check-in as %s",
    (kind) => {
      const status: RunStatus = { ...running, kind, stale: kind !== "rate-limited" };
      const checkedIn: PluginRun = { ...run, lastCheckIn: { at, text: "On track" } };
      expect(statusCardLines(checkedIn, live, status)).toContainEqual({
        kind: "check-in",
        at,
        text: "On track",
        note: kind,
      });
    },
  );

  it.each(["needs-you", "degraded", "done"] as const)(
    "adds no note to the check-in while %s",
    (kind) => {
      const checkedIn: PluginRun = { ...run, lastCheckIn: { at, text: "On track" } };
      expect(statusCardLines(checkedIn, live, { ...running, kind })).toContainEqual({
        kind: "check-in",
        at,
        text: "On track",
        note: null,
      });
    },
  );
});

describe("runBudget", () => {
  const spend = (overrides: Partial<RunSpendView>): RunSpendView => ({
    usd: 312,
    ceilingUsd: 800,
    approximate: false,
    nearCeiling: false,
    asOf: at,
    ...overrides,
  });

  it("is exact spend against the advisory ceiling", () => {
    expect(runBudget(spend({}))).toEqual({
      kind: "spent",
      usd: 312,
      ceilingUsd: 800,
      approximate: false,
      nearCeiling: false,
    });
  });

  it("marks estimated spend as approximate and carries the near-ceiling warning", () => {
    expect(runBudget(spend({ usd: 700, approximate: true, nearCeiling: true }))).toEqual({
      kind: "spent",
      usd: 700,
      ceilingUsd: 800,
      approximate: true,
      nearCeiling: true,
    });
  });

  it("keeps spend without a ceiling", () => {
    expect(runBudget(spend({ ceilingUsd: null }))).toEqual({
      kind: "spent",
      usd: 312,
      ceilingUsd: null,
      approximate: false,
      nearCeiling: false,
    });
  });

  it("is unknown when no spend is reported", () => {
    expect(runBudget(spend({ usd: null }))).toEqual({ kind: "unknown" });
  });

  it("reports zero spend rather than unknown", () => {
    expect(runBudget(spend({ usd: 0 }))).toMatchObject({ kind: "spent", usd: 0 });
  });
});

describe("currentRoleThread", () => {
  it("offers the role's current thread from an earlier incarnation", () => {
    expect(currentRoleThread(run, "driver", oldDriverThread)).toBe(driverThread);
  });

  it("offers nothing on the current incarnation", () => {
    expect(currentRoleThread(run, "driver", driverThread)).toBeNull();
  });

  it("offers nothing when the role has no current thread", () => {
    const unbound: PluginRun = {
      ...run,
      roles: { ...run.roles, driver: { ...driver, threadId: null } },
    };
    expect(currentRoleThread(unbound, "driver", oldDriverThread)).toBeNull();
  });
});

describe("runCommandOutcome", () => {
  it("is done on success", () => {
    expect(runCommandOutcome(AsyncResult.success({}))).toEqual({ kind: "done" });
  });

  it("is a refusal carrying the error when the server refused", () => {
    const error = new PluginCardError({ reason: "run-closed" });
    expect(runCommandOutcome(AsyncResult.fail(error))).toEqual({
      kind: "refused",
      error,
    });
  });

  it("is a refusal for a take-over the server refused", () => {
    const error = new CliSessionError({ reason: "not-idle" });
    expect(runCommandOutcome(AsyncResult.fail(error))).toEqual({
      kind: "refused",
      error,
    });
  });

  it("is unknown when the request was interrupted", () => {
    expect(runCommandOutcome(AsyncResult.failure(Cause.interrupt()))).toEqual({ kind: "unknown" });
  });

  it("is unknown when the transport failed", () => {
    expect(runCommandOutcome(AsyncResult.fail(new Error("socket closed")))).toEqual({
      kind: "unknown",
    });
  });

  it("is unknown on a defect", () => {
    expect(runCommandOutcome(AsyncResult.failure(Cause.die(new Error("boom"))))).toEqual({
      kind: "unknown",
    });
  });
});

describe("wavesMerged", () => {
  const wave = { current: 2, total: 4, partsSettled: 1, partsTotal: 3 };

  it("counts the waves before an unfinished current wave", () => {
    expect(wavesMerged(wave)).toEqual({ settled: 1, total: 4 });
  });

  it("counts the current wave once all its parts settle", () => {
    expect(wavesMerged({ ...wave, current: 4, partsSettled: 3 })).toEqual({
      settled: 4,
      total: 4,
    });
  });

  it("counts nothing merged on a first wave with no parts yet", () => {
    expect(wavesMerged({ current: 1, total: 4, partsSettled: 0, partsTotal: 0 })).toEqual({
      settled: 0,
      total: 4,
    });
  });

  it("has nothing to say without a wave plan", () => {
    expect(wavesMerged({ current: 0, total: 0, partsSettled: 0, partsTotal: 0 })).toBeNull();
  });
});

describe("closePairOutcome", () => {
  it.each(["closed", "closing"] as const)("reports a %s pair on success", (state) => {
    expect(closePairOutcome(AsyncResult.success({ state }))).toEqual({ kind: state });
  });

  it("turns dispatch's unfinished-work refusal into an abandon offer with its detail", () => {
    const error = new PluginCardError({ reason: "pair-incomplete", detail: "parts not merged: a" });
    expect(closePairOutcome(AsyncResult.fail(error))).toEqual({
      kind: "incomplete",
      detail: "parts not merged: a",
    });
  });

  it("falls back to a terminal command when dispatch predates the operator close", () => {
    const error = new PluginCardError({ reason: "dp-incompatible", detail: "needs 0.83.0" });
    expect(closePairOutcome(AsyncResult.fail(error))).toEqual({ kind: "dispatch-too-old" });
  });

  it("shows any other refusal's message", () => {
    const error = new PluginCardError({ reason: "pair-close-refused", detail: "inside an agent" });
    expect(closePairOutcome(AsyncResult.fail(error))).toEqual({
      kind: "failed",
      message: error.message,
    });
  });

  it("is unknown when the transport failed", () => {
    expect(closePairOutcome(AsyncResult.fail(new Error("socket closed")))).toEqual({
      kind: "unknown",
    });
  });
});
