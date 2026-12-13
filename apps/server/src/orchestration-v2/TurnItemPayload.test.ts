import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodeTurnItemPayload, decodeTurnItemPayloadSync } from "./TurnItemPayload.ts";

// A row as written by a server with device approval; this branch knows the type.
const elevationRequest = {
  id: "elevation:c992f488-d1ed-4c24-9684-689affe32708",
  threadId: "thread:unknown-turn-items",
  runId: "run:thread:unknown-turn-items:ordinal:205",
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 205_000_007,
  status: "completed",
  title: null,
  startedAt: "2026-11-03T12:00:18.792Z",
  completedAt: "2026-11-03T12:00:59.049Z",
  updatedAt: "2026-11-03T12:00:59.049Z",
  type: "elevation_request",
  requestId: "c992f488-d1ed-4c24-9684-689affe32708",
  kind: "sudo",
  argv: ["sudo", "/bin/ls", "/var/root"],
  runAs: "root",
  elevationStatus: "approved",
  cwd: "/repo",
  host: "mac",
  warnings: [],
  explanation: null,
  payload: null,
  resolvedBy: { deviceLabel: "phone" },
};
// A latch capability lease recorded in its thread.
const capabilityRequest = {
  ...elevationRequest,
  kind: "capability",
  argv: undefined,
  runAs: undefined,
  cwd: undefined,
  warnings: undefined,
  explanation: undefined,
  capability: {
    id: "cloudflare.dns.write",
    verb: "http_proxy",
    target: "https://api.cloudflare.com/client/v4/zones/*/dns_records*",
    methods: ["POST"],
    leaseTtlSecs: 900,
    maxUses: 20,
  },
  payload: "e30",
};
// The same row from a server with an item type this one lacks.
const futureItem = { ...elevationRequest, type: "future_item" };

it.effect("reads an unknown turn item type as a notice in its place", () =>
  Effect.gen(function* () {
    const item = yield* decodeTurnItemPayload(JSON.stringify(futureItem));
    assert.strictEqual(item.type, "system_notice");
    assert.strictEqual(String(item.id), futureItem.id);
    assert.strictEqual(item.ordinal, futureItem.ordinal);
    assert.strictEqual(String(item.runId), futureItem.runId);
    assert.strictEqual(item.status, "completed");
    assert.include(item.type === "system_notice" ? item.message : "", "future_item");
    assert.notProperty(item, "argv");
  }),
);

it.effect("settles an unknown turn item that was still in progress", () =>
  Effect.gen(function* () {
    for (const status of ["idle", "pending", "running", "waiting"]) {
      const item = yield* decodeTurnItemPayload(JSON.stringify({ ...futureItem, status }));
      assert.strictEqual(item.status, "cancelled");
    }
    const failed = yield* decodeTurnItemPayload(
      JSON.stringify({ ...futureItem, status: "failed" }),
    );
    assert.strictEqual(failed.status, "failed");
  }),
);

it.effect("still rejects a malformed row of a known type", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      decodeTurnItemPayload(JSON.stringify({ ...elevationRequest, type: "system_notice" })),
    );
    assert.isTrue(Exit.isFailure(exit));
    const invalid = yield* Effect.exit(decodeTurnItemPayload("{not json"));
    assert.isTrue(Exit.isFailure(invalid));
  }),
);

it.effect("decodes elevation requests strictly, never as notices", () =>
  Effect.gen(function* () {
    const item = yield* decodeTurnItemPayload(JSON.stringify(elevationRequest));
    assert.strictEqual(item.type, "elevation_request");
    const { cwd: _cwd, ...withoutCwd } = elevationRequest;
    const exit = yield* Effect.exit(decodeTurnItemPayload(JSON.stringify(withoutCwd)));
    assert.isTrue(Exit.isFailure(exit));
  }),
);

it.effect("decodes stored capability requests strictly beside sudo ones", () =>
  Effect.gen(function* () {
    const item = yield* decodeTurnItemPayload(JSON.stringify(capabilityRequest));
    assert.strictEqual(item.type === "elevation_request" && item.kind, "capability");
    assert.notProperty(item, "argv");
    const sudo = decodeTurnItemPayloadSync(JSON.stringify(elevationRequest));
    assert.strictEqual(sudo.type === "elevation_request" && sudo.kind, "sudo");
    const { capability: _capability, ...withoutCapability } = capabilityRequest;
    const exit = yield* Effect.exit(decodeTurnItemPayload(JSON.stringify(withoutCapability)));
    assert.isTrue(Exit.isFailure(exit));
  }),
);

it("reads unknown turn item types as notices on the synchronous path too", () => {
  const item = decodeTurnItemPayloadSync(JSON.stringify({ ...futureItem, status: "running" }));
  assert.strictEqual(item.type, "system_notice");
  assert.strictEqual(String(item.id), futureItem.id);
  assert.strictEqual(item.status, "cancelled");
  assert.strictEqual(
    decodeTurnItemPayloadSync(JSON.stringify(elevationRequest)).type,
    "elevation_request",
  );
  assert.throws(() =>
    decodeTurnItemPayloadSync(JSON.stringify({ ...elevationRequest, type: "system_notice" })),
  );
  assert.throws(() => decodeTurnItemPayloadSync("{not json"));
});

it.effect("parses each turn item JSON payload at most once across effect and sync paths", () =>
  Effect.gen(function* () {
    const knownPayload = JSON.stringify(elevationRequest);
    const unknownPayload = JSON.stringify(futureItem);
    const invalidKnownPayload = JSON.stringify({ ...elevationRequest, type: "system_notice" });
    const parseSpy = vi.spyOn(JSON, "parse");

    try {
      const known = yield* decodeTurnItemPayload(knownPayload);
      assert.strictEqual(known.type, "elevation_request");
      assert.strictEqual(parseSpy.mock.calls.length, 1);

      parseSpy.mockClear();
      const knownSync = decodeTurnItemPayloadSync(knownPayload);
      assert.strictEqual(knownSync.type, "elevation_request");
      assert.strictEqual(parseSpy.mock.calls.length, 1);

      parseSpy.mockClear();
      const unknown = yield* decodeTurnItemPayload(unknownPayload);
      assert.strictEqual(unknown.type, "system_notice");
      assert.strictEqual(parseSpy.mock.calls.length, 1);

      parseSpy.mockClear();
      const unknownSync = decodeTurnItemPayloadSync(unknownPayload);
      assert.strictEqual(unknownSync.type, "system_notice");
      assert.strictEqual(parseSpy.mock.calls.length, 1);

      parseSpy.mockClear();
      const invalidKnown = yield* Effect.result(decodeTurnItemPayload(invalidKnownPayload));
      assert.isTrue(Result.isFailure(invalidKnown) && Schema.isSchemaError(invalidKnown.failure));
      assert.strictEqual(parseSpy.mock.calls.length, 1);

      parseSpy.mockClear();
      assert.throws(() => decodeTurnItemPayloadSync(invalidKnownPayload));
      assert.strictEqual(parseSpy.mock.calls.length, 1);

      parseSpy.mockClear();
      const malformed = yield* Effect.result(decodeTurnItemPayload("{not json"));
      assert.isTrue(Result.isFailure(malformed) && Schema.isSchemaError(malformed.failure));
      assert.strictEqual(parseSpy.mock.calls.length, 1);

      parseSpy.mockClear();
      assert.throws(() => decodeTurnItemPayloadSync("{not json"));
      assert.strictEqual(parseSpy.mock.calls.length, 1);
    } finally {
      parseSpy.mockRestore();
    }
  }),
);
