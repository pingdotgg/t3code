/** Tandem's pill, cards and microphone for a server whose desktop helper has none (docs/internals/26_tandem-turns-redesign.md). */
import {
  type TandemSurfaceEvent,
  TandemSurfaceLine,
  TandemSurfaceRequest,
} from "@t3tools/contracts/tandemSurface";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as TandemScreenLock from "./TandemScreenLock.ts";
import { TandemWindows } from "./TandemWindows.ts";

const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(TandemSurfaceRequest));
const encodeLine = Schema.encodeSync(Schema.fromJsonString(TandemSurfaceLine));

export class DesktopTandem extends Context.Service<
  DesktopTandem,
  {
    /** Replies and what the user does, for the server that asks; its windows close when it stops. */
    readonly lines: Stream.Stream<Uint8Array>;
    readonly handleRequestLine: (line: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/tandem/DesktopTandem") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const path = yield* Path.Path;
  const context = yield* Effect.context<never>();
  const runSync = Effect.runSyncWith(context);
  const outbox = yield* PubSub.unbounded<TandemSurfaceLine>();
  const publish = (line: TandemSurfaceLine) => PubSub.publish(outbox, line);
  const own = new Set<Electron.BrowserWindow>();

  const windows = new TandemWindows(
    environment.platform,
    (options) => {
      const window = runSync(electronWindow.create(options, { auxiliary: true, seeThrough: true }));
      own.add(window);
      window.once("closed", () => own.delete(window));
      return window;
    },
    {
      view: path.join(environment.dirname, "tandem-preload.cjs"),
      voice: path.join(environment.dirname, "tandem-voice-preload.cjs"),
    },
    (event: TandemSurfaceEvent) => void runSync(publish(event)),
  );
  yield* Effect.forkScoped(TandemScreenLock.watch((isLocked) => windows.screen(isLocked)));
  // The app quits when its last window closes, and Tandem's are never the user's last.
  const leaveWithLast = (_event: Electron.Event, window: Electron.BrowserWindow) => {
    window.once("closed", () => {
      if (own.size === 0 || own.has(window)) return;
      if (Electron.BrowserWindow.getAllWindows().every((other) => own.has(other))) windows.reset();
    });
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => Electron.app.on("browser-window-created", leaveWithLast)),
    () =>
      Effect.sync(() => {
        Electron.app.removeListener("browser-window-created", leaveWithLast);
        windows.reset();
      }),
  );

  return DesktopTandem.of({
    lines: Stream.fromPubSub(outbox).pipe(
      Stream.map((line) => `${encodeLine(line)}\n`),
      Stream.encodeText,
      Stream.ensuring(Effect.sync(() => windows.reset())),
    ),
    handleRequestLine: Effect.fnUntraced(function* (line) {
      const read = Option.getOrUndefined(decodeRequest(line));
      if (read === undefined) return;
      const answer = yield* Effect.sync(() => windows.handle(read.request));
      yield* publish({ id: read.id, ...answer });
    }),
  });
});

export const layer = Layer.effect(DesktopTandem, make);
