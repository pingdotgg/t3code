import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  LaunchFenceHeldError,
  LaunchFenceHold,
  LaunchFenceRecord,
  LaunchFenceUpdateNotAuthorizedError,
  rfc3339Millis,
} from "./launchFence.ts";
import { ServerSelfUpdateError } from "./server.ts";

const digest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const good = {
  v: 1,
  account: "scratch",
  id: "f-1234abcd",
  operator: "maintenance operator",
  reason: "restore services",
  closed_at: "2026-12-10T10:00:00Z",
  expires_at: "2026-12-10T13:00:00Z",
  token_sha256: digest,
};

const decodeRecord = Schema.decodeUnknownExit(LaunchFenceRecord);
const decodeRecordSync = Schema.decodeUnknownSync(LaunchFenceRecord);
const decodeHoldSync = Schema.decodeUnknownSync(LaunchFenceHold);
const decodeHold = Schema.decodeUnknownExit(LaunchFenceHold);
const encodeUpdateError = Schema.encodeSync(ServerSelfUpdateError);
const decodeUpdateError = Schema.decodeUnknownSync(ServerSelfUpdateError);

const decodes = (value: unknown) => decodeRecord(value)._tag;

describe("LaunchFenceRecord", () => {
  it("decodes a version 1 record, with and without renewed_at", () => {
    assert.equal(decodes(good), "Success");
    assert.equal(decodes({ ...good, renewed_at: "2026-12-10T11:00:00Z" }), "Success");
  });

  it("ignores keys it does not know", () => {
    const decoded = decodeRecordSync({ ...good, future_key: 7 });
    assert.deepStrictEqual(Object.keys(decoded).toSorted(), Object.keys(good).toSorted());
  });

  it.each([
    ["a version above 1", { ...good, v: 2 }],
    ["version 0", { ...good, v: 0 }],
    ["a string version", { ...good, v: "1" }],
    ["a missing version", { ...good, v: undefined }],
    ["a missing account", { ...good, account: undefined }],
    ["a missing id", { ...good, id: undefined }],
    ["a missing expires_at", { ...good, expires_at: undefined }],
    ["a missing closed_at", { ...good, closed_at: undefined }],
    ["a missing token digest", { ...good, token_sha256: undefined }],
    ["an unparsable expires_at", { ...good, expires_at: "tomorrow" }],
    ["an unparsable closed_at", { ...good, closed_at: "2026-12-10" }],
    ["an unparsable renewed_at", { ...good, renewed_at: "soon" }],
    ["a non-object", "closed"],
    ["null", null],
  ])("rejects %s", (_name, value) => {
    assert.equal(decodes(value), "Failure");
  });
});

describe("LaunchFenceHold", () => {
  it("drops the token digest from a record it holds", () => {
    const hold = decodeHoldSync({ state: "closed", record: good });
    assert.notProperty(hold.record ?? {}, "token_sha256");
    assert.equal(hold.record?.id, "f-1234abcd");
  });

  it("accepts only the three held states", () => {
    const decode = (state: string) => decodeHold({ state })._tag;
    assert.equal(decode("closed"), "Success");
    assert.equal(decode("stale"), "Success");
    assert.equal(decode("unreadable"), "Success");
    assert.equal(decode("open"), "Failure");
  });
});

describe("rfc3339Millis", () => {
  it.each([
    ["2026-12-10T10:00:00Z", 1796896800000],
    ["2026-12-10T10:00:00.123Z", 1796896800123],
    ["2026-12-10T10:00:00+02:00", 1796889600000],
    ["2026-12-10T10:00:00-05:00", 1796914800000],
    ["2028-02-29T00:00:00Z", 1835395200000],
  ])("reads %s", (value, millis) => {
    assert.equal(rfc3339Millis(value), millis);
  });

  it.each([
    "",
    "not a date",
    "2026-12-10",
    "2026-12-10 10:00:00Z",
    "2026-12-10T10:00:00",
    "2026-12-10t10:00:00z",
    "2026-02-30T00:00:00Z",
    "2027-02-29T00:00:00Z",
    "1900-02-29T00:00:00Z",
    "2026-04-31T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-00-10T00:00:00Z",
    "2026-12-00T00:00:00Z",
    "2026-12-10T24:00:00Z",
    "2026-12-10T10:60:00Z",
    "2026-12-10T10:00:00+24:00",
  ])("refuses %j", (value) => {
    assert.isUndefined(rfc3339Millis(value));
  });
});

describe("launch fence errors", () => {
  it("tells a submitter the account is paused and to retry", () => {
    const message = new LaunchFenceHeldError({ hold: { state: "closed" } }).message;
    assert.include(message, "paused for an update");
    assert.include(message, "Try again");
  });

  it("says when the fence that pauses launches has expired or cannot be read", () => {
    assert.include(new LaunchFenceHeldError({ hold: { state: "stale" } }).message, "expired");
    const unreadable = new LaunchFenceHeldError({
      hold: { state: "unreadable", reason: "the file is empty" },
    }).message;
    assert.include(unreadable, "cannot be read");
    assert.include(unreadable, "the file is empty");
  });

  it.each([
    ["open", "no fence is held"],
    ["stale", "expired"],
    ["unreadable", "cannot be read"],
  ] as const)("names the %s cause and says to take or renew the fence", (cause, words) => {
    const error = new LaunchFenceUpdateNotAuthorizedError({ cause });
    assert.equal(error.cause, cause);
    assert.include(error.message, words);
    assert.include(error.message, "Take or renew the fence");
  });

  it("carries a hold on a self-update refusal", () => {
    const hold = { state: "stale" } as const;
    const error = new ServerSelfUpdateError({
      reason: "The launch fence is not held.",
      launchFence: hold,
    });
    const roundTrip = decodeUpdateError(encodeUpdateError(error));
    assert.deepStrictEqual(roundTrip.launchFence, hold);
    assert.isUndefined(new ServerSelfUpdateError({ reason: "Nothing else." }).launchFence);
  });
});
