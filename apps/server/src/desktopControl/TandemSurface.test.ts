import { expect, it } from "@effect/vitest";
import { TandemSurfaceRequest } from "@t3tools/contracts/tandemSurface";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { MacHelper } from "./DesktopControl.ts";
import * as TandemSurface from "./TandemSurface.ts";

const decodeRequest = Schema.decodeSync(Schema.fromJsonString(TandemSurfaceRequest));

/** A helper that names every call it gets, and the desktop app's end of the pipes. */
const setup = Effect.gen(function* () {
  const helperCalls: Array<string> = [];
  const exits = yield* Queue.unbounded<void>();
  const said = (name: string) => () => Effect.sync(() => void helperCalls.push(name));
  // Only what the surface touches.
  const helper = {
    exits: Stream.fromQueue(exits),
    stops: Stream.never,
    prompts: Stream.never,
    stop: said("stop")(),
    voice: said("voice"),
    status: said("status"),
    openLauncher: said("launcher")(),
    act: () => Effect.sync(() => (helperCalls.push("act"), { results: [] })),
  } as unknown as MacHelper["Service"];
  const fromApp = yield* Queue.unbounded<string>();
  const toApp = yield* Queue.unbounded<TandemSurfaceRequest>();
  const surface = yield* TandemSurface.fromLines(Stream.fromQueue(fromApp), (line) =>
    Queue.offer(toApp, decodeRequest(line)),
  );
  const say = (line: object) => Queue.offer(fromApp, JSON.stringify(line));
  const app = {
    say,
    /** Answers the next request and returns what it asked. */
    next: Effect.gen(function* () {
      const { id, request } = yield* Queue.take(toApp);
      yield* say({ id, ok: true });
      return request;
    }),
    asked: Queue.size(toApp),
  };
  return { helperCalls, exits, app, toApp, tandem: yield* TandemSurface.drawnBy(helper, surface) };
});

it.effect("the desktop app gets the pill only while the live session is on", () =>
  Effect.gen(function* () {
    const { helperCalls, exits, app, tandem } = yield* setup;
    const pointer = [{ kind: "click", at: { x: 1, y: 1 } }] as never;
    yield* tandem.voice(false, false, "apple", false);
    yield* tandem.status(true, "Reading");
    yield* tandem.act(pointer, 1);
    yield* tandem.openLauncher;
    expect(helperCalls).toEqual(["voice", "status", "act", "launcher"]);
    expect(yield* app.asked).toBe(0);

    const on = yield* Effect.forkChild(tandem.voice(false, false, "apple", true));
    expect(yield* app.next).toEqual({ op: "voice", session: true });
    yield* Fiber.join(on);

    // The agent's clicks land under the pill, which takes the user's again afterwards.
    helperCalls.length = 0;
    const acting = yield* Effect.forkChild(tandem.act(pointer, 1));
    expect(yield* app.next).toEqual({ op: "pointer-passthrough", on: true });
    expect(yield* app.next).toEqual({ op: "pointer-passthrough", on: false });
    yield* Fiber.join(acting);
    expect(helperCalls).toEqual(["act"]);

    // So do its keys, when the user is typing to Tandem.
    const typing = yield* Effect.forkChild(
      tandem.act([{ kind: "type", text: "yes" }, ...pointer] as never, 1),
    );
    expect(yield* app.next).toEqual({ op: "pointer-passthrough", on: true });
    expect(yield* app.next).toEqual({ op: "keyboard-passthrough", on: true });
    // The keyboard first: a click has already moved it.
    expect(yield* app.next).toEqual({ op: "keyboard-passthrough", on: false });
    expect(yield* app.next).toEqual({ op: "pointer-passthrough", on: false });
    yield* Fiber.join(typing);

    yield* Queue.offer(exits, undefined);
    expect(yield* app.next).toEqual({ op: "voice", session: false });
  }).pipe(Effect.scoped),
);

it.effect("each reply goes to the request it answers, around what the user does", () =>
  Effect.gen(function* () {
    const { app, toApp, tandem } = yield* setup;
    const prompt = yield* tandem.prompts.pipe(Stream.runHead, Effect.forkChild);
    const first = yield* Effect.forkChild(Effect.flip(tandem.cards.clear("a")));
    const second = yield* Effect.forkChild(tandem.cards.clear("b"));
    const [a, b] = [yield* Queue.take(toApp), yield* Queue.take(toApp)];
    yield* app.say({ id: b.id, ok: true });
    yield* app.say({ event: "prompt", text: "Open my calendar", generation: 1 });
    yield* app.say({ id: a.id, ok: false, error: "Tandem's live session is off." });
    yield* Fiber.join(second);
    expect((yield* Fiber.join(first)).message).toContain("live session is off");
    expect(yield* Fiber.join(prompt)).toMatchObject({
      value: { kind: "prompt", text: "Open my calendar", generation: 1 },
    });
  }).pipe(Effect.scoped),
);
