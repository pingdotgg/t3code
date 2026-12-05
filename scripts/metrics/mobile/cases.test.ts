import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { APP_ID, DeviceError } from "../../mobile-behavior/device.ts";
import {
  confirmBackgrounded,
  isAppBackgroundedInAppstate,
  isSuspendedInspectorError,
  coldReopenPainted,
  shouldStopReopenProfile,
} from "./cases.ts";

it.live("confirmBackgrounded requires an app:background mark after beforeHomeAt", () =>
  Effect.gen(function* () {
    let calls = 0;
    const device = {
      evaluate: () => {
        calls++;
        const marks =
          calls === 1
            ? [
                { at: 100, mark: "app:background" },
                { at: 200, mark: "app:active" },
              ]
            : [
                { at: 100, mark: "app:background" },
                { at: 200, mark: "app:active" },
                { at: 500, mark: "app:background" },
              ];
        return Effect.succeed(JSON.stringify({ marks }));
      },
      run: () => Effect.succeed("{}"),
    };
    const result = yield* confirmBackgrounded(device, 300, {
      allowSuspendedFallback: true,
      timeoutMs: 1_500,
    });
    expect(result).toEqual({ backgroundAt: 500, confirmedByMark: true });
    expect(calls).toBe(2);
  }),
);

it.live("confirmBackgrounded fails on arbitrary inspector failures instead of assuming away", () =>
  Effect.gen(function* () {
    const device = {
      evaluate: () =>
        Effect.fail(new DeviceError({ message: "Metro at http://127.0.0.1:8081 did not answer." })),
      run: () => Effect.succeed(JSON.stringify({ data: { appBundleId: "com.apple.springboard" } })),
    };
    const outcome = yield* Effect.result(
      confirmBackgrounded(device, 300, { allowSuspendedFallback: true, timeoutMs: 500 }),
    );
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      expect(outcome.failure.message).toContain("Inspector failed while confirming backgrounding");
    }
  }),
);

it.live(
  "confirmBackgrounded accepts suspended inspector silence only when appstate confirms another app",
  () =>
    Effect.gen(function* () {
      const stillForeground = {
        evaluate: () => Effect.fail(new DeviceError({ message: "The inspector did not answer." })),
        run: () => Effect.succeed(JSON.stringify({ data: { appBundleId: APP_ID } })),
      };
      const failed = yield* Effect.result(
        confirmBackgrounded(stillForeground, 300, { allowSuspendedFallback: true, timeoutMs: 300 }),
      );
      expect(failed._tag).toBe("Failure");

      const onHomeScreen = {
        evaluate: () => Effect.fail(new DeviceError({ message: "The inspector did not answer." })),
        run: () =>
          Effect.succeed(JSON.stringify({ data: { appBundleId: "com.apple.springboard" } })),
      };
      const confirmed = yield* confirmBackgrounded(onHomeScreen, 300, {
        allowSuspendedFallback: true,
        timeoutMs: 300,
      });
      expect(confirmed).toEqual({ backgroundAt: 300, confirmedByMark: false });
    }),
);

it("classifies suspended inspector errors and appstate payloads strictly", () => {
  expect(isSuspendedInspectorError("The inspector did not answer.")).toBe(true);
  expect(isSuspendedInspectorError("No app on iPhone 18 Pro is attached to Metro.")).toBe(true);
  expect(isSuspendedInspectorError("Metro at http://127.0.0.1:8081 did not answer.")).toBe(false);
  expect(isSuspendedInspectorError("__t3Behavior.timeline() threw ReferenceError")).toBe(false);

  expect(isAppBackgroundedInAppstate(JSON.stringify({ data: { appBundleId: APP_ID } }))).toBe(
    false,
  );
  expect(
    isAppBackgroundedInAppstate(JSON.stringify({ data: { appBundleId: "com.apple.springboard" } })),
  ).toBe(true);
  expect(isAppBackgroundedInAppstate("not json")).toBe(false);
});

it("keeps profiling reopen-cold-thread until thread-fresh rather than stopping at list-live", () => {
  const listLiveOnly = JSON.stringify({
    marks: [
      { at: 100, mark: "js-start" },
      { at: 300, mark: "connection:e1:connected" },
      { at: 400, mark: "shell:e1:live" },
      { at: 420, mark: "thread:t1:synchronizing:10" },
    ],
  });
  expect(shouldStopReopenProfile("reopen-cold-thread", listLiveOnly, 1, { thread: "t1" })).toBe(
    false,
  );
  expect(shouldStopReopenProfile("reopen-cold", listLiveOnly, 1, { thread: "t1" })).toBe(true);

  const threadFresh = JSON.stringify({
    marks: [
      { at: 100, mark: "js-start" },
      { at: 300, mark: "connection:e1:connected" },
      { at: 400, mark: "shell:e1:live" },
      { at: 550, mark: "thread:t1:live:10" },
    ],
  });
  expect(shouldStopReopenProfile("reopen-cold-thread", threadFresh, 1, { thread: "t1" })).toBe(
    true,
  );

  // Warm reopen stops only after app:active -> connected + shell:live (+ fresh when on a thread).
  const warmReconnecting = JSON.stringify({
    marks: [
      { at: 100, mark: "js-start" },
      { at: 1_000, mark: "app:background" },
      { at: 2_000, mark: "app:active" },
      { at: 2_100, mark: "connection:e1:connected" },
    ],
  });
  expect(
    shouldStopReopenProfile("reopen-warm", warmReconnecting, 1, {
      origin: "app:active",
      afterAt: 1_000,
    }),
  ).toBe(false);

  const warmLive = JSON.stringify({
    marks: [
      { at: 100, mark: "js-start" },
      { at: 1_000, mark: "app:background" },
      { at: 2_000, mark: "app:active" },
      { at: 2_100, mark: "connection:e1:connected" },
      { at: 2_250, mark: "shell:e1:live" },
    ],
  });
  expect(
    shouldStopReopenProfile("reopen-warm", warmLive, 1, {
      origin: "app:active",
      afterAt: 1_000,
    }),
  ).toBe(true);
  expect(
    shouldStopReopenProfile("reopen-warm-thread", warmLive, 1, {
      origin: "app:active",
      afterAt: 1_000,
      thread: "t1",
      messages: 5,
    }),
  ).toBe(false);
});

it("holds a cold reopen round for its paint milestone after the data is live", () => {
  const fresh = {
    case: "reopen-cold-thread",
    round: 1,
    splashMs: 560,
    homeRowsMs: null,
    contentMs: null,
    connectedMs: 327,
    shellMs: 331,
    freshMs: 331,
  };
  // The thread went fresh at 331 ms, before its rows painted: the round must not end yet.
  expect(coldReopenPainted(fresh, "thread")).toBe(false);
  expect(coldReopenPainted({ ...fresh, contentMs: 1122 }, "thread")).toBe(true);
  expect(coldReopenPainted({ ...fresh, contentMs: 1122, splashMs: null }, "thread")).toBe(false);
  expect(coldReopenPainted({ ...fresh, freshMs: null }, "home")).toBe(false);
  expect(coldReopenPainted({ ...fresh, freshMs: null, homeRowsMs: 613 }, "home")).toBe(true);
});
