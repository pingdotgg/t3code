// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import {
  type DesktopNotchIslandChatCommand,
  type DesktopNotchIslandChat,
  type DesktopNotchIslandSnapshot,
  type DesktopNotchIslandState,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";
import { DesktopEnvironment } from "../app/DesktopEnvironment.ts";
import { ElectronWindow } from "../electron/ElectronWindow.ts";
import {
  DesktopAppSettings,
  type DesktopSettingsWriteError,
} from "../settings/DesktopAppSettings.ts";
import { DesktopWindow } from "../window/DesktopWindow.ts";
import { NOTCH_COMMAND } from "../ipc/channels.ts";

import { parseIslandCommand } from "./protocol.ts";

const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
function labels() {
  return {
    type: "labels",
    empty: m(msg("No active chats")),
    openApp: m(msg("Open AK Code")),
    needYou: m(msg("need you")),
    working: m(msg("working")),
    approval: m(msg("Pending approval")),
    input: m(msg("Awaiting input")),
    plan: m(msg("Plan ready")),
    stateWorking: m(msg("Working")),
    completed: m(msg("Completed")),
    stateFailed: m(msg("Failed")),
    review: m(msg("Review")),
    needsYouTitle: m(msg("Needs you")),
    readyForReview: m(msg("Ready for review")),
    chats: m(msg("Chats")),
    reply: m(msg("Reply…")),
    subagents: m(msg("Subagents")),
    idle: m(msg("Idle")),
    queue: m(msg("Queue")),
    steer: m(msg("Steer")),
    sendFailed: m(msg("Failed to send message.")),
    mediaIdle: m(msg("Now Playing")),
    mediaPermission: m(msg("Allow media keys in Privacy & Security → Accessibility")),
    mediaPrevious: m(msg("Previous track")),
    mediaNext: m(msg("Next track")),
    mediaPlay: m(msg("Play")),
    mediaPause: m(msg("Pause")),
    mediaToggle: m(msg("Play or pause")),
    mediaMute: m(msg("Mute")),
    mediaUnmute: m(msg("Unmute")),
    mediaVolume: m(msg("System volume")),
    mediaFixedVolume: m(msg("Adjust volume on the output device")),
    allow: m(msg("Allow")),
    deny: m(msg("Deny")),
    popOut: m(msg("Pop out")),
    loadingChat: m(msg("Loading chat")),
    send: m(msg("Send")),
    stop: m(msg("Stop")),
  };
}

export class DesktopNotchIsland extends Context.Service<
  DesktopNotchIsland,
  {
    readonly getState: Effect.Effect<typeof DesktopNotchIslandState.Type>;
    readonly setEnabled: (
      enabled: boolean,
    ) => Effect.Effect<typeof DesktopNotchIslandState.Type, DesktopSettingsWriteError>;
    readonly start: Effect.Effect<void>;
    readonly publishSnapshot: (snapshot: DesktopNotchIslandSnapshot | null) => Effect.Effect<void>;
    readonly publishChat: (chat: DesktopNotchIslandChat | null) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/notchIsland/DesktopNotchIsland") {}

export const layer = Layer.effect(
  DesktopNotchIsland,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment;
    const settings = yield* DesktopAppSettings;
    const windows = yield* DesktopWindow;
    const electron = yield* ElectronWindow;
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const scope = yield* Effect.scope;
    const release = yield* HostProcess.KernelRelease;
    const path = environment.isPackaged
      ? environment.path.join(environment.resourcesPath, "notch-island", "ak-notch-island")
      : environment.path.join(
          environment.rootDir,
          "native",
          "notch-island",
          "build",
          environment.processArch,
          "ak-notch-island",
        );
    const supported =
      environment.platform === "darwin" &&
      Number.parseInt(release, 10) >= 22 &&
      (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)));
    const getState = Effect.map(settings.get, (s) => ({
      supported,
      enabled: supported && s.notchIslandEnabled,
    }));
    let snapshot: DesktopNotchIslandSnapshot | null = null;
    let active: string | null = null;
    let output: Queue.Queue<string> | null = null;
    let fiber: Fiber.Fiber<void> | null = null;
    const notify = Effect.fn("desktop.notch.notify")(function* (
      command: DesktopNotchIslandChatCommand,
    ) {
      const main = yield* electron.main;
      if (Option.isSome(main) && !main.value.isDestroyed())
        main.value.webContents.send(NOTCH_COMMAND, command);
    });
    const write = (value: object) =>
      Effect.suspend(() => {
        if (!output) return Effect.void;
        const line = encodeLine(value) + "\n";
        return Buffer.byteLength(line) <= 262144
          ? Queue.offer(output, line).pipe(Effect.asVoid)
          : Effect.void;
      });
    const sendSnapshot = Effect.suspend(() =>
      snapshot ? write({ type: "snapshot", ...snapshot }) : write({ type: "clear" }),
    );
    let delay = 1000;
    const run = Effect.gen(function* () {
      const queue = yield* Queue.sliding<string>(8);
      output = queue;
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          output = null;
          if (active !== null) {
            active = null;
            yield* notify({ type: "close" });
          }
        }),
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(path, [], {
          stdin: Stream.fromQueue(queue).pipe(Stream.encodeText),
          stderr: "ignore",
          forceKillAfter: "2 seconds",
        }),
      );
      yield* write(labels());
      yield* sendSnapshot;
      yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) =>
          Effect.gen(function* () {
            const command = parseIslandCommand(line, active);
            if (!command) return;
            if (command.type === "ready") {
              delay = 1000;
              return;
            }
            if (command.type === "island-open-app") {
              yield* windows.activate;
              return;
            }
            if (command.type === "open") active = command.threadId;
            if (command.type === "close" || command.type === "popout") active = null;
            if (
              command.type === "sony" &&
              (snapshot?.sony?.environmentId !== command.environmentId ||
                snapshot.sony.expectedAddress !== command.expectedAddress ||
                snapshot.sony.busy)
            )
              return;
            if ("threadId" in command || command.type === "close" || command.type === "sony")
              yield* notify(command);
          }),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.catch((cause) => Effect.logWarning("Notch helper unavailable", cause)),
    );
    const restart = Effect.gen(function* () {
      yield* run;
      yield* Effect.sleep(delay);
      delay = Math.min(delay * 2, 30000);
    }).pipe(Effect.forever);
    const start = Effect.gen(function* () {
      if ((yield* getState).enabled) {
        if (!fiber) fiber = yield* Effect.forkIn(restart, scope);
      } else if (fiber) {
        yield* Fiber.interrupt(fiber);
        fiber = null;
        snapshot = null;
      }
    });
    return DesktopNotchIsland.of({
      getState,
      start,
      setEnabled: Effect.fn("desktop.notch.setEnabled")(function* (enabled) {
        if (supported) {
          yield* settings.setDesktopTools({ notchIslandEnabled: enabled });
          yield* start;
        }
        return yield* getState;
      }),
      publishSnapshot: Effect.fn("desktop.notch.publishSnapshot")(function* (next) {
        if (!fiber) return;
        snapshot = next;
        if (!next) active = null;
        yield* sendSnapshot;
      }),
      publishChat: Effect.fn("desktop.notch.publishChat")(function* (chat) {
        if (!chat) {
          active = null;
          return yield* write({ type: "chat-close" });
        }
        if (active === chat.threadId) yield* write({ type: "chat", ...chat });
      }),
    });
  }),
);
