import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { ComputerUseAccessLevel, ComputerUseWindowStateResult } from "@t3tools/contracts";

import { ComputerUseService } from "../../../computerUse/ComputerUseService.ts";
import {
  layerFakeHost,
  label,
  png,
  target,
  typedText,
} from "../../../computerUse/transport.testkit.ts";
import * as Handlers from "./handlers.ts";

const caller = {
  kind: "native-codey",
  sessionId: "verified-native-session",
  label: "Codey",
} as const;
const start = Effect.gen(function* () {
  const service = yield* ComputerUseService;
  yield* service.onHostConnected({ supportsObserve: true, supportsControl: true });
  yield* service.setEnabled(true);
  return service;
});

const approve = Effect.fnUntraced(function* (
  service: ComputerUseService["Service"],
  requestedAccessLevel: ComputerUseAccessLevel,
) {
  const awaiting = yield* Handlers.call(service, caller, "computer_use_request_access", {
    requestedAccessLevel,
    reason: "Review the editor.",
  }).pipe(Effect.forkChild({ startImmediately: true }));
  const { pendingRequest } = yield* service.getState();
  expect(pendingRequest?.caller).toEqual(caller);
  yield* service.approveRequest({
    requestId: pendingRequest!.requestId,
    accessLevel: requestedAccessLevel,
    target,
    disclosureAcknowledged: true,
  });
  expect((yield* Fiber.join(awaiting)).isError).toBe(false);
});

const windowFrom = (result: Effect.Success<ReturnType<typeof Handlers.call>>) => {
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("Expected a text accessibility snapshot");
  return JSON.parse(block.text) as ComputerUseWindowStateResult;
};

it.effect("rejects identity arguments, unpaired observation, and driver tools", () =>
  Effect.gen(function* () {
    const service = yield* start;
    expect(
      yield* Handlers.call(service, caller, "computer_use_request_access", {
        requestedAccessLevel: "view",
        reason: "spoof",
        caller: { sessionId: "borrowed" },
      }),
    ).toMatchObject({ isError: true, content: [{ text: "INVALID_INPUT" }] });
    expect(
      yield* Handlers.call(service, caller, "computer_use_get_window_state", {}),
    ).toMatchObject({ isError: true, content: [{ text: "UNAPPROVED_TARGET" }] });
    expect(yield* Handlers.call(service, caller, "computer_use_list_windows", {})).toMatchObject({
      isError: true,
    });
    expect(
      yield* Handlers.call(service, undefined, "computer_use_request_access", {
        requestedAccessLevel: "view",
        reason: "unverified",
      }),
    ).toMatchObject({ isError: true });
    expect((yield* service.getState()).pendingRequest).toBeNull();
  }).pipe(Effect.provide(layerFakeHost())),
);

it.effect("offers an optional MCP PNG but refuses actions under a view-only grant", () =>
  Effect.gen(function* () {
    const service = yield* start;
    yield* approve(service, "view");
    const pixels = yield* Handlers.call(service, caller, "computer_use_get_window_state", {});
    expect(pixels.content[1]).toEqual({ type: "image", data: png, mimeType: "image/png" });
    expect(pixels).not.toHaveProperty("structuredContent");
    expect(JSON.stringify(pixels.content[0])).toContain(label);
    expect(JSON.stringify(pixels.content[0])).not.toContain(png);
    const textOnly = yield* Handlers.call(service, caller, "computer_use_get_window_state", {
      includeScreenshot: false,
    });
    expect(textOnly.content).toHaveLength(1);
    const snapshot = windowFrom(textOnly);
    expect(
      yield* Handlers.call(service, caller, "computer_use_click_control", {
        snapshotId: snapshot.snapshotId,
        refId: snapshot.elements[0]!.refId,
      }),
    ).toMatchObject({ isError: true, content: [{ text: "INSUFFICIENT_SCOPE" }] });
  }).pipe(Effect.provide(layerFakeHost())),
);

it.effect(
  "uses only latest references, and returns a fresh text-only readback for unconfirmed entry",
  () => {
    const delivered: string[] = [];
    return Effect.gen(function* () {
      const service = yield* start;
      yield* approve(service, "control");
      const observe = Handlers.call(service, caller, "computer_use_get_window_state", {
        includeScreenshot: false,
      });
      const old = windowFrom(yield* observe);
      const current = windowFrom(yield* observe);
      expect(
        yield* Handlers.call(service, caller, "computer_use_click_control", {
          snapshotId: old.snapshotId,
          refId: old.elements[0]!.refId,
        }),
      ).toMatchObject({ isError: true, content: [{ text: "STALE_ELEMENT" }] });
      expect(
        yield* Handlers.call(service, caller, "computer_use_click_control", {
          snapshotId: current.snapshotId,
          refId: current.elements[0]!.refId,
        }),
      ).toMatchObject({ isError: false, content: [{ text: "Delivery confirmed." }] });
      const fresh = windowFrom(yield* observe);
      const args = {
        snapshotId: fresh.snapshotId,
        refId: fresh.elements[1]!.refId,
        text: typedText,
      };
      const result = yield* Handlers.call(service, caller, "computer_use_enter_text", args);
      expect(result.content).toMatchObject([
        { type: "text", text: expect.stringContaining("Do not retry blindly.") },
        { type: "text", text: expect.stringContaining(label) },
      ]);
      expect(JSON.stringify(result)).not.toContain(png);
      expect(JSON.stringify(result)).not.toContain(typedText);
      expect(delivered).toEqual([typedText]);
      expect(yield* Handlers.call(service, caller, "computer_use_enter_text", args)).toMatchObject({
        isError: true,
        content: [{ text: "STALE_ELEMENT" }],
      });
      expect(delivered).toEqual([typedText]);
    }).pipe(
      Effect.provide(
        layerFakeHost({
          enterText: ({ text }) =>
            Effect.sync(() => {
              delivered.push(text);
              return "unconfirmed";
            }),
        }),
      ),
    );
  },
);
