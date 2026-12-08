import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
    assert.strictEqual(AgentCursor.cursorCue({ kind: "press" }, "combo_box"), "menu");
    assert.strictEqual(AgentCursor.cursorCue({ kind: "press" }, "button"), "click");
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
    "bounds the pre-action glide wait to POINTER_LEAD_MS and skips waiting when headless or foreground",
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
        // Cross-screen move produces a >160 ms visual glide, but the server wait caps at 160 ms.
        yield* attached.point("env:t:codex:s", { kind: "move" }, { x: 0, y: 0 }, { wait: false });
        const longMove = yield* Effect.forkChild(
          attached.point(
            "env:t:codex:s",
            { kind: "click", button: "left", count: 1 },
            {
              x: 2000,
              y: 0,
            },
          ),
        );
        yield* TestClock.adjust("160 millis");
        yield* Fiber.join(longMove);
        assert.isAbove(sent.at(-1)?.durationMs ?? 0, 160);

        // Foreground steps already wait POINTER_LEAD_MS inside nativeWorker, so point returns at once.
        yield* attached.point(
          "env:t:codex:s",
          { kind: "click", button: "left", count: 1, foreground: true },
          { x: 10, y: 10 },
        );

        // Headless server (no desktop app): silent no-op with zero wait.
        const headless = yield* AgentCursor.make.pipe(
          Effect.provide(DesktopTelemetryReceiver.layerTest()),
        );
        yield* headless.point(
          "env:t:codex:s",
          { kind: "click", button: "left", count: 1 },
          {
            x: 500,
            y: 500,
          },
        );
      }),
  );
});
