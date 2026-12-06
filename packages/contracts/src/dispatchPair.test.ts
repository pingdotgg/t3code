import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  DispatchPair,
  DispatchPairActionResult,
  DispatchPairAnswerDecisionInput,
  DispatchPairDeclineInput,
  DispatchPairPackInput,
  DispatchPairPackResult,
  DispatchPairRaiseCeilingInput,
  DispatchPairReleaseInput,
  DispatchPairReleaseResult,
  DispatchPairRpcError,
  DispatchPairSetNotNowInput,
  DispatchPairSetSupervisionInput,
  DispatchPairSlugInput,
  DispatchPairSnapshot,
  DispatchPairStartInput,
  DispatchPairStopInput,
  DispatchPairUnpackInput,
  DispatchPairUnpackResult,
  isDispatchPairSeatThreadId,
} from "./dispatchPair.ts";

const at = "2026-12-03T18:00:00Z";
const driver = "thread:dp-pair:dpi-0";
const pair = {
  initiative: "notes-ux",
  title: "Notes UX",
  environmentId: "env-1",
  parentThreadId: "thread:planner",
  dir: "/abs/checkout",
  generation: 3,
  lifecycle: "running",
  stateReason: "",
  startedAt: at,
  closedAt: null,
  start: {
    ceilingUsd: 200,
    driverModel: "sonnet",
    supervisorModel: "opus",
    permissionMode: "bypassPermissions",
    dir: "/abs/checkout",
    statusPath: "/abs/checkout/STATUS.md",
    donePath: "/abs/checkout/DONE.md",
    handoffPath: "/abs/checkout/HANDOFF.md",
  },
  progress: { wave: 2, wavesTotal: 4, partsMerged: 3, partsTotal: 7, partsRunning: 1 },
  spend: {
    totalUsd: 84.2,
    ceilingUsd: 200,
    fraction: 0.421,
    nearCeiling: false,
    atCeiling: false,
    costState: "estimated",
    wavesUsd: 61,
    bySeat: { driver: 18.7, supervisor: 4.5 },
  },
  supervision: {
    paused: false,
    lastCheckinAt: at,
    lastWakeAt: null,
    nextDigestAt: "2026-12-03T19:00:00Z",
    wakePending: true,
  },
  restart: { seenAt: at, reconciledAt: null },
  seats: [
    {
      role: "driver",
      threadId: driver,
      model: "sonnet",
      status: "active",
      since: at,
      step: "Run checks",
      spendUsd: 18.7,
    },
    {
      role: "supervisor",
      threadId: "thread:dp-pair:dpi-1",
      model: "opus",
      status: "late",
      since: at,
      step: "",
      spendUsd: 4.5,
    },
  ],
  attention: [
    {
      kind: "missed-checkin",
      part: "",
      detail: "Check-in is late",
      since: at,
      waitingOnPerson: false,
    },
  ],
  decisions: [
    {
      id: "d1",
      question: "Proceed?",
      options: [{ key: "yes", label: "Yes" }],
      needsPerson: true,
      recommended: "",
      raisedAt: at,
    },
  ],
  notes: [
    {
      intentId: "notes-ux.g3.7",
      to: "driver",
      threadId: driver,
      messageId: "message:dp-pair:dpi-1",
      from: "supervisor",
      kind: "deliver",
      body: "Please run checks.",
      stage: "queued",
      at,
    },
  ],
  pendingIntents: 0,
  notNow: false,
  updatedAt: at,
};

const decodePair = Schema.decodeUnknownSync(DispatchPair);
const decodeSnapshot = Schema.decodeUnknownSync(DispatchPairSnapshot);
const decodeAction = Schema.decodeUnknownSync(DispatchPairActionResult);
const decodeRpcError = Schema.decodeUnknownSync(DispatchPairRpcError);
const encodeRpcError = Schema.encodeSync(DispatchPairRpcError);

describe("DispatchPair", () => {
  it("keeps every view field, including nullable times and nested entries", () => {
    expect(decodePair(pair)).toEqual(pair);
  });

  it("requires seats even when no thread has launched", () => {
    const { seats: _, ...withoutSeats } = pair;
    expect(() => decodePair(withoutSeats)).toThrow();
  });

  it("keeps an empty seat list and null ids for a proposal", () => {
    const proposed = {
      ...pair,
      seats: [],
      environmentId: null,
      parentThreadId: null,
      lifecycle: "proposed",
      notNow: true,
      startedAt: null,
      generation: 0,
    };
    expect(decodePair(proposed)).toEqual(proposed);
  });

  it.each([[null], [{}], [[{ ...pair.seats[0], role: "planner" }]]])(
    "rejects malformed seats %j",
    (seats) => {
      expect(() => decodePair({ ...pair, seats })).toThrow();
    },
  );

  it("keeps the largest safe integer count", () => {
    expect(decodePair({ ...pair, pendingIntents: 9_007_199_254_740_991 }).pendingIntents).toBe(
      9_007_199_254_740_991,
    );
  });

  it.each([-1, 0.5, "0", null, 9_007_199_254_740_992])(
    "rejects invalid pending-intent count %j",
    (pendingIntents) => {
      expect(() => decodePair({ ...pair, pendingIntents })).toThrow();
    },
  );

  it("preserves the pair list on an unreadable snapshot", () => {
    const snapshot = {
      status: "unreadable",
      detail: "dp returned an unreadable document",
      pairs: [pair],
    };
    expect(decodeSnapshot(snapshot)).toEqual(snapshot);
  });
});

describe("isDispatchPairSeatThreadId", () => {
  it.each([
    ["thread:dp-pair:dpi-0", true],
    ["thread:dp-pair:", true],
    ["thread:import:x", false],
    ["thread:dp-pair", false],
    [" thread:dp-pair:dpi-0", false],
    ["thread:import:thread:dp-pair:dpi-0", false],
    ["", false],
  ])("recognizes %j as %s", (threadId, expected) => {
    expect(isDispatchPairSeatThreadId(threadId)).toBe(expected);
  });
});

describe("DispatchPair action contracts", () => {
  const slug = { slug: "notes-ux" };
  const dir = { dir: "/abs/checkout" };
  const packId = { packId: "archive-id" };
  const archive = { archiveBase64: "eA==" };
  const start = {
    ...slug,
    ...dir,
    parentThreadId: "thread:planner",
    ceilingUsd: 200,
    driverModel: "sonnet",
    supervisorModel: "opus",
    permissionMode: "bypassPermissions",
  };

  it.each([
    ["slug", DispatchPairSlugInput, slug],
    ["decline with a reason", DispatchPairDeclineInput, { ...slug, reason: "Moved" }],
    ["decline without a reason", DispatchPairDeclineInput, slug],
    ["not now", DispatchPairSetNotNowInput, { ...slug, generation: 3, notNow: true }],
    ["start without paths", DispatchPairStartInput, start],
    [
      "start with paths",
      DispatchPairStartInput,
      { ...start, statusPath: "STATUS.md", donePath: "DONE.md", handoffPath: "HANDOFF.md" },
    ],
    ["supervision", DispatchPairSetSupervisionInput, { ...slug, paused: false }],
    ["stop", DispatchPairStopInput, { ...slug, abandon: true, reason: "Stopped" }],
    ["ceiling", DispatchPairRaiseCeilingInput, { ...slug, usd: 250 }],
    [
      "decision answer",
      DispatchPairAnswerDecisionInput,
      { ...slug, decisionId: "d1", optionKey: "yes" },
    ],
    ["pack input", DispatchPairPackInput, { ...slug, ...dir }],
    ["pack result", DispatchPairPackResult, { ...slug, ...packId, ...archive, bytes: 1 }],
    ["unpack input", DispatchPairUnpackInput, { ...archive, ...dir }],
    ["unpack result", DispatchPairUnpackResult, { ...slug, ...packId }],
    ["release input", DispatchPairReleaseInput, { ...slug, ...packId, ...dir }],
    ["release result", DispatchPairReleaseResult, { ...slug, movedTo: "/abs/moved" }],
    ["action result", DispatchPairActionResult, { ok: true, coalesced: false }],
    ["coalesced check-in", DispatchPairActionResult, { ok: true, coalesced: true }],
  ] as const)("keeps the fields for %s", (_name, schema, input) => {
    expect(Schema.decodeSync(schema)(input)).toEqual(input);
  });

  it("requires a successful action result to carry true and a coalescing flag", () => {
    expect(() => decodeAction({ ok: false, coalesced: false })).toThrow();
    expect(() => decodeAction({ ok: true })).toThrow();
  });

  it.each([
    {
      _tag: "DispatchPairError",
      reason: "refused",
      dpCode: "pair_refused",
      dpReason: "already_paused",
      message: "Already paused.",
    },
    {
      _tag: "EnvironmentAuthorizationError",
      requiredScope: "orchestration:operate",
      message: "Access denied.",
    },
  ])("preserves the RPC error envelope $_tag", (input) => {
    expect(encodeRpcError(decodeRpcError(input))).toEqual(input);
  });
});
