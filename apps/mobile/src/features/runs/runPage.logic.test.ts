import type {
  RunConnection,
  RunStatus,
  RunViewContext,
} from "@t3tools/client-runtime/runs/presentation";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
  type PluginRunMessage,
  type PluginRunRole,
  type PluginRunRoleState,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  runConnection,
  runForThread,
  runOutboxMessages,
  runRoleThreadId,
  runRouteBody,
  runStatusLineView,
  type EnvironmentRunsState,
} from "./runPage.logic";

const asOf = "2026-11-28T12:00:00.000Z";
const later = "2026-11-28T12:01:00.000Z";
const driver = ThreadId.make("driver-current");
const previousDriver = ThreadId.make("driver-previous");
const supervisor = ThreadId.make("supervisor-current");
const previousSupervisor = ThreadId.make("supervisor-previous");

function role(
  role: PluginRunRole,
  threadId: ThreadId,
  previousThreadId: ThreadId,
): PluginRunRoleState {
  return {
    role,
    sessionId: role,
    threadId,
    incarnation: 2,
    incarnations: 2,
    threadIds: [previousThreadId, threadId],
    model: null,
    name: null,
    paneId: null,
    attachCommand: null,
  };
}

const run: PluginRun = {
  slug: "phone-run",
  dir: "/work/phone-run",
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
    driver: role("driver", driver, previousDriver),
    supervisor: role("supervisor", supervisor, previousSupervisor),
  },
  messages: [],
  updatedAt: asOf,
  closedAt: null,
};

const otherRun: PluginRun = {
  ...run,
  slug: "other-run",
  roles: {
    driver: role("driver", ThreadId.make("other-driver"), ThreadId.make("other-old-driver")),
    supervisor: role(
      "supervisor",
      ThreadId.make("other-supervisor"),
      ThreadId.make("other-old-supervisor"),
    ),
  },
};

const live: PluginLiveState = {
  asOf,
  initiatives: [],
  children: [],
  decisions: [],
  waitingThreadIds: [],
};
const liveWithRuns = { ...live, runs: [otherRun, run] };
const connected: RunViewContext = {
  connection: { kind: "connected" },
  claudeProvider: null,
  now: Date.parse(asOf),
};

describe("run lookup and route body", () => {
  it.each([
    ["current driver", driver, "driver"],
    ["earlier driver", previousDriver, "driver"],
    ["current supervisor", supervisor, "supervisor"],
    ["earlier supervisor", previousSupervisor, "supervisor"],
  ] as const)("matches the %s and opens the Run page by default", (_, threadId, role) => {
    const match = runForThread({ kind: "ready", live: liveWithRuns }, threadId);

    expect(match).toEqual({ kind: "run", run, role, live: liveWithRuns });
    expect(runRouteBody({ match: match.kind, viewParam: undefined, chosen: null })).toBe("run");
  });

  it.each<readonly [string, EnvironmentRunsState, ThreadId | null, "loading" | "none"]>([
    ["live state has not arrived", { kind: "loading" }, driver, "loading"],
    ["the subscription failed", { kind: "failed", refresh: () => {} }, driver, "none"],
    ["an older server omits runs", { kind: "ready", live }, driver, "none"],
    ["the run list is empty", { kind: "ready", live: { ...live, runs: [] } }, driver, "none"],
    [
      "the thread is unrelated",
      { kind: "ready", live: liveWithRuns },
      ThreadId.make("driver-previous-extra"),
      "none",
    ],
    ["there is no thread ID", { kind: "ready", live: liveWithRuns }, null, "none"],
  ])(
    "keeps the transcript when %s, even with a previous Run page choice",
    (_, state, threadId, kind) => {
      const match = runForThread(state, threadId);

      expect(match).toEqual({ kind });
      expect(runRouteBody({ match: match.kind, viewParam: undefined, chosen: null })).toBe(
        "thread",
      );
      expect(runRouteBody({ match: match.kind, viewParam: "run", chosen: "run" })).toBe("thread");
    },
  );

  it.each([
    ["the query is thread", "thread", null, "thread"],
    ["the first query value is thread", ["thread"], null, "thread"],
    ["the first query value wins", ["thread", "run"], null, "thread"],
    ["later query values are ignored", ["run", "thread"], null, "run"],
    ["an empty array defaults to the Run page", [], null, "run"],
    ["an empty string defaults to the Run page", "", null, "run"],
    ["a null query defaults to the Run page", null, null, "run"],
    ["a malformed first value is ignored", [null, "thread"], null, "run"],
    ["an object cannot masquerade as an array", { 0: "thread" }, null, "run"],
    ["only the exact value thread opts out", "threaded", null, "run"],
    ["an explicit transcript choice wins", "run", "thread", "thread"],
    ["an explicit Run page choice wins", "thread", "run", "run"],
    ["an explicit Run page choice beats a repeated query", ["thread", "run"], "run", "run"],
  ] as const)("selects the expected body when %s", (_, viewParam, chosen, expected) => {
    expect(runRouteBody({ match: "run", viewParam, chosen })).toBe(expected);
  });
});

describe("runConnection", () => {
  it.each([
    ["connected", asOf, { kind: "connected" }],
    ["connecting", asOf, { kind: "reconnecting" }],
    ["reconnecting", asOf, { kind: "reconnecting" }],
    ["offline", asOf, { kind: "offline", lastSeenAt: asOf }],
    ["offline", null, { kind: "offline", lastSeenAt: null }],
    ["error", asOf, { kind: "offline", lastSeenAt: asOf }],
    ["unsupported", asOf, { kind: "offline", lastSeenAt: asOf }],
    ["available", asOf, { kind: "offline", lastSeenAt: asOf }],
    [null, asOf, { kind: "offline", lastSeenAt: asOf }],
  ] as const)("maps %s with last live time %s", (phase, lastLiveAsOf, expected) => {
    expect(runConnection(phase, lastLiveAsOf)).toEqual(expected);
  });
});

describe("runStatusLineView", () => {
  const initiative: PluginLiveInitiative = {
    slug: run.slug,
    title: "Phone run",
    closed: false,
    wave: { current: 2, total: 5, partsSettled: 1, partsTotal: 3 },
    settled: { count: 1, total: 9 },
    running: 1,
    openDecisions: 0,
    spend: { usd: 99, state: "exact" },
    orchestratorThreadId: null,
    asOf,
    parts: [],
  };
  const otherInitiative = {
    ...initiative,
    slug: "other-run",
    wave: { ...initiative.wave, current: 4 },
  };

  it.each([
    ["the selected initiative", [otherInitiative, initiative], { current: 2, total: 5 }],
    [
      "unstarted waves",
      [{ ...initiative, wave: { ...initiative.wave, current: 0, total: 0 } }],
      { current: 0, total: 0 },
    ],
    ["only an unrelated initiative", [otherInitiative], null],
    ["no initiatives", [], null],
  ] as const)("projects the matching wave for %s", (_, initiatives, expected) => {
    expect(runStatusLineView(run, { ...live, initiatives }, connected).wave).toEqual(expected);
  });

  const limited: RunViewContext = {
    ...connected,
    claudeProvider: {
      driver: ProviderDriverKind.make("claudeAgent"),
      instanceId: ProviderInstanceId.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: asOf,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: asOf,
        windows: [
          { id: "session", kind: "session", label: "Session", usedPercent: 100, resetsAt: later },
        ],
      },
    },
  };
  const offline: RunConnection = { kind: "offline", lastSeenAt: asOf };
  const status: RunStatus = {
    kind: "running",
    flagCount: 0,
    resumesAt: null,
    lastSeenAt: null,
    stale: false,
  };

  it.each<
    readonly [string, Partial<PluginRun>, RunViewContext, RunStatus, "info" | "warning" | "muted"]
  >([
    ["running", {}, connected, status, "info"],
    [
      "maintenance",
      { state: "maintenance" },
      connected,
      { ...status, kind: "maintenance" },
      "info",
    ],
    [
      "needs-you",
      { flags: [{ kind: "needs-person", raw: "needs-person" }] },
      connected,
      { ...status, kind: "needs-you", flagCount: 1 },
      "warning",
    ],
    ["degraded", { state: "degraded" }, connected, { ...status, kind: "degraded" }, "warning"],
    ["rate-limited", {}, limited, { ...status, kind: "rate-limited", resumesAt: later }, "warning"],
    [
      "offline",
      {},
      { ...connected, connection: offline },
      { ...status, kind: "offline", stale: true, lastSeenAt: asOf },
      "muted",
    ],
    [
      "reconnecting",
      {},
      { ...connected, connection: { kind: "reconnecting" } },
      { ...status, kind: "reconnecting", stale: true },
      "muted",
    ],
    ["done", { done: true }, connected, { ...status, kind: "done" }, "muted"],
    ["closed", { state: "closed" }, connected, { ...status, kind: "closed" }, "muted"],
  ])("reports the complete %s status and its tone", (_, changes, context, expectedStatus, tone) => {
    expect(runStatusLineView({ ...run, ...changes }, live, context)).toEqual({
      status: expectedStatus,
      wave: null,
      spend: null,
      tone,
    });
  });

  it.each([
    [
      "zero spend",
      { usd: 0, ceilingUsd: null, state: "exact", asOf },
      { usd: 0, ceilingUsd: null, approximate: false, nearCeiling: false, asOf },
    ],
    [
      "a ceiling without spend",
      { usd: null, ceilingUsd: 10, state: "unknown", asOf: null },
      { usd: null, ceilingUsd: 10, approximate: true, nearCeiling: false, asOf: null },
    ],
    [
      "estimated spend at the ceiling warning threshold",
      { usd: 8, ceilingUsd: 10, state: "estimated", asOf },
      { usd: 8, ceilingUsd: 10, approximate: true, nearCeiling: true, asOf },
    ],
  ] as const)("preserves the run spend for %s", (_, spend, expected) => {
    const view = runStatusLineView(
      { ...run, spend },
      { ...live, initiatives: [initiative] },
      connected,
    );
    expect(view.spend).toEqual(expected);
  });
});

describe("runRoleThreadId", () => {
  it.each([
    ["driver", driver],
    ["supervisor", supervisor],
  ] as const)("returns the current %s thread when history starts earlier", (role, expected) => {
    expect(runRoleThreadId(run, role)).toBe(expected);
  });

  it("keeps an unbound current thread null even when history exists", () => {
    const unbound = {
      ...run,
      roles: { ...run.roles, driver: { ...run.roles.driver, threadId: null } },
    };
    expect(runRoleThreadId(unbound, "driver")).toBeNull();
  });
});

function makeMessage(
  id: string,
  status: PluginRunMessage["status"],
  createdAt = asOf,
): PluginRunMessage {
  return {
    id,
    slug: run.slug,
    to: "supervisor",
    text: "Check in",
    sentText: null,
    filePath: null,
    attachmentCount: 0,
    status,
    reason: null,
    detail: null,
    targetSessionId: null,
    attempts: 0,
    createdAt,
    updatedAt: later,
    deliveredAt: status === "delivered" ? later : null,
  };
}

describe("runOutboxMessages", () => {
  it("drops delivered and cancelled messages and preserves oldest-first order and ties", () => {
    const stuck = { ...makeMessage("z", "stuck"), updatedAt: "2026-11-28T12:02:00.000Z" };
    const sending = { ...makeMessage("y", "sending"), updatedAt: asOf };
    const failed = makeMessage("c", "failed");
    const queued = makeMessage("b", "queued", later);
    const unconfirmed = makeMessage("a", "unconfirmed", later);
    const messages = [
      stuck,
      makeMessage("delivered", "delivered"),
      sending,
      failed,
      makeMessage("cancelled", "cancelled", later),
      queued,
      unconfirmed,
    ];

    expect(runOutboxMessages({ ...run, messages })).toEqual([
      stuck,
      sending,
      failed,
      queued,
      unconfirmed,
    ]);
  });

  it("returns an empty outbox for an empty message list", () => {
    expect(runOutboxMessages(run)).toEqual([]);
  });
});
