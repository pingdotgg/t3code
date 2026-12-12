import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as AgentCursor from "./agentCursor.ts";

const element = (
  role: string,
  bounds: { x: number; y: number; width: number; height: number } | null,
) => ({
  ref: 1,
  role,
  name: null,
  value: null,
  enabled: true,
  editable: false,
  actions: [],
  bounds,
  description: null,
  states: [],
  depth: 0,
  path: [0],
  stableId: null,
});

describe("agent cursor signals", () => {
  it("looks at the window's title area, and not at all without a window frame", () => {
    const target = AgentCursor.lookTarget({
      elements: [
        element("button", { x: 5, y: 5, width: 10, height: 10 }),
        element("window", { x: 2872, y: 354, width: 230, height: 408 }),
      ],
    });
    assert.deepEqual(target?.point, { x: 2987, y: 368 });
    assert.isUndefined(
      AgentCursor.lookTarget({
        elements: [element("window", { x: 0, y: 0, width: 0, height: 0 })],
      }),
    );
  });

  it("names agents from provider instance ids when no display name is known", () => {
    assert.strictEqual(AgentCursor.fallbackAgentName("claudeAgent"), "Claude");
    assert.strictEqual(AgentCursor.fallbackAgentName("codex-work"), "Codex");
    assert.strictEqual(AgentCursor.fallbackAgentName("my-runner"), "my-runner");
    assert.strictEqual(AgentCursor.fallbackAgentName(""), "Agent");
  });

  it("maps actions to the cue the user sees", () => {
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "menu", path: ["File", "New"] }, "window"),
      "menu",
    );
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "perform", action: "press" }, "combo_box"),
      "menu",
    );
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "perform", action: "press" }, "button"),
      "click",
    );
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "scroll", dx: 0, dy: -300 }, "group"),
      "scrollUp",
    );
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "perform", action: "scroll_left_by_page" }, "group"),
      "scrollLeft",
    );
    assert.strictEqual(
      AgentCursor.cursorCue({ kind: "click", button: "left", count: 2 }, "table_cell"),
      "doubleClick",
    );
  });

  it.effect(
    "waits for the cursor to land before the step runs, and not at all without a desktop app",
    () =>
      Effect.gen(function* () {
        const sent: Array<{ readonly durationMs?: number | undefined }> = [];
        const attached = yield* AgentCursor.make.pipe(
          Effect.provide(
            DesktopTelemetryReceiver.layerTest({
              showComputerCursor: (cursor) =>
                Effect.sync(() => {
                  sent.push(cursor);
                  return true;
                }),
            }),
          ),
        );
        const click = { kind: "click", button: "left", count: 1 } as const;
        const landed = yield* Deferred.make<void>();
        yield* attached
          .point("env:t:codex:s", click, { x: 2000, y: 0 })
          .pipe(Effect.andThen(Deferred.succeed(landed, undefined)), Effect.forkChild);
        yield* TestClock.adjust("200 millis");
        const glide = sent.at(-1)?.durationMs ?? 0;
        assert.isAbove(glide, 200);
        assert.isFalse(yield* Deferred.isDone(landed));
        yield* TestClock.adjust(`${glide} millis`);
        yield* Deferred.await(landed);

        // Without the desktop app nothing is shown, so nothing waits.
        const headless = yield* AgentCursor.make.pipe(
          Effect.provide(DesktopTelemetryReceiver.layerTest()),
        );
        yield* headless.point("env:t:codex:s", click, { x: 500, y: 500 });
      }),
  );
});
