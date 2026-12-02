import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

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
