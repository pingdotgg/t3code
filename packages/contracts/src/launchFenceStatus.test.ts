import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { LaunchFenceStatus } from "./launchFenceStatus.ts";

const status = {
  okToUpdate: true,
  readAt: "2026-12-10T12:00:00.000Z",
  enforced: true,
  location: { dir: "/state/dp/fence", account: "scratch" },
  hold: {
    state: "closed",
    record: {
      v: 1,
      account: "scratch",
      id: "f-1234abcd",
      operator: "maintenance operator",
      reason: "update",
      closed_at: "2026-12-10T10:00:00Z",
      expires_at: "2026-12-10T13:00:00Z",
      renewed_at: "2026-12-10T11:00:00Z",
    },
  },
  protectedWork: {
    workingThreads: 0,
    runningParts: 0,
    queuedRuns: 0,
    owedWakes: 0,
    scheduledTasksDue: 0,
    pullRequestWatches: 0,
    heldRuns: 0,
    unreadable: false,
    quiet: true,
  },
} as const;

const wire = Schema.fromJsonString(LaunchFenceStatus);
const decode = Schema.decodeUnknownSync(wire);
const encode = Schema.encodeSync(wire);

it.each([
  { label: "a closed fence with zero work", expected: status },
  {
    label: "an open fence and a maximum representable count",
    expected: {
      ...status,
      okToUpdate: false,
      hold: null,
      protectedWork: { ...status.protectedWork, queuedRuns: Number.MAX_SAFE_INTEGER, quiet: false },
    },
  },
])("round-trips $label without dropping fields", ({ expected }) => {
  assert.deepStrictEqual(decode(JSON.stringify(expected)), expected);
  assert.deepStrictEqual(JSON.parse(encode(expected)), expected);
});

it.each([
  { label: "a missing hold", value: { ...status, hold: undefined } },
  { label: "an invalid hold state", value: { ...status, hold: { state: "open" } } },
  {
    label: "a missing quiet flag",
    value: { ...status, protectedWork: { ...status.protectedWork, quiet: undefined } },
  },
  { label: "an empty timestamp", value: { ...status, readAt: "" } },
  { label: "a malformed timestamp", value: { ...status, readAt: "2026-02-30T12:00:00Z" } },
  { label: "a missing timestamp", value: { ...status, readAt: undefined } },
  { label: "a missing account", value: { ...status, location: { dir: "/state/dp/fence" } } },
  {
    label: "a string count",
    value: { ...status, protectedWork: { ...status.protectedWork, runningParts: "1" } },
  },
  {
    label: "a negative count",
    value: { ...status, protectedWork: { ...status.protectedWork, runningParts: -1 } },
  },
  {
    label: "a fractional count",
    value: { ...status, protectedWork: { ...status.protectedWork, runningParts: 0.5 } },
  },
  {
    label: "a count above the maximum safe integer",
    value: {
      ...status,
      protectedWork: { ...status.protectedWork, runningParts: Number.MAX_SAFE_INTEGER + 1 },
    },
  },
])("rejects $label", ({ value }) => {
  assert.throws(() => decode(JSON.stringify(value)));
});

it("strips the fence digest from a decoded status", () => {
  const withDigest = {
    ...status,
    hold: { ...status.hold, record: { ...status.hold.record, token_sha256: "private-digest" } },
  };
  assert.deepStrictEqual(decode(JSON.stringify(withDigest)), status);
});
