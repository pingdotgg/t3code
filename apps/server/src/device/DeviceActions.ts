// serve-sim's preview socket accepts shell commands; use typed actions to avoid arbitrary host execution.
import {
  type DeviceActionInput,
  type DeviceActionType,
  type DeviceForegroundApp,
  type DeviceOrientation,
  type DevicePlatform,
  type DeviceSettings,
  type DeviceTextSize,
  DeviceOperationError,
  DeviceActionUnavailableError,
} from "@t3tools/contracts/device";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { DeviceHostReady } from "./DeviceHost.ts";
import { decodeIosKeyboardLayout } from "./iosKeyboardLayout.ts";

type Runner = DeviceHostReady["run"];

const decodeAxStatus = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const encodePushPayload = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const IOS_ACTIONS: ReadonlySet<DeviceActionType> = new Set([
  "setAppearance",
  "setTextSize",
  "setToggle",
  "setLiquidGlass",
  "setColorFilter",
  "setLocation",
  "clearLocation",
  "setPermission",
  "openUrl",
  "launchApp",
  "terminateApp",
  "sendPush",
]);

const ANDROID_ACTIONS: ReadonlySet<DeviceActionType> = new Set([
  "setAppearance",
  "setTextSize",
  "setToggle",
  "setOrientation",
  "setLocation",
  "clearLocation",
  "setPermission",
  "openUrl",
  "launchApp",
  "terminateApp",
]);

const IOS_TOGGLES = new Set([
  "reduceMotion",
  "increaseContrast",
  "reduceTransparency",
  "showBorders",
  "voiceOver",
]);
const ANDROID_TOGGLES = new Set(["reduceMotion", "networkEnabled"]);

const supportsAction = (platform: DevicePlatform, input: DeviceActionInput): boolean => {
  const actions = platform === "ios" ? IOS_ACTIONS : ANDROID_ACTIONS;
  if (!actions.has(input.type)) return false;
  if (input.type === "setToggle") {
    return (platform === "ios" ? IOS_TOGGLES : ANDROID_TOGGLES).has(input.setting);
  }
  return true;
};

const ok = (operation: string) => (result: { code: number; stderr: string; stdout: string }) =>
  result.code === 0
    ? Effect.succeed(result.stdout)
    : Effect.fail(
        new DeviceOperationError({
          operation,
          reason: "command_failed",
          exitCode: result.code,
          cause: result,
        }),
      );

const IOS_TEXT_SIZES: Record<DeviceTextSize, string> = {
  small: "small",
  default: "large",
  large: "extra-extra-large",
  "extra-large": "accessibility-large",
};
const ANDROID_TEXT_SIZES: Record<DeviceTextSize, string> = {
  small: "0.85",
  default: "1.0",
  large: "1.15",
  "extra-large": "1.3",
};

const textSizeFromIos = (category: string): DeviceTextSize | undefined => {
  const entry = (Object.entries(IOS_TEXT_SIZES) as Array<[DeviceTextSize, string]>).find(
    ([, value]) => value === category,
  );
  if (entry) return entry[0];
  if (category.startsWith("accessibility")) return "extra-large";
  if (category === "extra-small" || category === "small" || category === "medium") return "small";
  return category.includes("extra") ? "large" : "default";
};

const textSizeFromAndroid = (scale: number): DeviceTextSize => {
  if (scale <= 0.9) return "small";
  if (scale >= 1.25) return "extra-large";
  if (scale >= 1.1) return "large";
  return "default";
};

const IOS_TOGGLE_OPTIONS: Record<string, string> = {
  reduceMotion: "reduce-motion",
  increaseContrast: "increase-contrast",
  reduceTransparency: "reduce-transparency",
  showBorders: "show-borders",
  voiceOver: "voiceover",
};

const IOS_TCC_SERVICES: Record<string, string> = {
  camera: "camera",
  microphone: "microphone",
  photos: "photos",
  contacts: "contacts",
  calendar: "calendar",
  reminders: "reminders",
  motion: "motion",
  "media-library": "media-library",
  faceid: "faceid",
};

const ANDROID_PERMISSIONS: Record<string, ReadonlyArray<string>> = {
  camera: ["android.permission.CAMERA"],
  microphone: ["android.permission.RECORD_AUDIO"],
  photos: ["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_EXTERNAL_STORAGE"],
  contacts: ["android.permission.READ_CONTACTS", "android.permission.WRITE_CONTACTS"],
  calendar: ["android.permission.READ_CALENDAR", "android.permission.WRITE_CALENDAR"],
  location: [
    "android.permission.ACCESS_FINE_LOCATION",
    "android.permission.ACCESS_COARSE_LOCATION",
  ],
  notifications: ["android.permission.POST_NOTIFICATIONS"],
  motion: ["android.permission.ACTIVITY_RECOGNITION"],
};

// Android numbers rotations from the display's natural orientation and the emulator's accelerometer
// reports gravity in that same frame, so both tables are keyed by the orientation a portrait-native
// device shows at each rotation.
const ANDROID_GRAVITY: Record<DeviceOrientation, string> = {
  portrait: "0:9.81:0",
  landscape_left: "9.81:0:0",
  portrait_upside_down: "0:-9.81:0",
  landscape_right: "-9.81:0:0",
};
const ANDROID_ROTATION: Record<DeviceOrientation, string> = {
  portrait: "0",
  landscape_left: "1",
  portrait_upside_down: "2",
  landscape_right: "3",
};
// A landscape-native tablet sits a quarter turn further along that sequence: its portrait is
// rotation 3 and its landscape is rotation 0.
const ANDROID_LANDSCAPE_NATIVE_ROTATION: Record<DeviceOrientation, DeviceOrientation> = {
  portrait: "landscape_right",
  landscape_left: "portrait",
  portrait_upside_down: "landscape_left",
  landscape_right: "portrait_upside_down",
};

// `wm size` reports the natural-orientation size; an `Override size:` line is what the window
// manager uses and is printed after `Physical size:`.
const isLandscapeNative = (wmSize: string | undefined) => {
  const size = wmSize ? [...wmSize.matchAll(/size: (\d+)x(\d+)/g)].at(-1) : undefined;
  return size !== undefined && Number(size[1]) > Number(size[2]);
};

export const runDeviceAction = Effect.fn("DeviceActions.run")(function* (
  ready: DeviceHostReady,
  platform: DevicePlatform,
  input: DeviceActionInput,
) {
  if (!supportsAction(platform, input)) {
    return yield* new DeviceActionUnavailableError({
      operation: input.type,
      platform,
      reason: "unsupported",
    });
  }
  if (platform === "ios") return yield* runIos(ready, input);
  return yield* runAndroid(ready.run, input);
});

const simctl = (run: Runner, udid: string, args: ReadonlyArray<string>, operation: string) =>
  run("xcrun", ["simctl", ...args.slice(0, 1), udid, ...args.slice(1)]).pipe(
    Effect.flatMap(ok(operation)),
  );

const axSettings = Effect.fn("DeviceActions.axSettings")(function* (
  ready: DeviceHostReady,
  udid: string,
  args: ReadonlyArray<string>,
) {
  const helper = ready.helpers.serveSimAxSettings;
  if (!helper) {
    return yield* new DeviceActionUnavailableError({
      operation: "accessibility",
      platform: "ios",
      reason: "helper_missing",
    });
  }
  return yield* ready
    .run("xcrun", ["simctl", "spawn", udid, helper, ...args])
    .pipe(Effect.flatMap(ok("accessibility")));
});

const runIos = Effect.fn("DeviceActions.runIos")(function* (
  ready: DeviceHostReady,
  input: DeviceActionInput,
) {
  const udid = input.deviceId;
  const { run } = ready;
  switch (input.type) {
    case "setAppearance":
      yield* simctl(run, udid, ["ui", "appearance", input.value], "appearance");
      return;
    case "setTextSize":
      yield* simctl(run, udid, ["ui", "content_size", IOS_TEXT_SIZES[input.value]], "text size");
      return;
    case "setToggle":
      if (input.setting === "increaseContrast") {
        yield* simctl(
          run,
          udid,
          ["ui", "increase_contrast", input.value ? "enabled" : "disabled"],
          "increase contrast",
        );
        return;
      }
      yield* axSettings(ready, udid, [
        "set",
        IOS_TOGGLE_OPTIONS[input.setting]!,
        input.value ? "on" : "off",
      ]);
      return;
    case "setLiquidGlass":
      yield* axSettings(ready, udid, ["set", "liquid-glass", input.value]);
      return;
    case "setColorFilter":
      yield* axSettings(ready, udid, ["set", "color-filter", input.value]);
      return;
    case "setLocation":
      yield* simctl(
        run,
        udid,
        ["location", "set", `${input.latitude},${input.longitude}`],
        "location",
      );
      return;
    case "clearLocation":
      yield* simctl(run, udid, ["location", "clear"], "location");
      return;
    case "setPermission": {
      if (input.permission === "notifications") {
        // simctl lacks notification permissions; serve-sim edits the BulletinBoard plist.
        yield* serveSimPermissions(ready, udid, input);
        return;
      }
      const service =
        input.permission === "location" ? "location" : IOS_TCC_SERVICES[input.permission];
      if (!service)
        return yield* new DeviceActionUnavailableError({
          operation: "permission",
          platform: "ios",
          reason: "unsupported",
        });
      yield* simctl(run, udid, ["privacy", input.decision, service, input.appId], "permission");
      return;
    }
    case "openUrl":
      yield* simctl(run, udid, ["openurl", input.url], "open url");
      return;
    case "launchApp":
      yield* simctl(run, udid, ["launch", input.appId], "launch");
      return;
    case "terminateApp":
      yield* simctl(run, udid, ["terminate", input.appId], "terminate");
      return;
    case "sendPush": {
      const payload =
        typeof input.payload === "string" ? { aps: { alert: input.payload } } : input.payload;
      const encoded = yield* encodePushPayload(payload).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({ operation: "push", reason: "invalid_payload", cause }),
        ),
      );
      yield* run("xcrun", ["simctl", "push", udid, input.appId, "-"], { stdin: encoded }).pipe(
        Effect.flatMap(ok("push")),
      );
      return;
    }
    case "shake":
    case "setOrientation":
      return yield* new DeviceActionUnavailableError({
        operation: input.type,
        platform: "ios",
        reason: "unsupported",
      });
  }
});

const serveSimPermissions = Effect.fn("DeviceActions.serveSimPermissions")(function* (
  ready: DeviceHostReady,
  udid: string,
  input: Extract<DeviceActionInput, { type: "setPermission" }>,
) {
  const cli = ready.helpers.serveSimCli;
  if (!cli)
    return yield* new DeviceActionUnavailableError({
      operation: "permission",
      platform: "ios",
      reason: "helper_missing",
    });
  yield* ready
    .run(ready.nodePath, [
      cli,
      "permissions",
      input.decision,
      input.permission,
      input.appId,
      "-d",
      udid,
    ])
    .pipe(Effect.flatMap(ok("permission")));
});

const adb = (run: Runner, serial: string, args: ReadonlyArray<string>, operation: string) =>
  run("adb", ["-s", serial, ...args]).pipe(Effect.flatMap(ok(operation)));

// adb shell joins arguments without escaping before the device's shell parses them.
const androidShellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

const runAndroid = Effect.fn("DeviceActions.runAndroid")(function* (
  run: Runner,
  input: DeviceActionInput,
) {
  const serial = input.deviceId;
  const shell = (args: ReadonlyArray<string>, operation: string) =>
    adb(run, serial, ["shell", ...args.map(androidShellWord)], operation);
  switch (input.type) {
    case "setAppearance":
      yield* shell(["cmd", "uimode", "night", input.value === "dark" ? "yes" : "no"], "appearance");
      return;
    case "setTextSize":
      yield* shell(
        ["settings", "put", "system", "font_scale", ANDROID_TEXT_SIZES[input.value]],
        "text size",
      );
      return;
    case "setToggle":
      if (input.setting === "networkEnabled") {
        const state = input.value ? "enable" : "disable";
        yield* shell(["svc", "wifi", state], "network");
        yield* shell(["svc", "data", state], "network");
        return;
      }
      if (input.setting === "reduceMotion") {
        const scale = input.value ? "0" : "1";
        for (const key of [
          "animator_duration_scale",
          "transition_animation_scale",
          "window_animation_scale",
        ]) {
          yield* shell(["settings", "put", "global", key, scale], "reduce motion");
        }
        return;
      }
      return yield* new DeviceActionUnavailableError({
        operation: input.type,
        platform: "android",
        reason: "unsupported",
      });
    case "setOrientation": {
      const wmSize = yield* quiet(shell(["wm", "size"], "orientation"));
      const rotation = isLandscapeNative(wmSize)
        ? ANDROID_LANDSCAPE_NATIVE_ROTATION[input.value]
        : input.value;
      // `user-rotation lock` only rotates window content on recent images; the display the
      // encoder captures stays put. Tilting the emulator's accelerometer rotates it for real, so
      // that is used whenever the target is an emulator.
      if (serial.startsWith("emulator-")) {
        yield* shell(["settings", "put", "system", "accelerometer_rotation", "1"], "orientation");
        yield* shell(["cmd", "window", "user-rotation", "free"], "orientation");
        yield* adb(
          run,
          serial,
          ["emu", "sensor", "set", "acceleration", ANDROID_GRAVITY[rotation]],
          "orientation",
        );
        return;
      }
      yield* shell(
        ["cmd", "window", "user-rotation", "lock", ANDROID_ROTATION[rotation]],
        "orientation",
      );
      return;
    }
    case "setLocation":
      yield* adb(
        run,
        serial,
        ["emu", "geo", "fix", String(input.longitude), String(input.latitude)],
        "location",
      );
      return;
    case "clearLocation":
      // The emulator cannot clear location; keep the fix and refresh the reading.
      return;
    case "setPermission": {
      const permissions = ANDROID_PERMISSIONS[input.permission];
      if (!permissions) {
        return yield* new DeviceActionUnavailableError({
          operation: "permission",
          platform: "android",
          reason: "unsupported",
        });
      }
      const verb = input.decision === "grant" ? "grant" : "revoke";
      // `pm` rejects a permission the app or system image does not declare, and Photos lists both
      // the Android 13 and the older storage permission, so fail only when none of them applied.
      const results = yield* Effect.forEach(permissions, (permission) =>
        shell(["pm", verb, input.appId, permission], "permission").pipe(Effect.result),
      );
      const failure = results.find(Result.isFailure);
      if (failure && !results.some(Result.isSuccess)) return yield* failure.failure;
      return;
    }
    case "openUrl":
      yield* shell(
        ["am", "start", "-a", "android.intent.action.VIEW", "-d", input.url],
        "open url",
      );
      return;
    case "launchApp":
      yield* shell(
        ["monkey", "-p", input.appId, "-c", "android.intent.category.LAUNCHER", "1"],
        "launch",
      );
      return;
    case "terminateApp":
      yield* shell(["am", "force-stop", input.appId], "terminate");
      return;
    case "setLiquidGlass":
    case "setColorFilter":
    case "shake":
    case "sendPush":
      return yield* new DeviceActionUnavailableError({
        operation: input.type,
        platform: "android",
        reason: "unsupported",
      });
  }
});

export const readDeviceDetail = Effect.fn("DeviceActions.readDetail")(function* (
  ready: DeviceHostReady,
  platform: DevicePlatform,
  deviceId: string,
): Effect.fn.Return<{ settings: DeviceSettings; foregroundApp: DeviceForegroundApp | null }> {
  return platform === "ios"
    ? yield* readIos(ready, deviceId)
    : yield* readAndroid(ready.run, deviceId);
});

const quiet = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.orElseSucceed((): A | undefined => undefined));

const isOperationError = Schema.is(DeviceOperationError);
/** The command timed out, did not start, or lost its SSH connection. */
const NOT_RUN_EXIT_CODES = new Set<number | undefined>([124, 127, 255]);
const isNotRunError = (error: unknown): error is DeviceOperationError =>
  isOperationError(error) && NOT_RUN_EXIT_CODES.has(error.exitCode);

/** Like `quiet`, but still fails when the host did not run the command. */
const quietIfRun = <A>(effect: Effect.Effect<A, DeviceOperationError | Schema.SchemaError>) =>
  effect.pipe(Effect.catchIf(isNotRunError, Effect.fail, () => Effect.undefined));

const readIos = Effect.fn("DeviceActions.readIos")(function* (
  ready: DeviceHostReady,
  udid: string,
) {
  const { run } = ready;
  const uiValue = (option: string) =>
    quiet(
      simctl(run, udid, ["ui", option], option).pipe(Effect.map((out) => out.trim().toLowerCase())),
    );
  const [appearance, contentSize, contrast, axStatus] = yield* Effect.all(
    [
      uiValue("appearance"),
      uiValue("content_size"),
      uiValue("increase_contrast"),
      quiet(axSettings(ready, udid, ["status"]).pipe(Effect.flatMap(decodeAxStatus))),
    ],
    { concurrency: 4 },
  );
  const onOff = (value: string | undefined) =>
    value === "on" ? true : value === "off" ? false : undefined;
  const settings: DeviceSettings = {
    ...(appearance === "light" || appearance === "dark" ? { appearance } : {}),
    ...(contentSize ? { textSize: textSizeFromIos(contentSize) } : {}),
    ...(contrast ? { increaseContrast: contrast === "enabled" } : {}),
    ...(axStatus
      ? {
          ...(onOff(axStatus["reduce-motion"]) === undefined
            ? {}
            : { reduceMotion: onOff(axStatus["reduce-motion"]) }),
          ...(onOff(axStatus["reduce-transparency"]) === undefined
            ? {}
            : { reduceTransparency: onOff(axStatus["reduce-transparency"]) }),
          ...(onOff(axStatus["show-borders"]) === undefined
            ? {}
            : { showBorders: onOff(axStatus["show-borders"]) }),
          ...(onOff(axStatus.voiceover) === undefined
            ? {}
            : { voiceOver: onOff(axStatus.voiceover) }),
          ...(axStatus["liquid-glass"] === "clear" || axStatus["liquid-glass"] === "tinted"
            ? { liquidGlass: axStatus["liquid-glass"] }
            : {}),
          ...(isColorFilter(axStatus["color-filter"])
            ? { colorFilter: axStatus["color-filter"] }
            : {}),
        }
      : {}),
  };
  return { settings, foregroundApp: null };
});

const decodeInputModes = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      UIKeyboardDefaultLanguageInputModes: Schema.optional(
        Schema.Record(Schema.String, Schema.Array(Schema.String)),
      ),
      UIKeyboardSupportedInputModes: Schema.Record(
        Schema.String,
        Schema.Struct({
          Hardware: Schema.optional(Schema.Struct({ Layout: Schema.optional(Schema.String) })),
          HWLayouts: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
);

const modeOf = (keyboard: string | undefined) => keyboard?.split("@")[0];

/** The layout iOS picks for a keyboard, or for a language's default keyboard. */
const readDefaultLayoutName = Effect.fn("DeviceActions.readDefaultLayoutName")(function* (
  run: Runner,
  root: string,
  { listedMode, language }: { listedMode: string | undefined; language: string | undefined },
) {
  const parts = (listedMode ?? language ?? "").split(/[_-]/);
  const base = parts[0] ?? "";
  if (!/^[a-z]+$/.test(base)) return undefined;
  const plist = `${root}/System/Library/TextInput/TextInput_${base}.bundle/InputMode_${base}.plist`;
  const modes = yield* run("plutil", ["-convert", "json", "-o", "-", plist]).pipe(
    Effect.flatMap(ok("readKeyboard")),
    Effect.flatMap(decodeInputModes),
  );
  const mode =
    listedMode ??
    parts
      .map((_, i) => parts.slice(0, parts.length - i).join("_"))
      .map((key) => modeOf(modes.UIKeyboardDefaultLanguageInputModes?.[key]?.[0]))
      .find((value) => value !== undefined);
  const supported = mode ? modes.UIKeyboardSupportedInputModes[mode] : undefined;
  return supported?.Hardware?.Layout ?? supported?.HWLayouts?.[0];
});

const readLayoutKeys = Effect.fn("DeviceActions.readLayoutKeys")(function* (
  run: Runner,
  root: string,
  layout: string,
) {
  const bundle = `${root}/System/Library/KeyboardLayouts/USBKeyboardLayouts.bundle`;
  const file = yield* run("plutil", [
    "-extract",
    `${layout}.KeyLayoutFileName`,
    "raw",
    "-o",
    "-",
    `${bundle}/USBKeyboardLayouts.plist`,
  ]).pipe(Effect.flatMap(ok("readKeyboard")));
  const encoded = yield* run("base64", ["-i", `${bundle}/uchrs/${file.trim()}`]).pipe(
    Effect.flatMap(ok("readKeyboard")),
  );
  return yield* Effect.try({
    try: () => decodeIosKeyboardLayout(Buffer.from(encoded, "base64")),
    catch: (cause) =>
      new DeviceOperationError({ operation: "readKeyboard", reason: "command_failed", cause }),
  });
});

/** What an iOS simulator's hardware keyboard types, or null when its settings do not tell. */
// Measured on iOS 27: iOS reads AppleKeyboards only when AppleKeyboardsExpanded is 1. The keyboard
// in use is the one KeyboardsCurrentAndNext names first, which can still name a removed keyboard,
// else the first one. Without a list it is the default keyboard of the first language.
// hw=Automatic, or no list, means the keyboard's default layout in the runtime's InputMode plist.
export const readIosKeyboardLayout = Effect.fn("DeviceActions.readIosKeyboardLayout")(function* (
  run: Runner,
  udid: string,
) {
  const read = (...args: Array<string>) => quietIfRun(simctl(run, udid, args, "readKeyboard"));
  const defaults = (domain: string, key: string) => read("spawn", "defaults", "read", domain, key);
  const items = (list: string | undefined) =>
    [...(list ?? "").matchAll(/^\s+"?([^",\n]+)/gm)].map((match) => match[1] ?? "");

  // The panel takes no input until this answers, and each command takes a noticeable moment.
  const [expanded, current, keyboards, languages, simulatorRoot] = yield* Effect.all(
    [
      defaults("-g", "AppleKeyboardsExpanded"),
      defaults("com.apple.keyboard.preferences", "KeyboardsCurrentAndNext"),
      defaults("-g", "AppleKeyboards"),
      defaults("-g", "AppleLanguages"),
      read("getenv", "SIMULATOR_ROOT"),
    ],
    { concurrency: "unbounded" },
  );
  const root = simulatorRoot?.trim();
  if (!root) return null;

  const listed = expanded?.trim() === "1" ? items(keyboards) : [];
  const currentMode = modeOf(items(current)[0]);
  const keyboard = listed.find((item) => modeOf(item) === currentMode) ?? listed[0];
  const [, listedMode, listedLayout] = keyboard?.match(/^([^@]+)@.*hw=([^;]+)/) ?? [];
  const layout =
    listedLayout && listedLayout !== "Automatic"
      ? listedLayout
      : yield* quietIfRun(
          readDefaultLayoutName(run, root, { listedMode, language: items(languages)[0] }),
        );
  if (!layout) return null;
  return (yield* quietIfRun(readLayoutKeys(run, root, layout))) ?? null;
});

const isColorFilter = (value: unknown): value is DeviceSettings["colorFilter"] & string =>
  value === "none" ||
  value === "grayscale" ||
  value === "red-green" ||
  value === "green-red" ||
  value === "blue-yellow";

const readAndroid = Effect.fn("DeviceActions.readAndroid")(function* (run: Runner, serial: string) {
  const shell = (args: ReadonlyArray<string>) =>
    quiet(
      adb(run, serial, ["shell", ...args], args[0] ?? "shell").pipe(Effect.map((s) => s.trim())),
    );
  const [night, fontScale, animator, wifi, focus] = yield* Effect.all(
    [
      shell(["cmd", "uimode", "night"]),
      shell(["settings", "get", "system", "font_scale"]),
      shell(["settings", "get", "global", "animator_duration_scale"]),
      shell(["settings", "get", "global", "wifi_on"]),
      // API 36 dropped focus from `dumpsys window windows`; use the unfiltered dump.
      shell(["dumpsys", "window"]),
    ],
    { concurrency: 5 },
  );
  const scale = fontScale && fontScale !== "null" ? Number(fontScale) : Number.NaN;
  const focused = focus?.match(/m(?:CurrentFocus|FocusedApp)=\w+\{[^ ]+ u\d+ ([^/ ]+)\//);
  const settings: DeviceSettings = {
    ...(night?.includes("yes")
      ? { appearance: "dark" }
      : night?.includes("no")
        ? { appearance: "light" }
        : {}),
    ...(Number.isFinite(scale) ? { textSize: textSizeFromAndroid(scale) } : {}),
    ...(animator !== undefined && animator !== "null"
      ? { reduceMotion: Number(animator) === 0 }
      : {}),
    ...(wifi === "1" || wifi === "0" ? { networkEnabled: wifi === "1" } : {}),
  };
  return {
    settings,
    foregroundApp: focused ? { id: focused[1]! } : null,
  };
});
