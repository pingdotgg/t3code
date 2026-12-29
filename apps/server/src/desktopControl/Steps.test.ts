import { describe, expect, it } from "@effect/vitest";
import {
  type DesktopActResult,
  DesktopCommandError,
  DesktopControlUnavailableError,
  type DesktopStep,
  type DesktopStepInput,
} from "@t3tools/contracts/desktopControl";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Actor from "./Actor.ts";
import * as ClickFinder from "./ClickFinder.ts";
import { parseCommands } from "./Commands.ts";
import * as DesktopControl from "./DesktopControl.ts";
import * as Steps from "./Steps.ts";

const isUnavailable = Schema.is(DesktopControlUnavailableError);
const caller = { threadId: ThreadId.make("thread-a") };
const frame = { data: "jpeg", width: 1568, height: 1013 };

const setup = (options: {
  readonly configured?: boolean;
  readonly locate?: (step: DesktopStep) => Actor.Located;
  readonly met?: boolean;
  readonly act?: (commands: string) => DesktopActResult | DesktopControlUnavailableError;
  readonly clickFinder?: boolean;
}) => {
  const acted: Array<string> = [];
  const located: Array<string> = [];
  const desktop = Layer.succeed(DesktopControl.DesktopControl, {
    snapshot: () => Effect.die("unused"),
    observe: () =>
      Effect.succeed({
        display: 0,
        displays: [],
        frontApp: "Slack",
        pointer: null,
        ink: [],
        screenshot: { mimeType: "image/jpeg" as const, ...frame },
      }),
    act: (input) => {
      // Every line a step becomes must get past desktop_act's real parser.
      const parsed = parseCommands(input.commands, frame);
      if (!parsed.ok) {
        return Effect.fail(new DesktopCommandError({ line: parsed.line, reason: parsed.reason }));
      }
      acted.push(input.commands);
      const result = options.act?.(input.commands) ?? {
        results: parsed.lines.map(({ line }) => ({ line, status: "done" as const })),
      };
      return isUnavailable(result) ? Effect.fail(result) : Effect.succeed(result);
    },
    openLauncher: Effect.void,
    pillThread: Effect.undefined,
    voice: () => Effect.fail(new DesktopControlUnavailableError({ reason: "Steps never speak." })),
    voiceState: Effect.succeed({
      enabled: false,
      engine: "apple" as const,
      voice: "af_heart",
      speed: 1,
      liveVoice: false,
      kokoro: { state: "unavailable" as const },
    }),
    previewVoice: () =>
      Effect.fail(new DesktopControlUnavailableError({ reason: "Steps never speak." })),
    setListening: () =>
      Effect.fail(
        new DesktopControlUnavailableError({ reason: "Steps never use the microphone." }),
      ),
    useThread: () =>
      Effect.fail(new DesktopControlUnavailableError({ reason: "Steps never move the pill." })),
    extended: () => Effect.succeed({}),
    speakReply: () =>
      Effect.fail(new DesktopControlUnavailableError({ reason: "desktop_step never replies" })),
    show: () =>
      Effect.fail(
        new DesktopControlUnavailableError({ reason: "Steps never show a reader card." }),
      ),
    pingPill: () => Effect.void,
  });
  const actor = Layer.succeed(Actor.Actor, {
    configured: Effect.succeed(options.configured ?? true),
    locate: (_, step) =>
      Effect.sync(() => {
        located.push(step.target ?? "");
        return options.locate?.(step) ?? { kind: "found", x: 120, y: 340 };
      }),
    check: () => Effect.succeed({ met: options.met ?? true, observed: "The DM is open." }),
  });
  const finder = Layer.succeed(
    ClickFinder.ClickFinder,
    ClickFinder.ClickFinder.of({
      configured: Effect.succeed(options.clickFinder ?? false),
      streams: Effect.succeed(false),
      status: Effect.succeed({ state: "off" }),
      // desktop_act, not desktop_step, asks the click finder about a described click.
      locate: () => Effect.fail(new ClickFinder.ClickFinderError({ reason: "Not asked here." })),
      locateCached: () => Effect.succeedNone,
      prefetch: () => Effect.void,
      upload: () => Effect.void,
      endStream: Effect.void,
      tiles: () => Effect.succeed([]),
    }),
  );
  return { acted, located, layer: Layer.mergeAll(desktop, actor, finder) };
};

const run = (
  input: DesktopStepInput,
  layer: Layer.Layer<DesktopControl.DesktopControl | Actor.Actor | ClickFinder.ClickFinder>,
) => Steps.run(input, caller).pipe(Effect.provide(layer));

describe("desktop_step", () => {
  it.effect("sends clicks to the click finder as descriptions when one is configured", () =>
    Effect.gen(function* () {
      const steps: DesktopStepInput["steps"] = [
        { action: "click", target: "Sam Rivera in the sidebar", expect: "the DM is open" },
        { action: "double-click", target: "the report file" },
      ];
      const withFinder = setup({ clickFinder: true });
      const result = yield* run({ steps }, withFinder.layer);
      expect(withFinder.acted).toEqual([
        'click "Sam Rivera in the sidebar"\nsleep 400',
        'double-click "the report file"',
      ]);
      expect(withFinder.located).toEqual([]);
      expect(result.steps.every((step) => step.status === "done")).toBe(true);

      const withoutFinder = setup({ clickFinder: false });
      yield* run({ steps }, withoutFinder.layer);
      expect(withoutFinder.acted).toEqual(["click 120 340\nsleep 400", "double-click 120 340"]);
    }),
  );

  it.effect("runs routine steps as desktop_act lines with the actor's points", () =>
    Effect.gen(function* () {
      const { acted, layer } = setup({});
      const result = yield* run(
        {
          steps: [
            { action: "open", text: "Slack" },
            { action: "click", target: "Sam Rivera in the sidebar", expect: "the DM is open" },
            { action: "type", target: "the message composer", text: "On my way" },
            { action: "press", text: "cmd+t" },
            { action: "double-click", target: "the report file" },
            { action: "right-click", target: "the report file" },
            { action: "scroll", target: "the message list", text: "down 5" },
            { action: "scroll", target: "the message list", text: "up" },
          ],
        },
        layer,
      );
      expect(acted).toEqual([
        'open "Slack"',
        "click 120 340\nsleep 400",
        'click 120 340\ntype "On my way"',
        "press cmd+t",
        "double-click 120 340",
        "right-click 120 340",
        "scroll down 5 120 340",
        "scroll up 120 340",
      ]);
      expect(result.escalation).toBeUndefined();
      expect(result.steps.every((step) => step.status === "done")).toBe(true);
      expect(result.steps[1]).toMatchObject({
        found: { x: 120, y: 340 },
        observed: "The DM is open.",
      });
    }),
  );

  it.effect("hands back only when it cannot find the target or the result is wrong", () =>
    Effect.gen(function* () {
      const ambiguous = setup({
        locate: () => ({ kind: "escalate", reason: "ambiguous", detail: "Two Sams." }),
      });
      const first = yield* run(
        {
          steps: [
            { action: "click", target: "Sam" },
            { action: "press", text: "return" },
          ],
        },
        ambiguous.layer,
      );
      expect(ambiguous.acted).toEqual([]);
      expect(first.escalation).toEqual({ step: 0, reason: "ambiguous", detail: "Two Sams." });
      expect(first.steps.map((step) => step.status)).toEqual(["escalated", "skipped"]);

      // Sending is the planner's call; the actor runs it without a second check.
      const sending = setup({});
      const sent = yield* run(
        {
          steps: [
            { action: "type", target: "the message composer", text: "On my way\n" },
            { action: "click", target: "the Send button" },
          ],
        },
        sending.layer,
      );
      expect(sent.escalation).toBeUndefined();
      expect(sending.acted).toEqual(['click 120 340\ntype "On my way\\n"', "click 120 340"]);

      const wrong = setup({ met: false });
      const checked = yield* run(
        { steps: [{ action: "click", target: "Sam", expect: "the DM is open" }] },
        wrong.layer,
      );
      expect(checked.escalation?.reason).toBe("unexpected");
    }),
  );

  it.effect("ends the loop on a user stop, and is off without an actor model", () =>
    Effect.gen(function* () {
      const stopped = setup({
        act: (commands) => ({
          results: [{ line: commands, status: "done" }],
          stopped: "The user pressed Escape twice, which stops Tandem and ends this turn.",
        }),
      });
      const result = yield* run(
        {
          steps: [
            { action: "press", text: "cmd+t" },
            { action: "press", text: "cmd+l" },
          ],
        },
        stopped.layer,
      );
      expect(stopped.acted).toEqual(["press cmd+t"]);
      expect(result.stopped).toContain("Escape");
      expect(result.steps.map((step) => step.status)).toEqual(["failed", "skipped"]);

      const refused = setup({
        act: (commands) =>
          commands === "press cmd+l"
            ? new DesktopControlUnavailableError({ reason: "Tandem is off." })
            : { results: [{ line: commands, status: "done" }] },
      });
      const partial = yield* run(
        {
          steps: [
            { action: "press", text: "cmd+t" },
            { action: "press", text: "cmd+l" },
            { action: "press", text: "cmd+w" },
          ],
        },
        refused.layer,
      );
      expect(partial.steps.map((step) => [step.status, step.detail])).toEqual([
        ["done", undefined],
        ["failed", "Tandem is off."],
        ["skipped", undefined],
      ]);

      const off = yield* run(
        { steps: [{ action: "press", text: "cmd+t" }] },
        setup({ configured: false }).layer,
      ).pipe(Effect.flip);
      expect(off.message).toContain("no actor model");
    }),
  );
});

describe("Actor.parseLocateReply", () => {
  const ultrawide = { data: "jpeg", width: 1568, height: 656 };

  it.effect("accepts Qwen3-VL [x, y] pair in x and scales its 0-1000 coordinates", () =>
    Effect.gen(function* () {
      const normalized = Actor.usesNormalizedGrid("qwen/qwen3-vl-30b-a3b-instruct");
      expect(normalized).toBe(true);
      expect(Actor.usesNormalizedGrid("claude-haiku-4-5")).toBe(false);

      const first = yield* Actor.parseLocateReply(
        ultrawide,
        '{"found": true, "x": [820, 213], "y": 213}',
        { normalized },
      );
      expect(first).toEqual({ kind: "found", x: 1286, y: 140 });

      const second = yield* Actor.parseLocateReply(
        ultrawide,
        '{"found": true, "x": [557, 122], "y": 122}',
        { normalized },
      );
      expect(second).toEqual({ kind: "found", x: 873, y: 80 });

      const pairOnly = yield* Actor.parseLocateReply(
        ultrawide,
        '{"found": true, "x": [500, 500]}',
        {
          normalized,
        },
      );
      expect(pairOnly).toEqual({ kind: "found", x: 784, y: 328 });

      const box = yield* Actor.parseLocateReply(
        ultrawide,
        '{"found": true, "bbox_2d": [400, 200, 600, 400]}',
        { normalized },
      );
      expect(box).toEqual({ kind: "found", x: 784, y: 197 });

      const rawPixels = yield* Actor.parseLocateReply(
        ultrawide,
        '{"found": true, "x": 1287, "y": 143}',
      );
      expect(rawPixels).toEqual({ kind: "found", x: 1287, y: 143 });
    }),
  );

  it.effect("reads x and y ranges as their midpoints, including a one-item y", () =>
    Effect.gen(function* () {
      const oneItemY = yield* Actor.parseLocateReply(
        ultrawide,
        '{"found":true,"x":[24,54],"y":[55]}',
        { normalized: true },
      );
      expect(oneItemY).toEqual({ kind: "found", x: 61, y: 36 });

      const bothRanges = yield* Actor.parseLocateReply(
        ultrawide,
        '{"found":true,"x":[24,54],"y":[55,60]}',
        { normalized: true },
      );
      expect(bothRanges).toEqual({ kind: "found", x: 61, y: 38 });
    }),
  );
});
