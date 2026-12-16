import {
  CommandId,
  DesktopCommandError,
  type DesktopActLineResult,
  type DesktopActResult,
  type DesktopControlError,
  DesktopControlUnavailableError,
  type DesktopInk,
  type DesktopObserveResult,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { type DesktopCommand, type Ink, parseCommands, type Point } from "./Commands.ts";

/** Claude downscales images past this long edge, so larger frames only cost bytes. */
const MAX_IMAGE_EDGE = 1568;

const GlobalPoint = Schema.Struct({ x: Schema.Number, y: Schema.Number });
const HelperMark = Schema.Struct({
  id: Schema.Int,
  shape: Schema.String,
  points: Schema.Array(GlobalPoint),
  radius: Schema.optional(Schema.Number),
  width: Schema.optional(Schema.Number),
  height: Schema.optional(Schema.Number),
  text: Schema.optional(Schema.String),
  color: Schema.optional(Schema.String),
  background: Schema.optional(Schema.String),
});
const StopReason = Schema.Literals(["escape", "button", "shortcut"]);
export type StopReason = typeof StopReason.Type;
const HelperEvent = Schema.Struct({ event: Schema.Literal("stop"), reason: StopReason });

const HelperInfo = Schema.Struct({
  displays: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      x: Schema.Number,
      y: Schema.Number,
      width: Schema.Number,
      height: Schema.Number,
      main: Schema.Boolean,
    }),
  ),
  front: Schema.NullOr(Schema.Struct({ pid: Schema.Number, name: Schema.String })),
  pointer: GlobalPoint,
  accessibility: Schema.Boolean,
  screenRecording: Schema.Boolean,
  ink: Schema.Array(HelperMark),
});
export type HelperInfo = typeof HelperInfo.Type;
type HelperDisplay = HelperInfo["displays"][number];

const HelperActOutput = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      status: Schema.Literals(["done", "failed"]),
      detail: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    }),
  ),
  stopped: Schema.optional(StopReason),
});
export type HelperActOutput = typeof HelperActOutput.Type;

/** One step as the helper runs it: everything in global display points. */
export type HelperStep =
  | Exclude<DesktopCommand, { readonly kind: "ink" | "scroll" }>
  | {
      readonly kind: "scroll";
      readonly at: Point | undefined;
      readonly dx: number;
      readonly dy: number;
    }
  | {
      readonly kind: "ink";
      readonly shape: Ink["shape"];
      readonly points: ReadonlyArray<Point>;
      readonly radius?: number;
      readonly width?: number;
      readonly height?: number;
      readonly text?: string;
      readonly color?: string;
      readonly background?: string;
    };

/** The macOS boundary: everything that touches the real screen, pointer or keyboard. */
export class MacHelper extends Context.Service<
  MacHelper,
  {
    readonly info: Effect.Effect<HelperInfo, DesktopControlUnavailableError>;
    /** A PNG of the display at `size` pixels, base64. */
    readonly capture: (
      displayId: number,
      size: { readonly width: number; readonly height: number },
    ) => Effect.Effect<string, DesktopControlUnavailableError>;
    readonly act: (
      steps: ReadonlyArray<HelperStep>,
    ) => Effect.Effect<HelperActOutput, DesktopControlUnavailableError>;
    /** Ends the helper, which takes its cursor and ink off the screen. */
    readonly stop: Effect.Effect<void>;
    /** The user stopping the agent from the Mac: Escape twice, the pill's Stop, or the shortcut. */
    readonly stops: Stream.Stream<StopReason>;
  }
>()("t3/desktopControl/DesktopControl/MacHelper") {}

/** A thread's turns, as desktop control needs them: which run is current, and ending it. */
export class Turns extends Context.Service<
  Turns,
  {
    /** The thread's active run, else its latest; null when the thread is gone or unreadable. */
    readonly current: (threadId: ThreadId) => Effect.Effect<{ readonly run: RunId | null } | null>;
    readonly interrupt: (threadId: ThreadId, reason: string) => Effect.Effect<void>;
  }
>()("t3/desktopControl/DesktopControl/Turns") {}

const makeTurns = Effect.fn("Turns.make")(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shellOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  return Turns.of({
    current: Effect.fn("Turns.current")(function* (threadId) {
      const shell = yield* shellOf(threadId);
      return shell === null ? null : { run: shell.activeRunId ?? shell.latestRunId };
    }),
    interrupt: Effect.fn("Turns.interrupt")(function* (threadId, reason) {
      const shell = yield* shellOf(threadId);
      if (shell === null) return;
      yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId,
          commandId: CommandId.make(
            `desktop-control:stop:${threadId}:${yield* Clock.currentTimeMillis}`,
          ),
          reason,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Desktop control could not stop the thread", { threadId, cause }),
          ),
        );
    }),
  });
});

/** The thread whose agent is calling, which a stop interrupts. */
export interface Caller {
  readonly threadId?: ThreadId | undefined;
}

export class DesktopControl extends Context.Service<
  DesktopControl,
  {
    readonly observe: (
      input: { readonly display?: number | undefined },
      caller: Caller,
    ) => Effect.Effect<DesktopObserveResult, DesktopControlError>;
    readonly act: (
      input: { readonly display?: number | undefined; readonly commands: string },
      caller: Caller,
    ) => Effect.Effect<DesktopActResult, DesktopControlError>;
  }
>()("t3/desktopControl/DesktopControl") {}

const unavailable = (reason: string) => new DesktopControlUnavailableError({ reason });

const imageSize = (display: { readonly width: number; readonly height: number }) => {
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(display.width, display.height));
  return {
    scale,
    width: Math.round(display.width * scale),
    height: Math.round(display.height * scale),
  };
};

const DETAILS: Readonly<Record<string, string>> = {
  "no-such-app": "No app by that name. Use the name shown in the Dock or the Applications folder.",
  "no-such-mark": "No mark with that id is on screen.",
};

const usesInput = (command: DesktopCommand) => command.kind !== "ink" && command.kind !== "clear";

const STOPPED: Readonly<Record<StopReason, string>> = {
  escape: "The user pressed Escape twice",
  button: "The user pressed Stop",
  shortcut: "The user pressed Control-Option-Space",
};

export const make = Effect.fn("DesktopControl.make")(function* () {
  const helper = yield* MacHelper;
  const turns = yield* Turns;
  const settings = yield* ServerSettingsService;
  const platform = yield* HostProcess.Platform;
  const config = yield* ServerConfig.ServerConfig;
  const permissionHolder =
    config.mode === "desktop"
      ? INSTALL_IDENTITY.productName
      : "the app that started the TruHub server (for example your terminal)";

  // The thread that last used the desktop, and per stopped thread the run the user stopped.
  const owner = yield* Ref.make<ThreadId | undefined>(undefined);
  const stopped = yield* Ref.make(new Map<ThreadId, RunId | null>());

  // A stop ends the agent's turn. Its later calls in that turn are refused, so a model that keeps
  // going anyway cannot touch the desktop again until the user sends a new message.
  const onStop = Effect.fn("DesktopControl.onStop")(function* (reason: StopReason) {
    const threadId = yield* Ref.get(owner);
    if (threadId === undefined) return;
    const current = yield* turns.current(threadId);
    if (current === null) return;
    yield* Ref.update(stopped, (map) => new Map(map).set(threadId, current.run));
    yield* turns.interrupt(threadId, `${STOPPED[reason]}, which stops desktop control`);
  });
  yield* helper.stops.pipe(Stream.runForEach(onStop), Effect.forkScoped);

  const admit = Effect.fn("DesktopControl.admit")(function* (caller: Caller) {
    const threadId = caller.threadId;
    if (threadId === undefined) return;
    const map = yield* Ref.get(stopped);
    if (map.has(threadId)) {
      const current = yield* turns.current(threadId);
      if (current !== null && current.run === map.get(threadId)) {
        return yield* unavailable(
          "The user stopped desktop control for this turn. Don't use it again until they send a new message.",
        );
      }
      yield* Ref.update(stopped, (all) => {
        const next = new Map(all);
        next.delete(threadId);
        return next;
      });
    }
    yield* Ref.set(owner, threadId);
  });

  const ready = Effect.gen(function* () {
    if (platform !== "darwin") {
      return yield* unavailable("Desktop control works only when the TruHub server runs on macOS.");
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => unavailable("Could not read TruHub's settings.")),
    );
    if (!current.enableDesktopControl) {
      yield* helper.stop;
      return yield* unavailable(
        "Desktop control is turned off in TruHub Settings > Labs. Ask the user to turn it on.",
      );
    }
    return yield* helper.info;
  });

  const pickDisplay = (info: HelperInfo, index: number | undefined) => {
    const chosen = info.displays[index ?? 0];
    return chosen === undefined
      ? Effect.fail(
          unavailable(`No display ${index}. There are ${info.displays.length}, from 0 (main).`),
        )
      : Effect.succeed(chosen);
  };

  const displayOf = (displays: ReadonlyArray<HelperDisplay>, p: Point) =>
    displays.findIndex(
      (d) => p.x >= d.x && p.y >= d.y && p.x < d.x + d.width && p.y < d.y + d.height,
    );

  // Marks are stored in global points; the agent reads them in the pixels of the display they're on.
  const inkInPixels = (info: HelperInfo): ReadonlyArray<DesktopInk> =>
    info.ink.flatMap((mark) => {
      const index = displayOf(info.displays, mark.points[0] ?? { x: -1e9, y: -1e9 });
      const display = info.displays[index];
      if (display === undefined) return [];
      const { scale } = imageSize(display);
      const px = (p: Point) => ({
        x: Math.floor((p.x - display.x) * scale),
        y: Math.floor((p.y - display.y) * scale),
      });
      return [
        {
          id: `#${mark.id}`,
          shape: mark.shape,
          display: index,
          points: mark.points.map(px),
          ...(mark.radius === undefined ? {} : { radius: Math.round(mark.radius * scale) }),
          ...(mark.width === undefined ? {} : { width: Math.round(mark.width * scale) }),
          ...(mark.height === undefined ? {} : { height: Math.round(mark.height * scale) }),
          ...(mark.text === undefined ? {} : { text: mark.text }),
          ...(mark.color === undefined ? {} : { color: mark.color }),
          ...(mark.background === undefined ? {} : { background: mark.background }),
        },
      ];
    });

  const observe = Effect.fn("DesktopControl.observe")(function* (
    input: { readonly display?: number | undefined },
    caller: Caller,
  ) {
    yield* admit(caller);
    const info = yield* ready;
    if (!info.screenRecording) {
      return yield* unavailable(
        `macOS has not given ${permissionHolder} Screen Recording access. Ask the user to allow it in System Settings > Privacy & Security > Screen & System Audio Recording, then restart it.`,
      );
    }
    const display = yield* pickDisplay(info, input.display);
    const size = imageSize(display);
    const data = yield* helper.capture(display.id, size);
    const px = (info.pointer.x - display.x) * size.scale;
    const py = (info.pointer.y - display.y) * size.scale;
    const onDisplay = px >= 0 && py >= 0 && px < size.width && py < size.height;
    return {
      display: input.display ?? 0,
      displays: info.displays.map((d, index) => ({
        index,
        width: imageSize(d).width,
        height: imageSize(d).height,
        main: d.main,
      })),
      frontApp: info.front?.name ?? null,
      pointer: onDisplay ? { x: Math.floor(px), y: Math.floor(py) } : null,
      ink: inkInPixels(info),
      screenshot: { mimeType: "image/png" as const, data, width: size.width, height: size.height },
    };
  });

  const act = Effect.fn("DesktopControl.act")(function* (
    input: { readonly display?: number | undefined; readonly commands: string },
    caller: Caller,
  ) {
    yield* admit(caller);
    const info = yield* ready;
    const display = yield* pickDisplay(info, input.display);
    const size = imageSize(display);
    const parsed = parseCommands(input.commands, size);
    if (!parsed.ok) {
      return yield* new DesktopCommandError({ line: parsed.line, reason: parsed.reason });
    }
    if (!info.accessibility && parsed.lines.some(({ command }) => usesInput(command))) {
      return yield* unavailable(
        `macOS has not given ${permissionHolder} Accessibility access, so it cannot click or type. Ask the user to allow it in System Settings > Privacy & Security > Accessibility, then restart it.`,
      );
    }
    const toGlobal = (p: Point): Point => ({
      x: display.x + (p.x + 0.5) / size.scale,
      y: display.y + (p.y + 0.5) / size.scale,
    });
    const toPoints = (pixels: number) => pixels / size.scale;
    const steps = parsed.lines.map(({ command }): HelperStep => {
      switch (command.kind) {
        case "click":
        case "move":
          return { ...command, at: toGlobal(command.at) };
        case "drag":
          return { ...command, from: toGlobal(command.from), to: toGlobal(command.to) };
        case "scroll": {
          const sign = command.direction === "up" || command.direction === "left" ? 1 : -1;
          const vertical = command.direction === "up" || command.direction === "down";
          return {
            kind: "scroll",
            at: command.at && toGlobal(command.at),
            dx: vertical ? 0 : sign * command.amount,
            dy: vertical ? sign * command.amount : 0,
          };
        }
        case "ink": {
          const ink = command.ink;
          const paint = {
            ...(ink.color === undefined ? {} : { color: ink.color }),
            ...(ink.background === undefined ? {} : { background: ink.background }),
          };
          switch (ink.shape) {
            case "point":
              return {
                kind: "ink",
                shape: "point",
                points: [toGlobal(ink.at)],
                ...(ink.text === undefined ? {} : { text: ink.text }),
                ...paint,
              };
            case "text":
              return {
                kind: "ink",
                shape: "text",
                points: [toGlobal(ink.at)],
                text: ink.text,
                ...paint,
              };
            case "circle":
              return {
                kind: "ink",
                shape: "circle",
                points: [toGlobal(ink.at)],
                radius: toPoints(ink.radius),
                ...paint,
              };
            case "arrow":
              return {
                kind: "ink",
                shape: "arrow",
                points: [toGlobal(ink.from), toGlobal(ink.to)],
                ...paint,
              };
            case "highlight":
              return {
                kind: "ink",
                shape: "highlight",
                points: [toGlobal(ink.at)],
                width: toPoints(ink.width),
                height: toPoints(ink.height),
                ...paint,
              };
          }
        }
        // falls through: every ink shape returns above
        default:
          return command;
      }
    });
    const output = yield* helper.act(steps);
    const results = parsed.lines.map(({ line }, index): DesktopActLineResult => {
      const result = output.results[index];
      if (result === undefined) return { line, status: "skipped" };
      if (result.detail === undefined) return { line, status: result.status };
      const detail =
        typeof result.detail === "number"
          ? `Drew mark #${result.detail}.`
          : (DETAILS[result.detail] ?? result.detail);
      return { line, status: result.status, detail };
    });
    return output.stopped === undefined
      ? { results }
      : {
          results,
          stopped: `${STOPPED[output.stopped]}, which stops desktop control and ends this turn.`,
        };
  });

  return DesktopControl.of({ observe, act });
});

const decodeInfo = Schema.decodeUnknownEffect(HelperInfo);
const decodeAct = Schema.decodeUnknownEffect(HelperActOutput);
const decodeCapture = Schema.decodeUnknownEffect(Schema.Struct({ png: Schema.String }));
const Reply = Schema.Struct({
  id: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
});
const decodeReply = Schema.decodeUnknownEffect(Reply);
const isHelperEvent = Schema.is(HelperEvent);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const HELPER_NAME = "t3-desktop-control";

interface Running {
  readonly scope: Scope.Closeable;
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
  readonly replies: Queue.Queue<Option.Option<unknown>>;
}

const makeMacHelper = Effect.fn("MacHelper.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const architecture = yield* HostProcess.Architecture;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const current = yield* Ref.make(Option.none<Running>());
  const stops = yield* PubSub.unbounded<StopReason>();
  let nextId = 1;

  // An override, the path the desktop app passes, then a build in this checkout (dev servers).
  const candidates = [
    environment.T3CODE_DESKTOP_CONTROL_HELPER,
    config.desktopControlHelperPath,
    path.resolve(
      import.meta.dirname,
      "../../../../native/desktop-control/build",
      architecture,
      HELPER_NAME,
    ),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const resolve = Effect.gen(function* () {
    for (const candidate of candidates) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate;
    }
    return yield* unavailable(
      `Desktop control needs ${INSTALL_IDENTITY.productName}'s desktop app on a Mac; its helper is missing from this install.`,
    );
  });

  const end = (running: Running) =>
    Ref.set(current, Option.none()).pipe(Effect.andThen(Scope.close(running.scope, Exit.void)));

  const start = Effect.gen(function* () {
    const executable = yield* resolve;
    const scope = yield* Scope.fork(layerScope);
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(executable, [], {
          stdin: { stream: "pipe", endOnDone: false },
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: Duration.seconds(2),
        }),
      )
      .pipe(
        Scope.provide(scope),
        Effect.mapError(() => unavailable("The macOS desktop helper could not start.")),
      );
    const replies = yield* Queue.unbounded<Option.Option<unknown>>();
    yield* handle.stdout.pipe(
      Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
      // Lines with no id are the helper's own events; the rest answer requests in order.
      Stream.runForEach((value) =>
        isHelperEvent(value)
          ? PubSub.publish(stops, value.reason)
          : Queue.offer(replies, Option.some(value)),
      ),
      Effect.ignore,
      Effect.ensuring(Queue.offer(replies, Option.none())),
      Effect.forkIn(scope),
    );
    yield* handle.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));
    const running: Running = { scope, handle, replies };
    yield* Ref.set(current, Option.some(running));
    return running;
  });

  // The helper answers one request at a time, in order, so a request is one line out and the next
  // line back.
  const request = (body: Record<string, unknown>, timeout: Duration.Input | undefined) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const running = Option.getOrUndefined(yield* Ref.get(current)) ?? (yield* start);
        const id = nextId++;
        const lost = (reason: string) =>
          end(running).pipe(Effect.andThen(Effect.fail(unavailable(reason))));
        const line = yield* encodeRequest({ ...body, id }).pipe(
          Effect.catch(() => lost("TruHub could not encode a desktop helper request.")),
        );
        yield* Stream.run(Stream.encodeText(Stream.make(`${line}\n`)), running.handle.stdin).pipe(
          Effect.catch(() => lost("The macOS desktop helper stopped.")),
        );
        const take = Queue.take(running.replies);
        const next =
          timeout === undefined
            ? take.pipe(Effect.asSome)
            : take.pipe(Effect.timeoutOption(timeout));
        const reply = yield* next;
        if (Option.isNone(reply)) return yield* lost("The macOS desktop helper did not answer.");
        if (Option.isNone(reply.value)) return yield* lost("The macOS desktop helper stopped.");
        const value = reply.value.value;
        const header = yield* decodeReply(value).pipe(
          Effect.catch(() =>
            lost("The macOS desktop helper answered in a form TruHub does not read."),
          ),
        );
        if (header.id !== id) {
          return yield* lost("The macOS desktop helper answered out of order.");
        }
        if (!header.ok) {
          return yield* unavailable(
            `The macOS desktop helper failed: ${header.error ?? "unknown"}.`,
          );
        }
        return value;
      }),
    );

  const unreadable = () =>
    unavailable("The macOS desktop helper answered in a form TruHub does not read.");

  const info = request({ op: "info" }, Duration.seconds(10)).pipe(
    Effect.flatMap((value) => decodeInfo(value).pipe(Effect.mapError(unreadable))),
  );

  const capture = (displayId: number, size: { readonly width: number; readonly height: number }) =>
    request({ op: "capture", display: displayId, ...size }, Duration.seconds(20)).pipe(
      Effect.flatMap((value) => decodeCapture(value).pipe(Effect.mapError(unreadable))),
      Effect.map(({ png }) => png),
    );

  // A batch can wait as long as its lines say, so it has no timeout; the user's stop ends it.
  const act = (steps: ReadonlyArray<HelperStep>) =>
    request({ op: "act", steps }, undefined).pipe(
      Effect.flatMap((value) => decodeAct(value).pipe(Effect.mapError(unreadable))),
    );

  const stop = lock.withPermits(1)(
    Ref.get(current).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: end }))),
  );

  return MacHelper.of({ info, capture, act, stop, stops: Stream.fromPubSub(stops) });
});

export const layer = Layer.effect(DesktopControl, make()).pipe(
  Layer.provide(Layer.effect(MacHelper, makeMacHelper())),
  Layer.provide(Layer.effect(Turns, makeTurns())),
);
