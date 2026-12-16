import {
  DesktopCommandError,
  type DesktopActLineResult,
  type DesktopActResult,
  type DesktopControlError,
  DesktopControlUnavailableError,
  type DesktopObserveResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { type DesktopCommand, parseCommands, type Point } from "./Commands.ts";
import { MAC_HELPER_SCRIPT } from "./macHelperScript.ts";

/** Claude downscales images past this long edge, so larger frames only cost bytes. */
const MAX_IMAGE_EDGE = 1568;

const Rect = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
const HelperInfo = Schema.Struct({
  displays: Schema.Array(Schema.Struct({ ...Rect.fields, main: Schema.Boolean })),
  front: Schema.NullOr(Schema.Struct({ pid: Schema.Number, name: Schema.String })),
  pointer: Schema.Struct({ x: Schema.Number, y: Schema.Number }),
  accessibility: Schema.Boolean,
});
export type HelperInfo = typeof HelperInfo.Type;

const HelperActOutput = Schema.Struct({
  accessibility: Schema.Boolean,
  results: Schema.Array(
    Schema.Struct({
      status: Schema.Literals(["done", "refused", "failed"]),
      detail: Schema.optional(Schema.String),
    }),
  ),
  stopped: Schema.optional(Schema.Literal("escape")),
});
export type HelperActOutput = typeof HelperActOutput.Type;

export interface Protection {
  readonly protectPids: ReadonlyArray<number>;
  readonly protectNames: ReadonlyArray<string>;
}

/** The macOS boundary: everything that touches the real screen, pointer or keyboard. */
export class MacHelper extends Context.Service<
  MacHelper,
  {
    readonly info: Effect.Effect<HelperInfo, DesktopControlUnavailableError>;
    /** A PNG of `rect` (global points) at `size` pixels, base64. */
    readonly capture: (
      rect: typeof Rect.Type,
      size: { readonly width: number; readonly height: number },
    ) => Effect.Effect<string, DesktopControlUnavailableError>;
    readonly act: (
      steps: ReadonlyArray<DesktopCommand>,
      protection: Protection,
    ) => Effect.Effect<HelperActOutput, DesktopControlUnavailableError>;
  }
>()("t3/desktopControl/DesktopControl/MacHelper") {}

export class DesktopControl extends Context.Service<
  DesktopControl,
  {
    readonly observe: (input: {
      readonly display?: number | undefined;
    }) => Effect.Effect<DesktopObserveResult, DesktopControlError>;
    readonly act: (input: {
      readonly display?: number | undefined;
      readonly commands: string;
    }) => Effect.Effect<DesktopActResult, DesktopControlError>;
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

const REFUSALS: Readonly<Record<string, string>> = {
  "on-truhub-window":
    "Refused: that point is on a TruHub window. Agents never click or drag in TruHub itself, where they could answer their own approvals.",
  "truhub-in-front":
    "Refused: TruHub is the front app, so keys would go to it. Bring the target app forward first (open it, or click its window).",
  "no-such-app": "No app by that name. Use the name shown in the Dock or the Applications folder.",
};

export const make = Effect.fn("DesktopControl.make")(function* () {
  const helper = yield* MacHelper;
  const settings = yield* ServerSettingsService;
  const platform = yield* HostProcess.Platform;
  const config = yield* ServerConfig.ServerConfig;
  const permissionHolder =
    config.mode === "desktop"
      ? INSTALL_IDENTITY.productName
      : "the app that started the TruHub server (for example your terminal)";
  const protection: Protection = {
    // In the desktop app the server's parent is the app whose windows hold the approvals.
    protectPids: config.mode === "desktop" ? [process.pid, process.ppid] : [process.pid],
    protectNames: [INSTALL_IDENTITY.productName, "TruHub", "T3 Code"],
  };

  const ready = Effect.gen(function* () {
    if (platform !== "darwin") {
      return yield* unavailable("Desktop control works only when the TruHub server runs on macOS.");
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => unavailable("Could not read TruHub's settings.")),
    );
    if (!current.enableDesktopControl) {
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

  const observe = Effect.fn("DesktopControl.observe")(function* (input: {
    readonly display?: number | undefined;
  }) {
    const info = yield* ready;
    const display = yield* pickDisplay(info, input.display);
    const size = imageSize(display);
    const data = yield* helper.capture(display, size);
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
      screenshot: { mimeType: "image/png" as const, data, width: size.width, height: size.height },
    };
  });

  const act = Effect.fn("DesktopControl.act")(function* (input: {
    readonly display?: number | undefined;
    readonly commands: string;
  }) {
    const info = yield* ready;
    if (!info.accessibility) {
      return yield* unavailable(
        `macOS has not given ${permissionHolder} Accessibility access, so it cannot click or type. Ask the user to allow it in System Settings > Privacy & Security > Accessibility, then restart it.`,
      );
    }
    const display = yield* pickDisplay(info, input.display);
    const size = imageSize(display);
    const parsed = parseCommands(input.commands, size);
    if (!parsed.ok) {
      return yield* new DesktopCommandError({ line: parsed.line, reason: parsed.reason });
    }
    const toGlobal = (p: Point): Point => ({
      x: display.x + (p.x + 0.5) / size.scale,
      y: display.y + (p.y + 0.5) / size.scale,
    });
    const steps = parsed.lines.map(({ command }): DesktopCommand => {
      switch (command.kind) {
        case "click":
        case "move":
          return { ...command, at: toGlobal(command.at) };
        case "drag":
          return { ...command, from: toGlobal(command.from), to: toGlobal(command.to) };
        case "scroll":
          return { ...command, at: command.at && toGlobal(command.at) };
        default:
          return command;
      }
    });
    const output = yield* helper.act(steps, protection);
    if (!output.accessibility) {
      return yield* unavailable(
        `macOS has not given ${permissionHolder} Accessibility access. Ask the user to allow it in System Settings > Privacy & Security > Accessibility.`,
      );
    }
    const results = parsed.lines.map(({ line }, index): DesktopActLineResult => {
      const result = output.results[index];
      if (result === undefined) return { line, status: "skipped" };
      const detail =
        result.detail === undefined ? undefined : (REFUSALS[result.detail] ?? result.detail);
      return detail === undefined
        ? { line, status: result.status }
        : { line, status: result.status, detail };
    });
    return output.stopped === "escape"
      ? {
          results,
          stopped: "The user pressed Escape, which stops desktop control. Ask before going on.",
        }
      : { results };
  });

  return DesktopControl.of({ observe, act });
});

const decodeInfo = Schema.decodeUnknownEffect(Schema.fromJsonString(HelperInfo));
const decodeAct = Schema.decodeUnknownEffect(Schema.fromJsonString(HelperActOutput));

export const makeMacHelper = Effect.fn("MacHelper.make")(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const osascript = (args: ReadonlyArray<string>, timeoutSeconds: number) =>
    runner
      .run({
        command: "/usr/bin/osascript",
        args: ["-l", "JavaScript", "-e", MAC_HELPER_SCRIPT, ...args],
        timeout: `${timeoutSeconds} seconds`,
        maxOutputBytes: 1024 * 1024,
      })
      .pipe(
        Effect.mapError(() => unavailable("The macOS desktop helper could not run.")),
        Effect.flatMap((output) =>
          output.code === 0
            ? Effect.succeed(output.stdout)
            : Effect.fail(unavailable(`The macOS desktop helper failed: ${output.stderr.trim()}`)),
        ),
      );

  const info = osascript(["info"], 10).pipe(
    Effect.flatMap(decodeInfo),
    Effect.mapError((error) =>
      error._tag === "DesktopControlUnavailableError"
        ? error
        : unavailable("The macOS desktop helper answered in a form TruHub does not read."),
    ),
  );

  const run = (command: string, args: ReadonlyArray<string>) =>
    runner
      .run({ command, args, timeout: "20 seconds" })
      .pipe(Effect.mapError(() => unavailable(`${command} could not run.`)));

  const capture = (
    rect: typeof Rect.Type,
    size: { readonly width: number; readonly height: number },
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* fs
          .makeTempDirectoryScoped({ prefix: "truhub-desktop-" })
          .pipe(Effect.mapError(() => unavailable("Could not make a temporary folder.")));
        const file = path.join(directory, "screen.png");
        const shot = yield* run("/usr/sbin/screencapture", [
          "-x",
          "-t",
          "png",
          `-R${rect.x},${rect.y},${rect.width},${rect.height}`,
          file,
        ]);
        if (shot.code !== 0 || /could not create image/i.test(shot.stderr)) {
          return yield* unavailable(
            "macOS did not allow a screenshot. Ask the user to allow Screen Recording for TruHub (or the terminal that started its server) in System Settings > Privacy & Security > Screen & System Audio Recording, then restart it.",
          );
        }
        const resized = yield* run("/usr/bin/sips", [
          "-z",
          String(size.height),
          String(size.width),
          file,
        ]);
        if (resized.code !== 0) return yield* unavailable("Could not resize the screenshot.");
        const bytes = yield* fs
          .readFile(file)
          .pipe(Effect.mapError(() => unavailable("Could not read the screenshot.")));
        return Base64.encode(bytes);
      }),
    );

  const act = (steps: ReadonlyArray<DesktopCommand>, protection: Protection) =>
    osascript(["act", JSON.stringify({ ...protection, steps })], 120).pipe(
      Effect.flatMap(decodeAct),
      Effect.mapError((error) =>
        error._tag === "DesktopControlUnavailableError"
          ? error
          : unavailable("The macOS desktop helper answered in a form TruHub does not read."),
      ),
    );

  return MacHelper.of({ info, capture, act });
});

export const layer = Layer.effect(DesktopControl, make()).pipe(
  Layer.provide(Layer.effect(MacHelper, makeMacHelper()).pipe(Layer.provide(ProcessRunner.layer))),
);
