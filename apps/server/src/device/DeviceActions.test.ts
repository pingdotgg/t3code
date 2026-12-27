import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readDeviceDetail, readIosKeyboardLayout, runDeviceAction } from "./DeviceActions.ts";
import type { DeviceHostReady } from "./DeviceHost.ts";

type Call = { command: string; args: ReadonlyArray<string>; stdin?: string };

const makeReady = (
  respond: (call: Call) => { stdout?: string; stderr?: string; code?: number } = () => ({}),
  helpers: DeviceHostReady["helpers"] = {
    serveSimAxSettings: "/hub/simax/serve-sim-ax-settings",
    serveSimCli: "/hub/serve-sim.js",
  },
) => {
  const calls: Call[] = [];
  const unused = Effect.die("Device actions run host commands, never device operations");
  const ready: DeviceHostReady = {
    nodePath: process.execPath,
    hub: { origin: "http://127.0.0.1:1" },
    devices: {
      list: unused,
      boot: () => unused,
      attach: () => unused,
      shutdown: () => unused,
      screenshot: () => unused,
    },
    helpers,
    run: (command, args, options) => {
      const call = { command, args, ...(options?.stdin ? { stdin: options.stdin } : {}) };
      calls.push(call);
      const result = respond(call);
      return Effect.succeed({
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        code: result.code ?? 0,
      });
    },
  };
  return { ready, calls };
};

const udid = "SIM-1";

describe("runDeviceAction", () => {
  it.live.each(["https://example.com/callback?code=1&state=2", "https://example.com/it's?a=1&b=2"])(
    "opens the complete Android URL %s",
    (url) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { ready, calls } = makeReady();
        yield* runDeviceAction(ready, "android", {
          type: "openUrl",
          deviceId: "emulator-5554",
          url,
        });
        const args = calls[0]!.args;
        expect(args.slice(0, 3)).toEqual(["-s", "emulator-5554", "shell"]);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // adb joins arguments verbatim before the Android shell parses them.
        const stdout = yield* spawner.string(
          ChildProcess.make("/bin/sh", [
            "-c",
            `am() { printf '%s\\0' "$@"; }\n${args.slice(3).join(" ")}`,
          ]),
        );
        expect(stdout.split("\0").slice(0, -1)).toEqual([
          "start",
          "-a",
          "android.intent.action.VIEW",
          "-d",
          url,
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["emulator-5554", "Physical size: 2560x1600", "portrait", "-9.81:0:0"],
    ["R5CT1234", "Physical size: 2560x1600", "portrait", "3"],
  ] as const)(
    "rotates from the natural orientation reported by wm size: %s %j %s",
    ([deviceId, wmSize, value, expected]) =>
      Effect.gen(function* () {
        const { ready, calls } = makeReady((call) =>
          call.args.join(" ").endsWith("shell wm size") ? { stdout: `${wmSize}\n` } : {},
        );
        yield* runDeviceAction(ready, "android", { type: "setOrientation", deviceId, value });
        expect(calls.at(-1)?.args.at(-1)).toBe(expected);
      }),
  );
});

describe("readDeviceDetail", () => {
  it.effect("reads iOS settings from simctl and the accessibility helper", () =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) => {
        const key = call.args.join(" ");
        if (key.endsWith("ui SIM-1 appearance")) return { stdout: "dark\n" };
        if (key.endsWith("ui SIM-1 content_size")) return { stdout: "extra-extra-large\n" };
        if (key.endsWith("ui SIM-1 increase_contrast")) return { stdout: "enabled\n" };
        if (key.includes("serve-sim-ax-settings status")) {
          return {
            stdout:
              '{"reduce-motion":"on","reduce-transparency":"off","show-borders":"off","voiceover":"off","liquid-glass":"tinted","color-filter":"grayscale"}',
          };
        }
        return { code: 1 };
      });
      const detail = yield* readDeviceDetail(ready, "ios", udid);
      expect(detail.settings).toEqual({
        appearance: "dark",
        textSize: "large",
        increaseContrast: true,
        reduceMotion: true,
        reduceTransparency: false,
        showBorders: false,
        voiceOver: false,
        liquidGlass: "tinted",
        colorFilter: "grayscale",
      });
    }),
  );

  const list = (...items: Array<string>) =>
    `(\n${items.map((item) => `    "${item}",\n`).join("")})\n`;
  const inputModes: Record<string, unknown> = {
    en: {
      UIKeyboardDefaultLanguageInputModes: { en: ["en_US"], en_GB: ["en_GB"] },
      UIKeyboardSupportedInputModes: {
        en_US: { HWLayouts: ["US"] },
        en_GB: { HWLayouts: ["British"] },
      },
    },
    fr: {
      UIKeyboardDefaultLanguageInputModes: { fr: ["fr_FR"] },
      UIKeyboardSupportedInputModes: { fr_FR: { Hardware: { Layout: "French" } } },
    },
  };

  /** A layout file with only the French A, Q, E and ^ keys. */
  const layoutFile = () => {
    const file = Buffer.alloc(924);
    const [modifiers, tables, firstTable, tableSize, states] = [40, 60, 84, 0x65, 892];
    file.writeUInt32LE(1, 8);
    file.writeUInt32LE(modifiers, 20);
    file.writeUInt32LE(tables, 24);
    file.writeUInt32LE(states, 28);

    file.writeUInt32LE(11, modifiers + 4);
    for (const [table, modifier] of [0, 2, 8, 10].entries())
      file.writeUInt8(table, modifiers + 8 + modifier);

    file.writeUInt16LE(tableSize, tables + 2);
    file.writeUInt32LE(4, tables + 4);
    file.fill(0xff, firstTable, states);
    for (const table of [0, 1, 2, 3])
      file.writeUInt32LE(firstTable + table * tableSize * 2, tables + 8 + table * 4);
    const setKey = (table: number, usage: number, output: number) =>
      file.writeUInt16LE(output, firstTable + (table * tableSize + usage) * 2);
    setKey(0, 0x04, "q".charCodeAt(0));
    setKey(1, 0x04, "Q".charCodeAt(0));
    setKey(0, 0x14, "a".charCodeAt(0));
    setKey(0, 0x2f, 0x4000);
    setKey(0, 0x08, 0x4001);

    file.writeUInt16LE(2, states + 2);
    file.writeUInt32LE(904, states + 4);
    file.writeUInt32LE(912, states + 8);
    // The ^ key types nothing and starts state 1, in which E types ê.
    file.writeUInt16LE(0xffff, 904);
    file.writeUInt16LE(1, 906);
    file.writeUInt16LE("e".charCodeAt(0), 912);
    file.writeUInt16LE(1, 916);
    file.writeUInt16LE(1, 918);
    file.writeUInt16LE(1, 920);
    file.writeUInt16LE("ê".charCodeAt(0), 922);
    return file.toString("base64");
  };

  it.effect.each([
    { name: "a French language with no keyboard list", languages: list("fr-FR"), layout: "French" },
    { name: "an English language in France", languages: list("en-FR", "fr-FR"), layout: "US" },
    { name: "a British English language", languages: list("en-GB"), layout: "British" },
    {
      name: "a keyboard list that iOS ignores",
      languages: list("en-FR"),
      keyboards: list("fr_FR@sw=AZERTY;hw=Automatic"),
      layout: "US",
    },
    {
      name: "a French keyboard first in the list",
      languages: list("en-FR"),
      expanded: true,
      keyboards: list("fr_FR@sw=AZERTY;hw=Automatic", "en_US@sw=QWERTY;hw=Automatic"),
      layout: "French",
    },
    {
      name: "a French keyboard with a US hardware layout",
      languages: list("fr-FR"),
      expanded: true,
      keyboards: list("fr_FR@sw=AZERTY;hw=US"),
      layout: "US",
    },
    {
      name: "a current keyboard before the first keyboard in the list",
      languages: list("ru-RU"),
      expanded: true,
      keyboards: list("ru_RU@sw=Russian;hw=Russian", "en_US@sw=QWERTY;hw=Automatic"),
      current: list("en_US@sw=QWERTY;hw=Automatic", "ru_RU@sw=Russian;hw=Russian"),
      layout: "US",
    },
    {
      name: "a current keyboard that was removed from the list",
      languages: list("fr-CH"),
      expanded: true,
      keyboards: list("fr_CH@sw=QWERTZ;hw=Swiss French"),
      current: list("fr_FR@sw=AZERTY-French;hw=French"),
      layout: "Swiss French",
    },
    { name: "a language whose keyboards cannot be read", languages: list("de-DE"), layout: null },
  ])("reads the iOS hardware keyboard layout for $name", (simulator) =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) => {
        const key = call.args.join(" ");
        if (key.endsWith("-g AppleKeyboardsExpanded") && simulator.expanded)
          return { stdout: "1\n" };
        if (key.endsWith("-g AppleKeyboards") && simulator.keyboards) {
          return { stdout: simulator.keyboards };
        }
        if (key.endsWith("KeyboardsCurrentAndNext") && simulator.current) {
          return { stdout: simulator.current };
        }
        if (key.endsWith("-g AppleLanguages")) return { stdout: simulator.languages };
        if (key === "simctl getenv SIM-1 SIMULATOR_ROOT") return { stdout: "/runtime\n" };
        if (key.startsWith(`-extract ${simulator.layout}.KeyLayoutFileName raw`))
          return { stdout: "Layout-ISO.uchr\n" };
        if (call.command === "base64" && key.endsWith("/uchrs/Layout-ISO.uchr"))
          return { stdout: layoutFile() };
        const language =
          call.command === "plutil" ? call.args.at(-1)?.match(/InputMode_(\w+)/)?.[1] : undefined;
        if (language && inputModes[language])
          return { stdout: JSON.stringify(inputModes[language]) };
        return { code: 1 };
      });
      const keys = yield* readIosKeyboardLayout(ready.run, udid);
      expect(keys).toEqual(
        simulator.layout && {
          levels: [
            expect.stringMatching(/^q {3}e {11}a {31}$/),
            expect.stringMatching(/^Q {47}$/),
            expect.stringMatching(/^ {48}$/),
            expect.stringMatching(/^ {48}$/),
          ],
          deadKeys: { 38: "eê" },
        },
      );
    }),
  );

  it.effect("fails when the host cannot run a command that reads the keyboard layout", () =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) => {
        const key = call.args.join(" ");
        if (key.endsWith("-g AppleLanguages")) return { stdout: list("fr-FR") };
        if (key.endsWith("SIMULATOR_ROOT")) return { stdout: "/runtime\n" };
        if (key.includes("InputMode_fr")) return { stdout: JSON.stringify(inputModes.fr) };
        if (key.startsWith("-extract")) return { stdout: "Layout-ISO.uchr\n" };
        // ssh's own exit code, for a lost connection.
        return { code: call.command === "base64" ? 255 : 1 };
      });
      const error = yield* Effect.flip(readIosKeyboardLayout(ready.run, udid));
      expect(error).toMatchObject({ _tag: "DeviceOperationError", exitCode: 255 });
    }),
  );

  it.effect("degrades unreadable values to unknown instead of failing", () =>
    Effect.gen(function* () {
      const { ready } = makeReady(() => ({ code: 1, stderr: "boom" }));
      const detail = yield* readDeviceDetail(ready, "ios", udid);
      expect(detail.settings).toEqual({});
      expect(detail.foregroundApp).toBeNull();
    }),
  );

  it.effect("reads Android settings and the focused package", () =>
    Effect.gen(function* () {
      const { ready } = makeReady((call) => {
        const key = call.args.join(" ");
        if (key.endsWith("cmd uimode night")) return { stdout: "Night mode: yes\n" };
        if (key.endsWith("font_scale")) return { stdout: "0.85\n" };
        if (key.endsWith("animator_duration_scale")) return { stdout: "0\n" };
        if (key.endsWith("wifi_on")) return { stdout: "1\n" };
        if (key.endsWith("dumpsys window")) {
          return {
            stdout:
              "  mFocusedApp=ActivityRecord{155579877 u0 com.example.app/.MainActivity t15}\n  mCurrentFocus=Window{1a2b u0 com.example.app/com.example.app.MainActivity}\n",
          };
        }
        return { code: 1 };
      });
      const detail = yield* readDeviceDetail(ready, "android", "emulator-5554");
      expect(detail.settings).toEqual({
        appearance: "dark",
        textSize: "small",
        reduceMotion: true,
        networkEnabled: true,
      });
      expect(detail.foregroundApp).toEqual({ id: "com.example.app" });
    }),
  );
});
