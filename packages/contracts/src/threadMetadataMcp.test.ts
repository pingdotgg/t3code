import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ThreadBrief, ThreadBriefUpdate } from "./threadBrief.ts";
import { ThreadMetadataMcpUpdateInput } from "./threadMetadataMcp.ts";

const decodeUpdate = Schema.decodeUnknownSync(ThreadMetadataMcpUpdateInput);

describe("ThreadMetadataMcpUpdateInput", () => {
  it("rejects malformed client request ids without normalizing valid keys", () => {
    const validKey = "metadata-\ud83d\ude80-1";
    assert.equal(
      decodeUpdate({ action: "regenerate_title", clientRequestId: validKey }).clientRequestId,
      validKey,
    );
    assert.throws(() =>
      decodeUpdate({ action: "regenerate_title", clientRequestId: "metadata-\ud800" }),
    );
    assert.throws(() =>
      decodeUpdate({ action: "regenerate_title", clientRequestId: "metadata-\udc00" }),
    );
  });
});

describe("ThreadMetadataMcpUpdateInput brief", () => {
  it("takes a one-line goal and next step only with the brief action", () => {
    assert.deepInclude(decodeUpdate({ action: "brief", goal: "Ship #12", next: "Wait for CI" }), {
      goal: "Ship #12",
      next: "Wait for CI",
    });
    assert.equal(decodeUpdate({ action: "brief", goal: "Ship #12", next: null }).next, null);
    assert.throws(() => decodeUpdate({ action: "brief" }));
    assert.throws(() => decodeUpdate({ action: "brief", goal: "Ship\nit" }));
    assert.throws(() => decodeUpdate({ action: "brief", goal: "x".repeat(281) }));
    assert.throws(() => decodeUpdate({ action: "rename", title: "New", goal: "Ship #12" }));
    assert.throws(() => decodeUpdate({ action: "regenerate_title", next: "Wait" }));
  });
});

describe("ThreadMetadataMcpUpdateInput brief status", () => {
  it("takes a multi-line plain-language status only with the brief action, and a longer one for the server to cut", () => {
    const status = "We are mid-way.\nTwo of three fixes are in.";
    assert.equal(decodeUpdate({ action: "brief", goal: "Ship #12", status }).status, status);
    assert.equal(decodeUpdate({ action: "brief", goal: "Ship #12", status: null }).status, null);
    assert.equal(
      decodeUpdate({ action: "brief", goal: "Ship #12", status: "x".repeat(1_500) }).status?.length,
      1_500,
    );
    assert.throws(() =>
      decodeUpdate({ action: "brief", goal: "Ship #12", status: "x".repeat(4_801) }),
    );
    assert.throws(() => decodeUpdate({ action: "brief", goal: "Ship #12", status: "  " }));
    assert.throws(() => decodeUpdate({ action: "rename", title: "New", status }));
  });

  it("reads a stored brief with no status, and one with", () => {
    const decode = Schema.decodeUnknownSync(ThreadBrief);
    const base = { goal: "g", next: null, updatedAt: "2026-03-01T00:00:00.000Z" };
    assert.isUndefined(decode(base).status);
    assert.equal(decode({ ...base, status: "Fine." }).status, "Fine.");
    const update = Schema.decodeUnknownSync(ThreadBriefUpdate);
    assert.throws(() => update({ goal: "g", next: null, status: "x".repeat(1_201) }));
  });
});
