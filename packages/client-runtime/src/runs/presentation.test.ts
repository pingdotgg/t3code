import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type PluginDispatchReadiness,
  type PluginLiveChild,
  type PluginLiveDecision,
  type PluginLiveState,
  type PluginRun,
  type PluginRunFlag,
  type PluginRunMessage,
  type PluginRunRoleState,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_RUN_RECIPIENT,
  EMPTY_DISPATCH_ATTENTION,
  deriveDispatchAttention,
  findRunForThread,
  replyQuote,
  runAttentionChanges,
  runAttentionItems,
  runMessageDraft,
  runMessageView,
  runRoleRows,
  runSpendView,
  runStatus,
  runThreadIds,
  runTitle,
  runsAvailability,
  type RunViewContext,
} from "./presentation.ts";

const at = "2026-11-28T12:00:00.000Z";
const earlier = "2026-11-28T11:59:59.999Z";
const later = "2026-11-28T12:00:00.001Z";
const driverThread = ThreadId.make("driver-current");
const supervisorThread = ThreadId.make("supervisor-current");
const oldSupervisorThread = ThreadId.make("supervisor-old");
const needsPerson: PluginRunFlag = { kind: "needs-person", raw: "needs-person-1" };
const waiting: PluginRunFlag = { kind: "driver-waiting", raw: "driver-waiting" };
const doneFlag: PluginRunFlag = { kind: "run-done", raw: "run-done" };

const driver: PluginRunRoleState = {
  role: "driver",
  sessionId: "driver",
  threadId: driverThread,
  incarnation: 1,
  incarnations: 1,
  threadIds: [driverThread],
  model: null,
  name: null,
  paneId: "%1",
  attachCommand: "tmux attach -t %1",
};
const supervisor: PluginRunRoleState = {
  ...driver,
  role: "supervisor",
  sessionId: "supervisor",
  threadId: supervisorThread,
  incarnation: 2,
  incarnations: 2,
  threadIds: [supervisorThread, oldSupervisorThread],
  paneId: "%2",
  attachCommand: null,
};
const run: PluginRun = {
  slug: "initiative",
  dir: "/work/initiative",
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
  roles: { driver, supervisor },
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
const claude: ServerProvider = {
  driver: ProviderDriverKind.make("claudeAgent"),
  instanceId: ProviderInstanceId.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: at,
  models: [],
  slashCommands: [],
  skills: [],
};
const window: ServerProviderUsageWindow = {
  id: "session",
  kind: "session",
  label: "Session",
  usedPercent: 100,
  resetsAt: later,
};
const connected: RunViewContext = {
  connection: { kind: "connected" },
  claudeProvider: null,
  now: Date.parse(at),
};
const limited: RunViewContext = {
  ...connected,
  claudeProvider: { ...claude, usageLimits: { checkedAt: at, windows: [window] } },
};

describe("runStatus", () => {
  const attentionRun: PluginRun = {
    ...run,
    state: "degraded",
    needsPersonCount: 1,
    flags: [needsPerson],
  };

  it.each(["running", "maintenance", "closing", "degraded", "closed"] as const)(
    "gives offline precedence over a %s run with pending attention and exhausted usage",
    (state) => {
      expect(
        runStatus(
          { ...attentionRun, state, done: state === "closed" },
          { ...limited, connection: { kind: "offline", lastSeenAt: earlier } },
        ),
      ).toEqual({
        kind: "offline",
        flagCount: 1,
        resumesAt: null,
        lastSeenAt: earlier,
        stale: true,
      });
    },
  );

  it("keeps an unknown offline last-seen time null", () => {
    expect(
      runStatus(
        { ...run, done: true },
        {
          ...connected,
          connection: { kind: "offline", lastSeenAt: null },
        },
      ),
    ).toEqual({
      kind: "offline",
      flagCount: 0,
      resumesAt: null,
      lastSeenAt: null,
      stale: true,
    });
  });

  it("gives reconnecting precedence over closed and marks it stale", () => {
    expect(
      runStatus(
        { ...attentionRun, state: "closed", done: true },
        {
          ...limited,
          connection: { kind: "reconnecting" },
        },
      ),
    ).toEqual({
      kind: "reconnecting",
      flagCount: 1,
      resumesAt: null,
      lastSeenAt: null,
      stale: true,
    });
  });

  it.each([
    {
      name: "closed outranks done",
      run: { ...attentionRun, state: "closed", done: true },
      kind: "closed",
    },
    {
      name: "done outranks a needs-person flag",
      run: { ...attentionRun, done: true },
      kind: "done",
    },
    { name: "a needs-person flag outranks degraded", run: attentionRun, kind: "needs-you" },
    {
      name: "a needs-person flag works on a running run",
      run: { ...attentionRun, state: "running" },
      kind: "needs-you",
    },
    {
      name: "a needs-person flag works with zero recorded people",
      run: {
        ...attentionRun,
        needsPersonCount: 0,
        flags: [{ kind: "needs-person", raw: "needs-person-0" }],
      },
      kind: "needs-you",
    },
    {
      name: "degraded outranks exhausted usage",
      run: { ...run, state: "degraded", flags: [waiting] },
      kind: "degraded",
    },
  ] as const)("$name", ({ run, kind }) => {
    expect(runStatus(run, limited)).toEqual({
      kind,
      flagCount: 1,
      resumesAt: null,
      lastSeenAt: null,
      stale: false,
    });
  });

  it("reports the future reset when exhausted usage outranks maintenance", () => {
    expect(runStatus({ ...run, state: "maintenance" }, limited)).toEqual({
      kind: "rate-limited",
      flagCount: 0,
      resumesAt: later,
      lastSeenAt: null,
      stale: false,
    });
  });

  it.each([
    { name: "usage just below 100 percent", windows: [{ ...window, usedPercent: 99.999 }] },
    { name: "a reset exactly at now", windows: [{ ...window, resetsAt: at }] },
    { name: "a reset before now", windows: [{ ...window, resetsAt: earlier }] },
    { name: "an exhausted window without a reset", windows: [{ ...window, resetsAt: undefined }] },
    { name: "an invalid reset", windows: [{ ...window, resetsAt: "invalid" }] },
    { name: "an empty window list", windows: [] },
  ])("keeps maintenance with $name", ({ windows }) => {
    expect(
      runStatus(
        { ...run, state: "maintenance" },
        {
          ...connected,
          claudeProvider: { ...claude, usageLimits: { checkedAt: at, windows } },
        },
      ),
    ).toEqual({
      kind: "maintenance",
      flagCount: 0,
      resumesAt: null,
      lastSeenAt: null,
      stale: false,
    });
  });

  it("finds a qualifying reset after an exhausted window with no reset", () => {
    expect(
      runStatus(run, {
        ...connected,
        claudeProvider: {
          ...claude,
          usageLimits: {
            checkedAt: at,
            windows: [{ ...window, id: "weekly", resetsAt: undefined }, window],
          },
        },
      }),
    ).toEqual({
      kind: "rate-limited",
      flagCount: 0,
      resumesAt: later,
      lastSeenAt: null,
      stale: false,
    });
  });

  it("counts both ordinary flags and excludes run-done while the run is active", () => {
    expect(
      runStatus(
        {
          ...run,
          flags: [waiting, doneFlag, { kind: "heartbeat-late", raw: "heartbeat-late" }],
        },
        connected,
      ),
    ).toEqual({
      kind: "running",
      flagCount: 2,
      resumesAt: null,
      lastSeenAt: null,
      stale: false,
    });
  });

  it("shows a closing pair as running when the provider has no usage data", () => {
    expect(
      runStatus(
        { ...run, state: "closing" },
        {
          ...connected,
          claudeProvider: claude,
        },
      ).kind,
    ).toBe("running");
  });
});

const child: PluginLiveChild = {
  id: "child",
  kind: "child",
  initiative: run.slug,
  part: "driver-part",
  wave: 1,
  phase: "execute",
  state: "running",
  threadId: null,
  dir: run.dir,
  startedAt: earlier,
  updatedAt: at,
  costUsd: null,
};

describe("runRoleRows", () => {
  it("selects the matching running part and maps the supervisor check-in", () => {
    expect(
      runRoleRows(
        { ...run, lastCheckIn: { at, text: "Reviewed changes" } },
        {
          ...live,
          children: [
            { ...child, id: "other-initiative", initiative: "other", part: "wrong-initiative" },
            { ...child, id: "settled", state: "settled", part: "wrong-state" },
            child,
          ],
        },
      ),
    ).toEqual([
      {
        role: "driver",
        threadId: driverThread,
        incarnations: 1,
        attachCommand: "tmux attach -t %1",
        activity: { kind: "part", part: "driver-part", phase: "execute" },
      },
      {
        role: "supervisor",
        threadId: supervisorThread,
        incarnations: 2,
        attachCommand: null,
        activity: { kind: "check-in", text: "Reviewed changes" },
      },
    ]);
  });

  it("gives both roles null activity without a matching running part or check-in", () => {
    expect(runRoleRows(run, { ...live, children: [{ ...child, state: "failed" }] })).toEqual([
      {
        role: "driver",
        threadId: driverThread,
        incarnations: 1,
        attachCommand: "tmux attach -t %1",
        activity: null,
      },
      {
        role: "supervisor",
        threadId: supervisorThread,
        incarnations: 2,
        attachCommand: null,
        activity: null,
      },
    ]);
  });
});

it("orders matching person-required decisions newest first ahead of active flags", () => {
  const decision: PluginLiveDecision = {
    cardId: "dispatch.decision:older",
    decisionId: "older",
    dir: run.dir,
    kind: "choice",
    question: "Keep the previous result?",
    initiative: run.slug,
    part: "driver-part",
    threadId: null,
    needsPerson: true,
    raisedAt: earlier,
    applyAfter: null,
  };
  expect(
    runAttentionItems(
      { ...run, flags: [needsPerson, doneFlag, waiting] },
      {
        ...live,
        decisions: [
          decision,
          { ...decision, cardId: "dispatch.decision:other", initiative: "other", raisedAt: later },
          {
            ...decision,
            cardId: "dispatch.decision:automatic",
            needsPerson: false,
            raisedAt: later,
          },
          {
            ...decision,
            cardId: "dispatch.decision:newer",
            question: "Continue?",
            threadId: driverThread,
            raisedAt: at,
          },
        ],
      },
    ),
  ).toEqual([
    {
      kind: "decision",
      cardId: "dispatch.decision:newer",
      question: "Continue?",
      threadId: driverThread,
      raisedAt: at,
    },
    {
      kind: "decision",
      cardId: "dispatch.decision:older",
      question: "Keep the previous result?",
      threadId: null,
      raisedAt: earlier,
    },
    { kind: "flag", flag: needsPerson },
    { kind: "flag", flag: waiting },
  ]);
});

it("uses the matching initiative title and falls back to the slug", () => {
  const initiative: PluginLiveState["initiatives"][number] = {
    slug: run.slug,
    title: "Dispatch initiative",
    closed: false,
    wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 1 },
    settled: { count: 0, total: 1 },
    running: 1,
    openDecisions: 0,
    spend: { usd: null, state: "unknown" },
    orchestratorThreadId: null,
    asOf: at,
    parts: [],
  };
  const other = { ...initiative, slug: "other", title: "Unrelated title" };
  expect(runTitle(run, { ...live, initiatives: [other, initiative] })).toBe("Dispatch initiative");
  expect(runTitle(run, { ...live, initiatives: [other, { ...initiative, title: null }] })).toBe(
    "initiative",
  );
  expect(runTitle(run, { ...live, initiatives: [other] })).toBe("initiative");
});

it("finds past role incarnations and folds all mapped threads into one set", () => {
  expect(findRunForThread([run], oldSupervisorThread)).toEqual({ run, role: "supervisor" });
  expect(findRunForThread([run], driverThread)).toEqual({ run, role: "driver" });
  expect(findRunForThread([run], ThreadId.make("unrelated"))).toBeNull();
  expect(runThreadIds([run, { ...run, slug: "other" }])).toEqual(
    new Set([driverThread, supervisorThread, oldSupervisorThread]),
  );
});

describe("runMessageDraft", () => {
  it.each([
    {
      text: "/x",
      attachmentSizes: [],
      refusal: "slash-command",
      delivery: { kind: "inline", text: "/x", flattened: false },
    },
    {
      text: "!x",
      attachmentSizes: [],
      refusal: "bang-command",
      delivery: { kind: "inline", text: "!x", flattened: false },
    },
    { text: " \n/x", attachmentSizes: [1], refusal: "slash-command", delivery: { kind: "file" } },
    { text: "\t!x", attachmentSizes: [1], refusal: "bang-command", delivery: { kind: "file" } },
    {
      text: "",
      attachmentSizes: [],
      refusal: "empty",
      delivery: { kind: "inline", text: "", flattened: false },
    },
    {
      text: " \t",
      attachmentSizes: [],
      refusal: "empty",
      delivery: { kind: "inline", text: "", flattened: true },
    },
  ] as const)("refuses $text with $refusal", ({ text, attachmentSizes, refusal, delivery }) => {
    expect(runMessageDraft({ text, attachmentSizes, to: "supervisor" })).toEqual({
      sendable: false,
      refusal,
      delivery,
      driverBypassesSupervisor: false,
    });
  });

  it.each([
    { to: "driver", driverBypassesSupervisor: true },
    { to: "supervisor", driverBypassesSupervisor: false },
  ] as const)(
    "shows the recipient notice for $to as $driverBypassesSupervisor",
    ({ to, driverBypassesSupervisor }) => {
      expect(runMessageDraft({ text: "Say /x\r\nthen !x", to, attachmentSizes: [] })).toEqual({
        sendable: true,
        refusal: null,
        delivery: { kind: "inline", text: "Say /x ⏎ then !x", flattened: true },
        driverBypassesSupervisor,
      });
    },
  );

  it("defaults to supervisor and still flags the driver on a refused draft", () => {
    expect(DEFAULT_RUN_RECIPIENT).toBe("supervisor");
    expect(runMessageDraft({ text: "", to: "driver", attachmentSizes: [] })).toEqual({
      sendable: false,
      refusal: "empty",
      delivery: { kind: "inline", text: "", flattened: false },
      driverBypassesSupervisor: true,
    });
  });

  it.each([
    {
      name: "an attachment with no text",
      text: "",
      attachmentSizes: [0],
      sendable: true,
      refusal: null,
    },
    {
      name: "four 5 MiB attachments",
      text: "",
      attachmentSizes: [5_242_880, 5_242_880, 5_242_880, 5_242_880],
      sendable: true,
      refusal: null,
    },
    {
      name: "five attachments",
      text: "x",
      attachmentSizes: [1, 1, 1, 1, 1],
      sendable: false,
      refusal: "too-many-attachments",
    },
    {
      name: "an attachment one byte over 5 MiB",
      text: "x",
      attachmentSizes: [5_242_881],
      sendable: false,
      refusal: "attachment-too-large",
    },
    {
      name: "exactly 65,536 characters",
      text: "x".repeat(65_536),
      attachmentSizes: [],
      sendable: true,
      refusal: null,
    },
    {
      name: "65,537 characters",
      text: "x".repeat(65_537),
      attachmentSizes: [],
      sendable: false,
      refusal: "too-long",
    },
  ] as const)(
    "previews file delivery for $name",
    ({ text, attachmentSizes, sendable, refusal }) => {
      expect(runMessageDraft({ text, to: "supervisor", attachmentSizes })).toEqual({
        sendable,
        refusal,
        delivery: { kind: "file" },
        driverBypassesSupervisor: false,
      });
    },
  );

  it("switches from inline to file above 4,000 UTF-8 bytes", () => {
    const text = "é".repeat(2_000);
    expect(runMessageDraft({ text, to: "supervisor", attachmentSizes: [] }).delivery).toEqual({
      kind: "inline",
      text,
      flattened: false,
    });
    expect(
      runMessageDraft({ text: text + "x", to: "supervisor", attachmentSizes: [] }).delivery,
    ).toEqual({
      kind: "file",
    });
  });
});

const message: PluginRunMessage = {
  id: "message",
  slug: run.slug,
  to: "supervisor",
  text: "Check progress",
  sentText: null,
  filePath: null,
  attachmentCount: 0,
  status: "queued",
  reason: null,
  detail: null,
  targetSessionId: null,
  attempts: 0,
  createdAt: at,
  updatedAt: at,
  deliveredAt: null,
};

it.each([
  { status: "queued", reason: "busy", canCancel: true, canRetry: false, wayOut: "cancel" },
  { status: "sending", reason: null, canCancel: false, canRetry: false, wayOut: null },
  { status: "delivered", reason: null, canCancel: false, canRetry: false, wayOut: null },
  {
    status: "unconfirmed",
    reason: "not-confirmed",
    canCancel: false,
    canRetry: true,
    wayOut: "retry",
  },
  { status: "failed", reason: "refused", canCancel: false, canRetry: true, wayOut: "retry" },
  {
    status: "stuck",
    reason: "unsettled-send",
    canCancel: true,
    canRetry: true,
    wayOut: "restart-session",
  },
  { status: "cancelled", reason: null, canCancel: false, canRetry: false, wayOut: null },
] as const)("shows allowed actions for a $status message", (expected) => {
  expect(runMessageView({ ...message, status: expected.status, reason: expected.reason })).toEqual(
    expected,
  );
});

it.each([
  { usd: 79.99, ceilingUsd: 100, state: "exact", approximate: false, nearCeiling: false },
  { usd: 80, ceilingUsd: 100, state: "estimated", approximate: true, nearCeiling: true },
  { usd: 80.01, ceilingUsd: 100, state: "exact", approximate: false, nearCeiling: true },
  { usd: null, ceilingUsd: 100, state: "incomplete", approximate: true, nearCeiling: false },
  { usd: 100, ceilingUsd: null, state: "unknown", approximate: true, nearCeiling: false },
] as const)(
  "shows spend $usd against ceiling $ceilingUsd",
  ({ usd, ceilingUsd, state, approximate, nearCeiling }) => {
    expect(runSpendView({ ...run, spend: { usd, ceilingUsd, state, asOf: at } })).toEqual({
      usd,
      ceilingUsd,
      approximate,
      nearCeiling,
      asOf: at,
    });
  },
);

it("quotes every line including blank lines and leaves a blank line for the reply", () => {
  expect(replyQuote("One?\r\n\r\nTwo?\rThree?")).toBe("> One?\n> \n> Two?\n> Three?\n\n");
  expect(replyQuote("")).toBe("> \n\n");
});

const dispatch: PluginDispatchReadiness = {
  checkedAt: at,
  dp: { status: "ok", path: "/bin/dp", version: "0.81.0", minimumVersion: "0.81.0", detail: null },
  tmux: { available: true, version: null, reason: null },
  claude: { found: true, version: null },
  messaging: { usable: false, reason: "not-installed" },
  steering: { available: true, reason: null },
};
const signedOut: ServerProvider = { ...claude, auth: { status: "unauthenticated" } };

describe("runsAvailability", () => {
  it("reports unsupported when both optional keys are absent", () => {
    expect(runsAvailability(live, null)).toEqual({ kind: "unsupported" });
  });

  it("keeps missing runs unsupported even with readiness and a signed-out provider", () => {
    expect(
      runsAvailability(
        {
          ...live,
          dispatch: { ...dispatch, dp: { ...dispatch.dp, status: "missing" } },
        },
        signedOut,
      ),
    ).toEqual({ kind: "unsupported" });
  });

  it.each([
    { status: "missing", reason: "dp-missing" },
    { status: "incompatible", reason: "dp-incompatible" },
    { status: "failed", reason: "dp-failed" },
  ] as const)("reports $reason with empty and populated run lists", ({ status, reason }) => {
    const blocked = { ...dispatch, dp: { ...dispatch.dp, status } };
    expect(runsAvailability({ ...live, runs: [], dispatch: blocked }, claude)).toEqual({
      kind: "unavailable",
      reason,
    });
    expect(runsAvailability({ ...live, runs: [run], dispatch: blocked }, signedOut)).toEqual({
      kind: "unavailable",
      reason,
    });
  });

  it("reports signed out when dp is ready and Claude explicitly reports unauthenticated", () => {
    expect(runsAvailability({ ...live, runs: [run], dispatch }, signedOut)).toEqual({
      kind: "unavailable",
      reason: "claude-signed-out",
    });
  });

  it("shows an empty supported run list and takes steering from readiness", () => {
    expect(runsAvailability({ ...live, runs: [], dispatch }, claude)).toEqual({
      kind: "ready",
      steering: true,
      steeringReason: null,
    });
    expect(
      runsAvailability(
        {
          ...live,
          runs: [run],
          dispatch: { ...dispatch, steering: { available: false, reason: "terminal-unavailable" } },
        },
        { ...claude, auth: { status: "unknown" } },
      ),
    ).toEqual({
      kind: "ready",
      steering: false,
      steeringReason: "terminal-unavailable",
    });
  });

  it("keeps runs visible and steering disabled when readiness has not arrived", () => {
    expect(runsAvailability({ ...live, runs: [] }, null)).toEqual({
      kind: "ready",
      steering: false,
      steeringReason: null,
    });
  });
});

describe("runAttentionChanges", () => {
  it("joins snapshots by slug and emits only new needs-you or degraded statuses", () => {
    const degraded: PluginRun = { ...run, slug: "degraded", state: "degraded", stateAt: earlier };
    const unchanged: PluginRun = { ...degraded, slug: "unchanged" };
    expect(
      runAttentionChanges(
        [
          unchanged,
          run,
          { ...run, slug: "done" },
          { ...run, slug: "removed", flags: [needsPerson] },
        ],
        [
          degraded,
          { ...unchanged, updatedAt: later },
          { ...run, state: "degraded", flags: [needsPerson], flagsAt: later },
          { ...run, slug: "done", done: true, flags: [needsPerson] },
        ],
      ),
    ).toEqual([
      { slug: "degraded", kind: "degraded", threadId: supervisorThread, at: earlier },
      { slug: "initiative", kind: "needs-you", threadId: supervisorThread, at: later },
    ]);
  });

  it("uses record time when the status has no specific timestamp", () => {
    expect(
      runAttentionChanges(
        [{ ...run, flags: [needsPerson] }],
        [
          {
            ...run,
            state: "degraded",
            roles: { driver, supervisor: { ...supervisor, threadId: null } },
          },
        ],
      ),
    ).toEqual([{ slug: "initiative", kind: "degraded", threadId: null, at }]);
  });
});

describe("deriveDispatchAttention", () => {
  const otherThread = ThreadId.make("other-thread");
  const waitingDecision = (
    id: string,
    overrides: Partial<PluginLiveDecision> = {},
  ): PluginLiveDecision => ({
    cardId: `dispatch.decision:/repo#${id}`,
    decisionId: id,
    dir: "/repo",
    kind: "choice",
    question: `Question ${id}?`,
    initiative: "feature",
    part: "core",
    threadId: driverThread,
    needsPerson: true,
    raisedAt: at,
    applyAfter: null,
    waitsOnPerson: true,
    ...overrides,
  });
  const attention = (...decisions: ReadonlyArray<PluginLiveDecision>) =>
    deriveDispatchAttention({ ...live, decisions });

  it.each([null, undefined])("answers nothing for a %s state", (state) => {
    expect(deriveDispatchAttention(state)).toBe(EMPTY_DISPATCH_ATTENTION);
    expect(EMPTY_DISPATCH_ATTENTION.unthreadedDecisionCount).toBe(0);
    expect(EMPTY_DISPATCH_ATTENTION.decisionByThreadId.size).toBe(0);
  });

  it("answers nothing for a state with no decisions", () => {
    const result = attention();
    expect(result.unthreadedDecisionCount).toBe(0);
    expect(result.decisionByThreadId.size).toBe(0);
  });

  it("keys a waiting decision by the thread that can answer it", () => {
    const result = attention(
      waitingDecision("one", { initiative: null, raisedAt: earlier, question: "Ship it?" }),
    );
    expect(result.unthreadedDecisionCount).toBe(0);
    expect([...result.decisionByThreadId]).toStrictEqual([
      [
        driverThread,
        {
          cardId: "dispatch.decision:/repo#one",
          decisionId: "one",
          initiative: null,
          question: "Ship it?",
          raisedAt: earlier,
          moreCount: 0,
        },
      ],
    ]);
  });

  it("counts a waiting decision without a thread and leaves the map empty", () => {
    const result = attention(
      waitingDecision("one", { threadId: null }),
      waitingDecision("two", { threadId: null }),
    );
    expect(result.unthreadedDecisionCount).toBe(2);
    expect(result.decisionByThreadId.size).toBe(0);
  });

  it("keeps separate entries for separate threads", () => {
    const result = attention(
      waitingDecision("one"),
      waitingDecision("two", { threadId: otherThread }),
    );
    expect(result.decisionByThreadId.get(driverThread)?.decisionId).toBe("one");
    expect(result.decisionByThreadId.get(otherThread)?.decisionId).toBe("two");
    expect(result.decisionByThreadId.get(driverThread)?.moreCount).toBe(0);
    expect(result.decisionByThreadId.get(otherThread)?.moreCount).toBe(0);
  });

  it.each([
    ["older first", ["old", "new"]],
    ["older last", ["new", "old"]],
  ])("keeps the older of two decisions in one thread when listed %s", (_name, order) => {
    const byId = {
      old: waitingDecision("old", { raisedAt: earlier }),
      new: waitingDecision("new", { raisedAt: later }),
    };
    const result = attention(...order.map((id) => byId[id as keyof typeof byId]));
    expect(result.decisionByThreadId.get(driverThread)).toMatchObject({
      decisionId: "old",
      moreCount: 1,
    });
  });

  it("reports every other waiting decision of the thread in moreCount", () => {
    const result = attention(
      waitingDecision("a", { raisedAt: later }),
      waitingDecision("b", { raisedAt: at }),
      waitingDecision("c", { raisedAt: earlier }),
    );
    expect(result.decisionByThreadId.get(driverThread)).toMatchObject({
      decisionId: "c",
      moreCount: 2,
    });
  });

  it.each([
    ["listed in order", ["a", "b"]],
    ["listed reversed", ["b", "a"]],
  ])("breaks a raised-at tie by card id, %s", (_name, order) => {
    const byId = { a: waitingDecision("a"), b: waitingDecision("b") };
    const result = attention(...order.map((id) => byId[id as keyof typeof byId]));
    expect(result.decisionByThreadId.get(driverThread)).toMatchObject({
      decisionId: "a",
      moreCount: 1,
    });
  });

  it("orders by instant, not by the characters of the timestamp", () => {
    const result = attention(
      waitingDecision("fraction", { raisedAt: "2026-11-28T12:00:00.5Z" }),
      waitingDecision("whole", { raisedAt: "2026-11-28T12:00:00Z" }),
    );
    expect(result.decisionByThreadId.get(driverThread)?.decisionId).toBe("whole");
  });

  it("leaves out a decision the server says does not wait on a person", () => {
    const result = attention(
      waitingDecision("agent-default", { waitsOnPerson: false, needsPerson: true }),
      waitingDecision("agent-default-unthreaded", {
        waitsOnPerson: false,
        threadId: null,
        applyAfter: null,
      }),
    );
    expect(result.unthreadedDecisionCount).toBe(0);
    expect(result.decisionByThreadId.size).toBe(0);
  });

  it("does not count a non-waiting decision toward moreCount", () => {
    const result = attention(
      waitingDecision("waiting"),
      waitingDecision("not-waiting", { waitsOnPerson: false, raisedAt: earlier }),
    );
    expect(result.decisionByThreadId.get(driverThread)).toMatchObject({
      decisionId: "waiting",
      moreCount: 0,
    });
  });

  it("trusts an explicit waitsOnPerson over the fields it is computed from", () => {
    const result = attention(
      waitingDecision("protected", {
        waitsOnPerson: true,
        needsPerson: false,
        applyAfter: "2026-11-29T00:00:00Z",
      }),
    );
    expect(result.decisionByThreadId.get(driverThread)?.decisionId).toBe("protected");
  });

  it.each([
    ["needsPerson is true", { needsPerson: true, applyAfter: "2026-11-29T00:00:00Z" }, true],
    ["applyAfter is null", { needsPerson: false, applyAfter: null }, true],
    ["neither holds", { needsPerson: false, applyAfter: "2026-11-29T00:00:00Z" }, false],
  ] as const)(
    "without waitsOnPerson, counts a decision only when it %s",
    (_name, fields, counted) => {
      const { waitsOnPerson: _omitted, ...base } = waitingDecision("legacy");
      const result = attention({ ...base, ...fields });
      expect(result.decisionByThreadId.size).toBe(counted ? 1 : 0);
      const unthreaded = attention({ ...base, ...fields, threadId: null });
      expect(unthreaded.unthreadedDecisionCount).toBe(counted ? 1 : 0);
    },
  );
});
