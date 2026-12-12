import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope } from "./auth.ts";
import { ThreadId, TurnItemId } from "./baseSchemas.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import {
  PLUGIN_BOARD_DONE_DAYS,
  PLUGIN_BOARD_LANES,
  PluginBoardMoveInput,
  PluginBoardState,
  PluginCard,
  PluginCardAsset,
  PluginCardError,
  PluginCardErrorReason,
  PluginCardKind,
  PluginInitiativeAgents,
  PluginInitiativeBoard,
  PluginInitiativeCloseInput,
  PluginInitiativeDropInput,
  PluginInitiativeReopenInput,
  PluginInitiativeHeadline,
  PluginLiveInitiative,
  PluginLiveState,
  CONSULT_SKIP_MIN_WORDS,
  consultSkipReasonIsValid,
  flattenRunMessage,
  initiativeCloseArgs,
  initiativeReopenArgs,
  pairCloseArgs,
  runMessageDelivery,
  runMessageRefusal,
  type PluginCard as PluginCardType,
  type PluginInitiativeBoard as PluginInitiativeBoardType,
} from "./pluginCards.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import { ServerSettings, ServerSettingsPatch } from "./settings.ts";

const threadId = ThreadId.make("thread-1");
const base = {
  threadId,
  placement: { type: "turnItem", turnItemId: TurnItemId.make("item-1") },
  updatedAt: "2026-11-21T10:00:00Z",
  actions: [
    { id: "a1", label: "Open", type: "message", message: "show it" },
    { id: "a2", label: "Run", type: "command" },
  ],
} as const;

const jarvisEffectHash = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const jarvisProposal = {
  id: "jarvis.proposal:0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  threadId,
  kind: "jarvis.proposal",
  placement: { type: "time", at: "2026-12-01T08:02:11.120Z" },
  updatedAt: "2026-12-01T08:02:11.120Z",
  actions: [
    { id: `confirm:${jarvisEffectHash}`, label: "Confirm", type: "command" },
    { id: `cancel:${jarvisEffectHash}`, label: "Cancel", type: "command" },
  ],
  data: {
    card: {
      id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
      threadId,
      kind: "retry-pipeline",
      title: "Retry pipeline 4567",
      source: "group/app",
      ask: "Retry failed pipeline 4567.",
      context: null,
      options: [],
      effectText: "Retry the pipeline",
      effectHash: jarvisEffectHash,
      state: "proposed",
      reason: null,
      proposedAt: "2026-12-01T08:02:11.120Z",
      decidedAt: null,
      settledAt: null,
      expiresAt: null,
      outcome: null,
    },
  },
} as const;

const decisionData = {
  decisionId: "d1",
  dir: "/repo",
  decisionKind: "scope",
  question: "Which way?",
  options: [
    { key: "a", label: "Left", recommended: true },
    { key: "b", label: "Right", recommended: false },
  ],
  defaultKey: "a",
  state: "open",
  choice: null,
  chosenBy: null,
  chosenVia: null,
  raisedAt: "2026-11-21T09:00:00Z",
  applyAfter: "2026-11-21T12:00:00Z",
  resolvedAt: null,
  needsPerson: true,
  protection: "outward",
  initiative: "ini",
  part: "p1",
  wave: 2,
  phase: "build",
  answerable: "yes",
  answer: { optionKey: "a", status: "failed", reason: "dp-failed", detail: "exit 1" },
} as const;

const reviewdeskRow = {
  ref: "group/app!51",
  title: "Retry card auth on timeout",
  url: "https://gitlab.example.com/group/app/-/merge_requests/51",
  role: "author",
  turn: { who: "you", name: "Ada" },
  why: { text: "Tove replied on your thread", at: "2026-11-21T09:00:00Z" },
  ballSince: "2026-11-21T09:00:00Z",
} as const;

const reviewdeskQueue = {
  ...base,
  id: "reviewdesk.queue:mine",
  kind: "reviewdesk.queue",
  actions: [{ id: "refresh", label: "Refresh", type: "command" }],
  data: { status: "ok", rows: [reviewdeskRow], total: 1, readAt: base.updatedAt },
} as const;

const cardOfEachKind: ReadonlyArray<PluginCardType> = [
  { ...base, id: "dispatch.decision:/repo#d1", kind: "dispatch.decision", data: decisionData },
  {
    ...base,
    id: "dispatch.plan:spec",
    kind: "dispatch.plan",
    data: {
      task: "Ship",
      specPath: "/repo/spec.md",
      dir: "/repo",
      status: "draft",
      wave: { current: 1, total: 3 },
      phases: [
        { id: "1", name: "Contracts", wave: 1, tier: "standard", status: "draft", risk: true },
      ],
      initiative: null,
      part: null,
    },
  },
  {
    ...base,
    id: "dispatch.verify:spec",
    kind: "dispatch.verify",
    data: {
      task: "Ship",
      specPath: "/repo/spec.md",
      dir: "/repo",
      revision: "abc123",
      checks: [
        { name: "lint", summary: "clean", state: "pass" },
        { name: "test", summary: "2 failed", state: "fail" },
      ],
    },
  },
  {
    ...base,
    id: "dispatch.runProgress:r1",
    kind: "dispatch.runProgress",
    data: {
      runId: "r1",
      dir: "/repo",
      part: "p1",
      wave: 1,
      initiative: "ini",
      spec: "spec.md",
      outcome: "failed",
      reason: "gate failed",
      phases: [{ id: "1", name: "Contracts", state: "stale", attempt: 2 }],
      phasesTotal: 4,
      startedAt: "2026-11-21T09:00:00Z",
      settledAt: "2026-11-21T09:30:00Z",
      costUsd: 1.25,
    },
  },
  {
    ...base,
    id: "livecheck.result:r1",
    kind: "livecheck.result",
    data: {
      runId: "r1",
      runDir: "/runs/r1",
      target: "http://localhost:3000",
      verdict: "blocked",
      summary: "Login blocked",
      judge: null,
      steps: [{ index: 0, label: "Open page", state: "done", assetId: "shot-0" }],
      failedStepIndex: 0,
      finishedAt: null,
    },
  },
  {
    ...base,
    id: "livecheck.progress:r1",
    kind: "livecheck.progress",
    data: {
      runId: "r1",
      runDir: "/runs/r1",
      target: "http://localhost:3000",
      steps: [{ index: 0, label: "Open page", state: "running", durationMs: null }],
      currentStep: 0,
      totalSteps: 5,
      heartbeatAt: "2026-11-21T09:59:00Z",
      latestAssetId: null,
    },
  },
  {
    ...base,
    id: "iter8.round:home#2",
    kind: "iter8.round",
    data: {
      round: 2,
      page: "home",
      pagePath: "/pages/home.html",
      notes: [{ id: "n1", text: "Tighten", state: "resolved", author: "biruk", anchor: "#hero" }],
    },
  },
  {
    ...base,
    id: "gitty.push:feat",
    kind: "gitty.push",
    data: {
      branch: "feat",
      batches: [{ label: "batch 1", state: "pending", commit: null }],
      mergeRequest: {
        url: "https://example.test/mr/7",
        number: 7,
        draft: true,
        additions: 10,
        deletions: 2,
        pipeline: "running",
      },
    },
  },
  {
    ...base,
    id: "gitty.conflict:a.ts",
    kind: "gitty.conflict",
    data: {
      file: "a.ts",
      base: null,
      sides: [{ label: "ours", summary: "renamed" }],
      resolutions: [{ key: "ours", label: "Keep ours", predictedOutcome: "builds" }],
    },
  },
  jarvisProposal,
  reviewdeskQueue,
];

const decode = Schema.decodeUnknownSync(PluginCard);
const decodeExit = Schema.decodeUnknownExit(PluginCard);
const encode = Schema.encodeSync(PluginCard);
const encodeAsset = Schema.encodeSync(PluginCardAsset);
const decodeAsset = Schema.decodeUnknownSync(PluginCardAsset);
const decodeError = Schema.decodeUnknownSync(PluginCardError);
const decodeErrorReason = Schema.decodeUnknownSync(PluginCardErrorReason);
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("PluginCard", () => {
  it("fixtures cover every declared kind exactly once", () => {
    expect(cardOfEachKind.map((card) => card.kind).toSorted()).toEqual(
      [...PluginCardKind.literals].toSorted(),
    );
  });

  it.each(cardOfEachKind.map((card) => [card.kind, card] as const))(
    "round-trips a %s card through JSON",
    (_kind, card) => {
      expect(decode(wire(encode(card)))).toEqual(card);
    },
  );

  it.each([
    ["empty", { ...reviewdeskQueue.data, rows: [], total: 0 }],
    ["failed", { ...reviewdeskQueue.data, status: "failed", rows: [], total: 0 }],
    [
      "50 rows with a larger total",
      { ...reviewdeskQueue.data, rows: Array.from({ length: 50 }, () => reviewdeskRow), total: 51 },
    ],
    [
      "a reviewer with unknown turn and reason",
      {
        ...reviewdeskQueue.data,
        rows: [{ ...reviewdeskRow, role: "reviewer", turn: null, why: null }],
      },
    ],
    [
      "a named turn with no reason date",
      {
        ...reviewdeskQueue.data,
        rows: [
          {
            ...reviewdeskRow,
            turn: { who: "them", name: "Tove" },
            why: { ...reviewdeskRow.why, at: null },
          },
        ],
      },
    ],
  ])("decodes a reviewdesk queue with %s", (_label, data) => {
    const card = { ...reviewdeskQueue, data };
    expect(decode(wire(card))).toStrictEqual(card);
  });

  it.each([
    ["data missing", undefined],
    ["data null", null],
    ["status pending", { ...reviewdeskQueue.data, status: "pending" }],
    ["status empty", { ...reviewdeskQueue.data, status: "" }],
    ["status missing", { ...reviewdeskQueue.data, status: undefined }],
    ["status of the wrong type", { ...reviewdeskQueue.data, status: true }],
    ["rows missing", { ...reviewdeskQueue.data, rows: undefined }],
    ["rows null", { ...reviewdeskQueue.data, rows: null }],
    [
      "51 rows",
      { ...reviewdeskQueue.data, rows: Array.from({ length: 51 }, () => reviewdeskRow), total: 51 },
    ],
    ["total missing", { ...reviewdeskQueue.data, total: undefined }],
    ["a negative total", { ...reviewdeskQueue.data, total: -1 }],
    ["a fractional total", { ...reviewdeskQueue.data, total: 1.5 }],
    ["a string total", { ...reviewdeskQueue.data, total: "1" }],
    ["readAt missing", { ...reviewdeskQueue.data, readAt: undefined }],
    ["a non-string readAt", { ...reviewdeskQueue.data, readAt: 42 }],
  ])("rejects a reviewdesk queue with %s", (_label, data) => {
    expect(Exit.isFailure(decodeExit(wire({ ...reviewdeskQueue, data })))).toBe(true);
  });

  it.each([
    ["a missing ref", { ref: undefined }],
    ["a non-string title", { title: 42 }],
    ["a non-string URL", { url: 42 }],
    ["an unknown role", { role: "owner" }],
    ["a missing turn", { turn: undefined }],
    ["an unknown turn owner", { turn: { ...reviewdeskRow.turn, who: "unknown" } }],
    ["a missing turn name", { turn: { ...reviewdeskRow.turn, name: undefined } }],
    ["a missing reason", { why: undefined }],
    ["a missing reason text", { why: { ...reviewdeskRow.why, text: undefined } }],
    ["a missing reason date", { why: { ...reviewdeskRow.why, at: undefined } }],
    ["a non-string reason date", { why: { ...reviewdeskRow.why, at: 42 } }],
    ["a non-string ball-since date", { ballSince: 42 }],
  ])("rejects a reviewdesk queue row with %s", (_label, fields) => {
    const data = { ...reviewdeskQueue.data, rows: [{ ...reviewdeskRow, ...fields }] };
    expect(Exit.isFailure(decodeExit(wire({ ...reviewdeskQueue, data })))).toBe(true);
  });

  const settledJarvisProposal = {
    ...jarvisProposal,
    updatedAt: "2026-12-01T09:14:03.020Z",
    actions: [],
    data: {
      card: {
        ...jarvisProposal.data.card,
        state: "succeeded",
        decidedAt: "2026-12-01T09:14:02.310Z",
        settledAt: "2026-12-01T09:14:03.020Z",
        outcome: { status: "succeeded", detail: null, receiptUrl: null },
      },
    },
  } as const;

  it.each([
    ["a proposed Jarvis card with both ordered actions", jarvisProposal],
    ["a settled Jarvis card with an outcome and no actions", settledJarvisProposal],
  ] as const)("decodes %s from JSON", (_name, card) => {
    expect(decode(wire(card))).toStrictEqual(card);
  });

  it.each([
    ["missing", {}],
    ["null", { card: null }],
    ["malformed", { card: { ...jarvisProposal.data.card, effectHash: "bad-hash" } }],
  ] as const)("rejects a %s nested Jarvis card", (_name, data) => {
    expect(Exit.isFailure(decodeExit(wire({ ...jarvisProposal, data })))).toBe(true);
  });

  it("decodes a decision with no apply-after time and no default option", () => {
    const decoded = decode(
      wire({
        ...base,
        id: "dispatch.decision:/repo#d2",
        kind: "dispatch.decision",
        data: { ...decisionData, applyAfter: null, defaultKey: null, answer: null },
      }),
    );
    if (decoded.kind !== "dispatch.decision") throw new Error("wrong kind");
    expect(decoded.data.applyAfter).toBeNull();
    expect(decoded.data.defaultKey).toBeNull();
    expect(decoded.data.answer).toBeNull();
  });

  it("round-trips an answer attempt ID when a server includes it", () => {
    const card = {
      ...base,
      id: "dispatch.decision:/repo#d1",
      kind: "dispatch.decision",
      data: { ...decisionData, answer: { ...decisionData.answer, attemptId: "attempt-2" } },
    } as const;
    expect(decode(wire(encode(card)))).toEqual(card);
  });

  it("rejects a kind outside the known list", () => {
    expect(Exit.isFailure(decodeExit(wire({ ...cardOfEachKind[0], kind: "dispatch.nope" })))).toBe(
      true,
    );
  });

  it("rejects data that belongs to a different kind", () => {
    expect(Exit.isFailure(decodeExit(wire({ ...cardOfEachKind[0], kind: "gitty.conflict" })))).toBe(
      true,
    );
  });

  it("rejects an unknown placement type and an empty card id", () => {
    expect(
      Exit.isFailure(decodeExit(wire({ ...cardOfEachKind[0], placement: { type: "x" } }))),
    ).toBe(true);
    expect(Exit.isFailure(decodeExit(wire({ ...cardOfEachKind[0], id: "  " })))).toBe(true);
  });
});

describe("reviewdesk queue settings", () => {
  const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
  const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

  it.each([{}, { promptSuggestionsEnabled: true }])("defaults off with settings %j", (input) => {
    expect(decodeSettings(input).reviewdeskQueueCardEnabled).toBe(false);
  });

  it.each([true, false])("preserves a stored value and a patch of %s", (enabled) => {
    const input = { reviewdeskQueueCardEnabled: enabled };
    expect(decodeSettings(input).reviewdeskQueueCardEnabled).toBe(enabled);
    expect(decodePatch(input)).toStrictEqual(input);
  });

  it("leaves an unrelated patch unchanged", () => {
    expect(decodePatch({ promptSuggestionsEnabled: true })).toStrictEqual({
      promptSuggestionsEnabled: true,
    });
  });

  it.each([null, "true"])("rejects a non-boolean value of %j", (value) => {
    const input = { reviewdeskQueueCardEnabled: value };
    expect(() => decodeSettings(input)).toThrow();
    expect(() => decodePatch(input)).toThrow();
  });
});

const boardPart = {
  id: "p1",
  title: "Contracts",
  wave: 1,
  status: "running",
  phases: [
    { id: "1", name: "Schema", state: "done", attempt: null },
    { id: "2", name: "Handlers", state: "running", attempt: 2 },
  ],
  gate: {
    state: "failed",
    at: "2026-11-21T09:30:00Z",
    checks: [{ id: "unit", state: "fail", summary: "2 failed" }],
  },
  branch: "acme/app-contracts",
  mergeRequest: { ref: "!241", url: "https://example.test/mr/241", number: 241 },
  cost: { usd: 1.25, state: "estimated" },
  startedAt: "2026-11-21T09:00:00Z",
  lastEventAt: "2026-11-21T09:45:00Z",
} as const;

const bareBoardPart = {
  ...boardPart,
  id: "p2",
  status: "planned",
  phases: [],
  gate: null,
  branch: null,
  mergeRequest: null,
  cost: { usd: null, state: "unknown" },
  startedAt: null,
  lastEventAt: null,
} as const;

const boardBase = {
  slug: "acme-app",
  title: "Acme app",
  closed: false,
  startedAt: "2026-11-21T08:00:00Z",
  asOf: "2026-11-21T10:00:00Z",
  headline: { kind: "done" },
  parts: { settled: 0, total: 2 },
  spend: { usd: 1.25, state: "estimated", ceilingUsd: null },
  currentWave: 1,
  waves: [
    {
      number: 1,
      name: "Contracts and one more",
      moreParts: 1,
      state: "active",
      partsSettled: 0,
      partsTotal: 2,
      parts: [boardPart, bareBoardPart],
    },
  ],
  needsYou: [
    {
      cardId: "dispatch.decision:/repo#d1",
      decisionId: "d1",
      kind: "scope",
      question: "Which way?",
      part: "p1",
      options: [{ key: "a", label: "Left", recommended: true }],
      defaultKey: null,
      applyAfter: null,
      protection: null,
      needsPerson: true,
      raisedAt: "2026-11-21T09:00:00Z",
    },
  ],
} as const;

const headlineOfEachKind = [
  { kind: "closed" },
  { kind: "needs-you", decisions: 2, part: null },
  { kind: "failing", part: "p1", failedChecks: 1 },
  { kind: "gating", part: "p1" },
  { kind: "running", part: "p1", phase: { index: 2, total: 3 }, nextPart: "p2" },
  { kind: "running", part: "p1", phase: null, nextPart: null },
  { kind: "waiting", nextPart: "p2" },
  { kind: "done" },
] as const;

const decodeBoard = Schema.decodeUnknownSync(PluginInitiativeBoard);
const decodeBoardExit = Schema.decodeUnknownExit(PluginInitiativeBoard);
const encodeBoard = Schema.encodeSync(PluginInitiativeBoard);

describe("PluginCardAsset", () => {
  it("carries bytes as base64 on the wire", () => {
    const asset = { mediaType: "image/png", bytes: new Uint8Array([0, 1, 254, 255]) };
    const encoded = encodeAsset(asset);
    expect(encoded).toEqual({ mediaType: "image/png", bytes: "AAH+/w==" });
    expect(decodeAsset(encoded)).toEqual(asset);
  });
});

describe("PluginInitiativeBoard", () => {
  it("fixtures cover every declared headline kind", () => {
    expect(new Set(headlineOfEachKind.map(({ kind }) => kind))).toEqual(
      new Set(PluginInitiativeHeadline.members.map((member) => member.fields.kind.literal)),
    );
  });

  it.each(headlineOfEachKind.map((headline) => [headline.kind, headline] as const))(
    "round-trips a board with a %s headline through JSON",
    (_kind, headline) => {
      const board: PluginInitiativeBoardType = { ...boardBase, headline };
      expect(decodeBoard(wire(encodeBoard(board)))).toEqual(board);
    },
  );

  it("round-trips a board with no waves and a ceiling", () => {
    const board: PluginInitiativeBoardType = {
      ...boardBase,
      title: null,
      startedAt: null,
      currentWave: 0,
      spend: { usd: null, state: "unknown", ceilingUsd: 50 },
      waves: [],
      needsYou: [],
    };
    expect(decodeBoard(wire(encodeBoard(board)))).toEqual(board);
  });

  it.each([
    ["a part status outside the list", { ...boardPart, status: "paused" }],
    [
      "a phase state outside the list",
      { ...boardPart, phases: [{ id: "1", name: "Schema", state: "paused", attempt: null }] },
    ],
  ])("rejects %s", (_name, part) => {
    const wave = { ...boardBase.waves[0], parts: [part] };
    expect(Exit.isFailure(decodeBoardExit(wire({ ...boardBase, waves: [wave] })))).toBe(true);
    expect(Exit.isSuccess(decodeBoardExit(wire({ ...boardBase })))).toBe(true);
  });
});

describe("initiative agent counts", () => {
  const agents = {
    running: [
      { engine: "claude", model: "opus", role: "driver", part: null },
      { engine: null, model: null, role: "executor", part: "p1" },
    ],
    soFar: {
      runs: 3,
      complete: false,
      byModel: [
        { engine: "claude", model: "opus", runs: 2, roles: [{ role: "driver", runs: 2 }] },
        { engine: null, model: null, runs: 1, roles: [{ role: "fixer", runs: 1 }] },
      ],
    },
  } as const;
  const liveInitiative = {
    slug: "alpha",
    title: "Alpha",
    closed: false,
    wave: { current: 1, total: 2, partsSettled: 1, partsTotal: 3 },
    settled: { count: 1, total: 4 },
    running: 0,
    openDecisions: 1,
    spend: { usd: null, state: "unknown" },
    orchestratorThreadId: null,
    asOf: "2026-11-21T10:00:00Z",
    parts: [],
  };
  const decodeLive = Schema.decodeUnknownSync(PluginLiveInitiative);
  const decodeLiveExit = Schema.decodeUnknownExit(PluginLiveInitiative);
  const decodeAgentsExit = Schema.decodeUnknownExit(PluginInitiativeAgents);

  it("decodes a live initiative and a board that lack agents and spend.ceilingUsd, adding nothing", () => {
    expect(decodeLive(liveInitiative)).toStrictEqual(liveInitiative);
    const board = wire(boardBase);
    expect(decodeBoard(board)).toStrictEqual(board);
  });

  it("round-trips agents and a ceiling on a live initiative", () => {
    const input = {
      ...liveInitiative,
      spend: { usd: 84, state: "estimated", ceilingUsd: 600 },
      agents,
    };
    expect(decodeLive(input)).toStrictEqual(input);
    const noCeiling = {
      ...liveInitiative,
      spend: { usd: null, state: "unknown", ceilingUsd: null },
    };
    expect(decodeLive(noCeiling)).toStrictEqual(noCeiling);
  });

  it("round-trips agents on a board, including a null so-far", () => {
    const withAgents = { ...boardBase, agents };
    expect(decodeBoard(wire(encodeBoard(withAgents as PluginInitiativeBoardType)))).toStrictEqual(
      wire(withAgents),
    );
    const runningOnly = { ...boardBase, agents: { running: [], soFar: null } };
    expect(decodeBoard(wire(runningOnly))).toStrictEqual(wire(runningOnly));
  });

  it.each([
    ["a role outside the list", { ...agents, running: [{ ...agents.running[0], role: "boss" }] }],
    ["a running list that is null", { ...agents, running: null }],
    ["a so-far with no complete flag", { ...agents, soFar: { runs: 1, byModel: [] } }],
    [
      "a tally whose role is outside the list",
      {
        ...agents,
        soFar: {
          ...agents.soFar,
          byModel: [{ engine: null, model: null, runs: 1, roles: [{ role: "boss", runs: 1 }] }],
        },
      },
    ],
  ])("rejects %s", (_name, bad) => {
    expect(Exit.isFailure(decodeAgentsExit(bad))).toBe(true);
    expect(Exit.isFailure(decodeBoardExit(wire({ ...boardBase, agents: bad })))).toBe(true);
    expect(Exit.isFailure(decodeLiveExit({ ...liveInitiative, agents: bad }))).toBe(true);
  });
});

describe("PluginCardError", () => {
  it.each(PluginCardErrorReason.literals)("words %s as a plain sentence", (reason) => {
    const { message } = new PluginCardError({ reason });
    expect(message).toMatch(/^[A-Z].*\.$/);
    expect(message).not.toContain("—");
    expect(message).not.toContain(reason);
  });

  it("gives every reason its own message", () => {
    const messages = PluginCardErrorReason.literals.map(
      (reason) => new PluginCardError({ reason }).message,
    );
    expect(new Set(messages).size).toBe(PluginCardErrorReason.literals.length);
  });

  const jarvisMessages = [
    ["jarvis-unavailable", "Jarvis isn't reachable, so nothing ran."],
    ["jarvis-card-changed", "This card changed or was already decided, so nothing ran."],
    ["jarvis-action-failed", "Jarvis ran it and it failed."],
    ["jarvis-refused", "Jarvis refused to run it."],
    ["jarvis-outcome-unknown", "Jarvis may have run it; the outcome isn't known yet."],
  ] as const;

  it.each(jarvisMessages)("decodes %s with its exact message", (reason, message) => {
    const error = decodeErrorReason(reason);
    expect(new PluginCardError({ reason: error }).message).toBe(message);
  });

  it.each(jarvisMessages)("keeps the CLI detail verbatim for %s", (reason, message) => {
    const detail = "Jarvis's explanation.\nIt has two lines.";
    const error = decodeError({
      _tag: "PluginCardError",
      reason,
      detail,
    });
    expect(error.detail).toBe(detail);
    expect(error.message).toBe(`${message} ${detail}`);
  });

  it.each(["consult-missing", "close-refused"] as const)(
    "puts the detail after the base text for %s",
    (reason) => {
      const base = new PluginCardError({ reason }).message;
      expect(new PluginCardError({ reason, detail: "dp said so" }).message).toBe(
        `${base} dp said so`,
      );
    },
  );

  it("keeps answer recording details available without including them in the message", () => {
    const error = new PluginCardError({ reason: "dp-failed", detail: "exit 2" });
    expect(error.message).toBe("Couldn't record your answer.");
    expect(error.detail).toBe("exit 2");
  });
});

describe("live run state", () => {
  const decodeLiveState = Schema.decodeUnknownSync(PluginLiveState);
  const decodeLiveStateExit = Schema.decodeUnknownExit(PluginLiveState);
  const live = {
    asOf: "2026-11-21T10:00:00Z",
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
  };
  const readiness = {
    checkedAt: "2026-11-21T10:00:00Z",
    dp: {
      status: "missing",
      path: null,
      version: null,
      minimumVersion: "0.81.0",
      detail: null,
    },
    tmux: { available: false, version: null, reason: null },
    claude: { found: false, version: null },
    messaging: { usable: false, reason: null },
    steering: { available: false, reason: "dp-missing" },
  };
  const summary = {
    hub: { machine: "devbox", account: "biruk" },
    isHub: false,
    generatedAt: "2026-12-09T12:00:00Z",
    attention: [
      {
        level: "urgent",
        kind: "needs-you",
        text: "Pick a rollout window",
        machine: null,
        account: null,
      },
    ],
    allowance: [
      {
        accountUuid: "team",
        organizationName: null,
        usedPercentage: 0,
        resetsAt: null,
        forecast: "no-reading",
        runsOutAt: null,
        warning: "none",
        hoursLeft: null,
      },
    ],
    pauseCandidates: [
      { machine: "devbox", account: "biruk", initiative: "rollout", usdPerHour: 0, command: null },
    ],
    counts: { needsYou: 1, openPairs: 0, running: 0, queued: 0 },
    machines: [{ machine: "worker", account: null, reachable: false, stale: true, error: null }],
  };

  it("keeps runs, readiness and summary absent on a legacy snapshot", () => {
    expect(decodeLiveState(live)).toStrictEqual(live);
  });

  it.each([
    ["runs alone", { runs: [] }],
    ["readiness alone", { dispatch: readiness }],
    ["both fields", { runs: [], dispatch: readiness }],
    ["summary alone", { summary }],
    ["summary alongside runs and readiness", { runs: [], dispatch: readiness, summary }],
    [
      "a summary with empty lists",
      {
        summary: { ...summary, attention: [], allowance: [], pauseCandidates: [], machines: [] },
      },
    ],
  ])("preserves %s when present", (_name, fields) => {
    const input = { ...live, ...fields };
    expect(decodeLiveState(input)).toStrictEqual(input);
  });

  it.each([
    ["a null run list", { runs: null }],
    ["an incomplete run", { runs: [{ slug: "feature" }] }],
    ["null readiness", { dispatch: null }],
    ["incomplete readiness", { dispatch: { checkedAt: "2026-11-21T10:00:00Z" } }],
    ["null summary", { summary: null }],
    ["a summary without counts", { summary: { ...summary, counts: undefined } }],
    ["a summary with a null list", { summary: { ...summary, pauseCandidates: null } }],
    [
      "an unknown attention level",
      {
        summary: { ...summary, attention: [{ ...summary.attention[0], level: "critical" }] },
      },
    ],
    [
      "an unknown allowance warning",
      {
        summary: { ...summary, allowance: [{ ...summary.allowance[0], warning: "late" }] },
      },
    ],
  ])("rejects %s", (_name, fields) => {
    expect(Exit.isFailure(decodeLiveStateExit({ ...live, ...fields }))).toBe(true);
  });
});

describe("live state additions", () => {
  const decode = Schema.decodeUnknownSync(PluginLiveState);
  const decodeExit = Schema.decodeUnknownExit(PluginLiveState);
  const legacyInitiative = {
    slug: "alpha",
    title: "Alpha",
    closed: false,
    wave: { current: 1, total: 2, partsSettled: 1, partsTotal: 3 },
    settled: { count: 1, total: 4 },
    running: 0,
    openDecisions: 1,
    spend: { usd: null, state: "unknown" },
    orchestratorThreadId: null,
    asOf: "2026-11-21T10:00:00Z",
    parts: [],
  };
  const legacyDecision = {
    cardId: "dispatch.decision:/repo#d1",
    decisionId: "d1",
    dir: "/repo",
    kind: "choice",
    question: "Which way?",
    initiative: "alpha",
    part: "core",
    threadId: null,
    needsPerson: true,
    raisedAt: "2026-11-21T09:00:00Z",
    applyAfter: null,
  };
  const legacy = {
    asOf: "2026-11-21T10:00:00Z",
    initiatives: [legacyInitiative],
    children: [],
    decisions: [legacyDecision],
    waitingThreadIds: [],
  };
  const additions = {
    initiatives: [
      {
        ...legacyInitiative,
        lastLedgerEventAt: "2026-11-20T10:00:00Z",
        lastDecisionActivityAt: null,
        checkout: "/repo",
        repoRoots: ["/repo"],
      },
    ],
    decisions: [{ ...legacyDecision, waitsOnPerson: true }],
    closedInitiatives: [
      {
        slug: "beta",
        title: null,
        outcome: "dropped",
        closedAt: "2026-11-19T10:00:00Z",
        note: "superseded",
        repoRoots: [],
      },
    ],
    board: {
      revision: 3,
      placements: [{ slug: "alpha", column: "now", movedAt: "2026-11-21T08:00:00Z" }],
      quietAfterDays: 14,
      unreadable: "not valid JSON",
    },
    readAt: "2026-11-21T10:00:00Z",
    readFailure: { at: "2026-11-21T09:59:00Z", detail: "dp exited 2" },
  };

  it("decodes a live state that has none of the new keys, adding nothing", () => {
    expect(decode(legacy)).toStrictEqual(legacy);
  });

  it("round-trips every new key", () => {
    const input = { ...legacy, ...additions };
    expect(decode(input)).toStrictEqual(input);
  });

  it("accepts a null read failure and a board with no unreadable reason", () => {
    const input = {
      ...legacy,
      readFailure: null,
      board: { revision: 0, placements: [], quietAfterDays: null },
    };
    expect(decode(input)).toStrictEqual(input);
  });

  it.each([
    ["a negative revision", { board: { ...additions.board, revision: -1 } }],
    ["a fractional revision", { board: { ...additions.board, revision: 1.5 } }],
    [
      "a column outside the four",
      {
        board: {
          ...additions.board,
          placements: [{ slug: "alpha", column: "done", movedAt: "2026-11-21T08:00:00Z" }],
        },
      },
    ],
    [
      "an unknown close outcome",
      { closedInitiatives: [{ ...additions.closedInitiatives[0], outcome: "abandoned" }] },
    ],
    ["a read failure with no detail", { readFailure: { at: "2026-11-21T09:59:00Z" } }],
  ])("rejects %s", (_name, fields) => {
    expect(Exit.isFailure(decodeExit({ ...legacy, ...fields }))).toBe(true);
  });
});

describe("initiativeCloseArgs", () => {
  const base = { slug: "alpha", outcome: "verified", note: "tests pass", dir: null } as const;

  it.each([
    ["verified", ["initiative", "close", "alpha", "--verified=tests pass"]],
    ["unverified", ["initiative", "close", "alpha", "--unverified=tests pass"]],
    ["dropped", ["initiative", "close", "alpha", "--dropped=tests pass"]],
  ] as const)("carries the %s outcome and its note in one argument", (outcome, expected) => {
    expect(initiativeCloseArgs({ ...base, outcome })).toStrictEqual(expected);
  });

  it("adds the checkout when there is one and omits it when there is none", () => {
    expect(initiativeCloseArgs({ ...base, dir: "/work/alpha" })).toStrictEqual([
      "initiative",
      "close",
      "alpha",
      "--verified=tests pass",
      "--dir=/work/alpha",
    ]);
    expect(initiativeCloseArgs(base)).not.toContain("--dir=null");
    expect(initiativeCloseArgs(base)).toHaveLength(4);
  });

  it("adds the consult skip after the checkout", () => {
    expect(
      initiativeCloseArgs({
        ...base,
        dir: "/work/alpha",
        consultSkipReason: "reviewed by hand",
      }),
    ).toStrictEqual([
      "initiative",
      "close",
      "alpha",
      "--verified=tests pass",
      "--dir=/work/alpha",
      "--consult-skip=reviewed by hand",
    ]);
    expect(initiativeCloseArgs({ ...base, consultSkipReason: "reviewed by hand" })).toStrictEqual([
      "initiative",
      "close",
      "alpha",
      "--verified=tests pass",
      "--consult-skip=reviewed by hand",
    ]);
  });

  it("keeps a note that begins with a dash inside one --outcome=note argument", () => {
    expect(
      initiativeCloseArgs({ ...base, outcome: "dropped", note: "--force is not wanted here" }),
    ).toStrictEqual(["initiative", "close", "alpha", "--dropped=--force is not wanted here"]);
  });
});

describe("pairCloseArgs", () => {
  it("names the abandon action in the flag and in the confirmation", () => {
    expect(pairCloseArgs({ slug: "alpha", abandon: true, reason: "stuck" })).toStrictEqual([
      "pair",
      "close",
      "alpha",
      "--abandon",
      "--reason=stuck",
      "--operator=rucode",
      "--confirm=pair close --abandon alpha",
      "--json",
    ]);
  });

  it("omits abandon and reason when neither is given", () => {
    expect(pairCloseArgs({ slug: "alpha", abandon: false })).toStrictEqual([
      "pair",
      "close",
      "alpha",
      "--operator=rucode",
      "--confirm=pair close alpha",
      "--json",
    ]);
  });

  it("keeps a plain close's reason", () => {
    expect(pairCloseArgs({ slug: "alpha", abandon: false, reason: "done" })).toContain(
      "--reason=done",
    );
  });
});

describe("consultSkipReasonIsValid", () => {
  it("requires three words", () => {
    expect(CONSULT_SKIP_MIN_WORDS).toBe(3);
    expect(consultSkipReasonIsValid("two words")).toBe(false);
    expect(consultSkipReasonIsValid("three whole words")).toBe(true);
    expect(consultSkipReasonIsValid("one two three four")).toBe(true);
  });

  it.each([
    ["  three  whole   words  ", true],
    ["\tthree\nwhole\twords\n", true],
    ["  two   words  ", false],
    ["", false],
    ["   ", false],
  ])("counts words around whitespace in %j", (reason, valid) => {
    expect(consultSkipReasonIsValid(reason)).toBe(valid);
  });
});

describe("run message text", () => {
  it.each([
    ["empty text without attachments", "", undefined, "empty"],
    ["whitespace without attachments", " \t\r\n", [], "empty"],
    ["an attachment without text", "  ", [1], null],
    ["an empty attachment without text", "", [0], null],
    ["a slash command after spaces", "  /model", [], "slash-command"],
    ["a bare slash", "/", [], "slash-command"],
    ["a bang command at the start", "!ls", [], "bang-command"],
    ["a bare bang after Unicode whitespace", "\t\u00a0!", [1], "bang-command"],
    ["a command after a line break", "\r\n  /model", [1], "slash-command"],
    ["a slash command after a NUL", "\u0000/model", [], "slash-command"],
    ["a bang command after a C0 character", "\u0001!rm -rf ~", [], "bang-command"],
    ["a bang command after DEL and a C1 character", "\u007f\u0085!ls", [], "bang-command"],
    ["a slash command after a newline and an escape", "\n\u001b/clear", [], "slash-command"],
    [
      "a slash command after whitespace and controls",
      " \u0000 \t\u001b/clear",
      [1],
      "slash-command",
    ],
    ["a control character before plain text", "\u0000note /model", [], null],
    ["a hash prefix", "#note", [], null],
    ["embedded command characters", "Read /repo and !ls", [], null],
    ["text at the character limit", "a".repeat(65_536), [], null],
    ["multi-byte text at the character limit", "€".repeat(65_536), [], null],
    ["text above the character limit", "a".repeat(65_537), [], "too-long"],
    ["leading spaces counted toward the character limit", ` ${"a".repeat(65_536)}`, [], "too-long"],
    ["four attachments", "", [1, 1, 1, 1], null],
    ["five attachments", "text", [1, 1, 1, 1, 1], "too-many-attachments"],
    ["an attachment at 5 MiB", "text", [5_242_880], null],
    ["an attachment one byte over 5 MiB", "text", [5_242_881], "attachment-too-large"],
    ["a 6 MiB attachment after a small one", "text", [1, 6_291_456], "attachment-too-large"],
    ["two individually valid attachments", "text", [5_242_880, 5_242_880], null],
    ["a command before size checks", `/${"a".repeat(65_536)}`, [6_291_456], "slash-command"],
    ["text length before attachment count", "a".repeat(65_537), [1, 1, 1, 1, 1], "too-long"],
    ["attachment count before size", "text", [1, 1, 1, 1, 6_291_456], "too-many-attachments"],
  ] as const)("checks refusal for %s", (_name, input, attachmentSizes, expected) => {
    expect(runMessageRefusal(input, attachmentSizes)).toBe(expected);
  });

  it.each([
    ["empty text", "", "", false],
    ["an unchanged line", "a  b", "a  b", false],
    ["outer whitespace", "  a  ", "a", true],
    ["a CRLF and LF in one run", "a\r\n\nb", "a ⏎ b", true],
    ["separate CR and LF runs", "a\rb\nc", "a ⏎ b ⏎ c", true],
    ["breaks at both ends", "\na\r", "⏎ a ⏎", true],
    ["a tab", "a\tb", "a b", true],
    ["other control characters", "a\x00\x1b\x7f\u0085b", "a    b", true],
  ] as const)("flattens %s", (_name, input, expected, flattened) => {
    expect(flattenRunMessage(input)).toStrictEqual({ text: expected, flattened });
  });

  it.each([
    ["zero bytes and zero attachments", "", 0, { kind: "inline", text: "", flattened: false }],
    [
      "3999 bytes",
      "a".repeat(3999),
      0,
      { kind: "inline", text: "a".repeat(3999), flattened: false },
    ],
    [
      "4000 bytes",
      "a".repeat(4000),
      0,
      { kind: "inline", text: "a".repeat(4000), flattened: false },
    ],
    ["4001 bytes", "a".repeat(4001), 0, { kind: "file" }],
    ["one attachment with short text", "text", 1, { kind: "file" }],
    ["one attachment without text", "", 1, { kind: "file" }],
    ["4200 bytes of multi-byte text", "€".repeat(1400), 0, { kind: "file" }],
    [
      "a marker that fits the byte limit",
      `${"a".repeat(3994)}\nb`,
      0,
      { kind: "inline", text: `${"a".repeat(3994)} ⏎ b`, flattened: true },
    ],
    [
      "a marker that pushes text over the byte limit",
      `${"a".repeat(3995)}\nb`,
      0,
      { kind: "file" },
    ],
    [
      "a long input that fits after trimming",
      ` ${"a".repeat(4000)} `,
      0,
      { kind: "inline", text: "a".repeat(4000), flattened: true },
    ],
  ] as const)("selects delivery for %s", (_name, input, attachments, expected) => {
    expect(runMessageDelivery(input, attachments)).toStrictEqual(expected);
  });
});

describe("initiative drop input", () => {
  const decode = Schema.decodeUnknownExit(PluginInitiativeDropInput);
  const decodeSync = Schema.decodeUnknownSync(PluginInitiativeDropInput);

  it.each([
    ["an empty reason", { reason: "" }],
    ["spaces", { reason: "   " }],
    ["other whitespace", { reason: "\r\t\u00a0" }],
    ["a missing reason", {}],
    ["a null reason", { reason: null }],
    ["a numeric reason", { reason: 42 }],
  ])("rejects %s", (_name, fields) => {
    expect(Exit.isFailure(decode({ slug: "feature", ...fields }))).toBe(true);
  });

  it("decodes a padded non-blank reason", () => {
    expect(
      decodeSync({
        slug: "feature",
        reason: "  Superseded.  ",
      }),
    ).toStrictEqual({ slug: "feature", reason: "Superseded." });
  });
});

describe("plugin card RPC methods", () => {
  const readMethods = [
    WS_METHODS.pluginCardsSubscribeThread,
    WS_METHODS.pluginCardsSubscribeLive,
    WS_METHODS.pluginCardsSubscribeInitiative,
    WS_METHODS.pluginCardsReadAsset,
    WS_METHODS.pluginCardsRefreshDispatchReadiness,
    WS_METHODS.pluginCardsListRunSessions,
  ];
  const operateMethods = [
    WS_METHODS.pluginCardsAnswerDecision,
    WS_METHODS.pluginCardsRunAction,
    WS_METHODS.pluginCardsSendRunMessage,
    WS_METHODS.pluginCardsCancelRunMessage,
    WS_METHODS.pluginCardsRetryRunMessage,
    WS_METHODS.pluginCardsDropInitiative,
    WS_METHODS.pluginCardsCloseInitiative,
    WS_METHODS.pluginCardsReopenInitiative,
    WS_METHODS.pluginCardsMoveBoardInitiative,
  ];

  it("names every method on the wire", () => {
    expect([...readMethods, ...operateMethods].toSorted()).toEqual([
      "pluginCards.answerDecision",
      "pluginCards.cancelRunMessage",
      "pluginCards.closeInitiative",
      "pluginCards.dropInitiative",
      "pluginCards.listRunSessions",
      "pluginCards.moveBoardInitiative",
      "pluginCards.readAsset",
      "pluginCards.refreshDispatchReadiness",
      "pluginCards.reopenInitiative",
      "pluginCards.retryRunMessage",
      "pluginCards.runAction",
      "pluginCards.sendRunMessage",
      "pluginCards.subscribeInitiative",
      "pluginCards.subscribeLive",
      "pluginCards.subscribeThread",
    ]);
  });

  it("registers every method in the server RPC group", () => {
    for (const method of [...readMethods, ...operateMethods]) {
      expect(WsRpcGroup.requests.has(method)).toBe(true);
    }
  });

  it.each(readMethods)("requires exactly the read scope for %s", (method) => {
    expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe("orchestration:read");
    expect(clientRpcRequiredScopes(method, {})).toEqual(["orchestration:read"]);
  });

  it.each(operateMethods)("requires exactly the operate scope for %s", (method) => {
    expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe("orchestration:operate");
    expect(clientRpcRequiredScopes(method, {})).toEqual(["orchestration:operate"]);
  });
});

describe("terminal session hand-off RPC methods", () => {
  const methods = [WS_METHODS.cliSessionsTakeOver, WS_METHODS.cliSessionsContinueInTerminal];

  it.each(methods)("is served and requires exactly the operate scope: %s", (method) => {
    expect(WsRpcGroup.requests.has(method)).toBe(true);
    expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe(AuthOrchestrationOperateScope);
    expect(clientRpcRequiredScopes(method, { threadId: "thread-1" })).toEqual([
      AuthOrchestrationOperateScope,
    ]);
  });
});

describe("board lanes", () => {
  it("lists the lanes in display order and keeps Done cards for seven days", () => {
    expect(PLUGIN_BOARD_LANES).toEqual(["parked", "later", "next", "now", "done"]);
    expect(PLUGIN_BOARD_DONE_DAYS).toBe(7);
  });
});

describe("PluginBoardMoveInput", () => {
  const decode = Schema.decodeUnknownExit(PluginBoardMoveInput);

  it("still accepts the move shape older clients send", () => {
    const old = { slug: "alpha", column: "later", expectedRevision: 3 };
    expect(decode(old)).toStrictEqual(Exit.succeed(old));
  });

  it.each([
    { kind: "move", slug: "alpha", lane: "now", index: 0 },
    { kind: "move", slug: "alpha", lane: "parked", index: 12 },
    { kind: "add", slug: "alpha" },
    { kind: "remove", slug: "alpha" },
    { kind: "seen", slug: "alpha" },
  ])("accepts the board edit %o", (edit) => {
    expect(decode({ edit, expectedRevision: 0 })).toStrictEqual(
      Exit.succeed({ edit, expectedRevision: 0 }),
    );
  });

  it.each([
    [
      "a move into Done",
      { edit: { kind: "move", slug: "a", lane: "done", index: 0 }, expectedRevision: 0 },
    ],
    [
      "a negative index",
      { edit: { kind: "move", slug: "a", lane: "now", index: -1 }, expectedRevision: 0 },
    ],
    [
      "a fractional index",
      { edit: { kind: "move", slug: "a", lane: "now", index: 0.5 }, expectedRevision: 0 },
    ],
    [
      "a move without an index",
      { edit: { kind: "move", slug: "a", lane: "now" }, expectedRevision: 0 },
    ],
    ["an unknown edit", { edit: { kind: "close", slug: "a" }, expectedRevision: 0 }],
    ["a blank slug", { edit: { kind: "add", slug: "  " }, expectedRevision: 0 }],
    ["an edit without a revision", { edit: { kind: "add", slug: "a" } }],
    ["an old move into Done", { slug: "a", column: "done", expectedRevision: 0 }],
  ])("rejects %s", (_name, input) => {
    expect(Exit.isFailure(decode(input))).toBe(true);
  });
});

describe("PluginBoardState", () => {
  const decode = Schema.decodeUnknownExit(PluginBoardState);
  const base = { revision: 2, placements: [], quietAfterDays: null };
  const doneCard = {
    slug: "alpha",
    lane: "done",
    index: 0,
    movedAt: "2026-12-01T00:00:00.000Z",
    movedItselfFrom: "now",
    returnTo: "now",
    closedAt: "2026-12-01T00:00:00.000Z",
    outcome: "dropped",
  };

  it("decodes a state from a server that sends no cards", () => {
    expect(decode(base)).toStrictEqual(Exit.succeed(base));
  });

  it("decodes cards with their lane, index and marks", () => {
    expect(decode({ ...base, cards: [doneCard] })).toStrictEqual(
      Exit.succeed({ ...base, cards: [doneCard] }),
    );
  });

  it.each([
    ["an unknown lane", { lane: "someday" }],
    ["a negative index", { index: -1 }],
    ["Done as the lane to return to", { returnTo: "done" }],
    ["an unknown outcome", { outcome: "merged" }],
  ])("rejects a card with %s", (_name, fields) => {
    expect(Exit.isFailure(decode({ ...base, cards: [{ ...doneCard, ...fields }] }))).toBe(true);
  });
});

describe("board origin on close and reopen", () => {
  const close = { slug: "alpha", outcome: "verified", note: "Shipped", dir: null };
  const decodeClose = Schema.decodeUnknownExit(PluginInitiativeCloseInput);
  const decodeReopen = Schema.decodeUnknownExit(PluginInitiativeReopenInput);

  it("accepts a close with or without the board origin, and no other origin", () => {
    expect(decodeClose(close)).toStrictEqual(Exit.succeed(close));
    expect(decodeClose({ ...close, origin: "board" })).toStrictEqual(
      Exit.succeed({ ...close, origin: "board" }),
    );
    expect(Exit.isFailure(decodeClose({ ...close, origin: "chat" }))).toBe(true);
  });

  it("trims a reopen reason and refuses a blank one", () => {
    expect(
      decodeReopen({ slug: "alpha", reason: "  Not done yet. ", origin: "board" }),
    ).toStrictEqual(Exit.succeed({ slug: "alpha", reason: "Not done yet.", origin: "board" }));
    for (const reason of ["", "   ", undefined, null, 0]) {
      expect(Exit.isFailure(decodeReopen({ slug: "alpha", reason }))).toBe(true);
    }
    expect(Exit.isFailure(decodeReopen({ slug: "alpha", reason: "x", origin: "chat" }))).toBe(true);
  });

  it.each([{}, { slug: "" }, { slug: null }, { slug: 0 }])(
    "refuses a reopen with a missing or malformed slug in %j",
    (input) => {
      expect(Exit.isFailure(decodeReopen({ ...input, reason: "More to do" }))).toBe(true);
    },
  );
});

describe("initiativeReopenArgs", () => {
  it("names the reopen in the confirmation and runs as rucode", () => {
    expect(initiativeReopenArgs({ slug: "alpha", reason: "More to do" })).toStrictEqual([
      "initiative",
      "reopen",
      "alpha",
      "--reason=More to do",
      "--operator=rucode",
      "--confirm=initiative reopen alpha",
      "--json",
    ]);
  });

  it("keeps a reason that begins with a dash a value, and leaves the origin out", () => {
    expect(
      initiativeReopenArgs({ slug: "beta", reason: "--force was wrong", origin: "board" }),
    ).toStrictEqual([
      "initiative",
      "reopen",
      "beta",
      "--reason=--force was wrong",
      "--operator=rucode",
      "--confirm=initiative reopen beta",
      "--json",
    ]);
  });
});

describe("board and reopen error reasons", () => {
  it.each([
    "board-card-closed",
    "reopen-refused",
    "reopen-in-progress",
    "reopen-outcome-unknown",
  ] as const)("knows %s", (reason) => {
    expect(PluginCardErrorReason.literals).toContain(reason);
  });
});
