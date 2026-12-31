import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as RemoteDesktopHost from "./RemoteDesktopHost.ts";

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-desktop-remote-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const frameBytes = (jpeg: ReadonlyArray<number>, width: number, height: number) => {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(jpeg.length, 0);
  header.writeUInt32BE(width, 4);
  header.writeUInt32BE(height, 8);
  return Buffer.concat([header, Buffer.from(jpeg)]);
};

it.each([1, 5, 13, 64])("reads frames from helper output cut every %i bytes", (size) => {
  const output = Buffer.concat([frameBytes([1, 2, 3], 1920, 1080), frameBytes([4], 2560, 1440)]);
  const frames: Array<RemoteDesktopHost.RemoteDesktopFrame> = [];
  const parse = RemoteDesktopHost.makeFrameParser((frame) => frames.push(frame));
  for (let offset = 0; offset < output.byteLength; offset += size) {
    expect(parse(output.subarray(offset, offset + size))).toBe(true);
  }
  expect(frames.map((frame) => ({ ...frame, data: [...frame.data] }))).toEqual([
    { data: [1, 2, 3], width: 1920, height: 1080 },
    { data: [4], width: 2560, height: 1440 },
  ]);
});

it("stops reading output whose header cannot be a frame's", () => {
  const frames: Array<RemoteDesktopHost.RemoteDesktopFrame> = [];
  const parse = RemoteDesktopHost.makeFrameParser((frame) => frames.push(frame));
  // Text where a header belongs reads as a frame of over a gigabyte.
  expect(parse(Buffer.from("cannot open display :0\n"))).toBe(false);
  expect(frames).toEqual([]);
});

/** A helper in the place a packaged server finds it: beside the resource monitor. */
const installHelper = (name: string, mode: number, script = "") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-remote-" });
    const helper = path.join(directory, name);
    yield* fs.writeFileString(helper, script);
    yield* fs.chmod(helper, mode);
    return {
      helper,
      config: { ...config, resourceMonitorPath: path.join(directory, "t3-resource-monitor") },
      // The server also looks in this checkout, where a developer may have built the real one.
      fileSystem: FileSystem.FileSystem.of({
        ...fs,
        stat: (candidate) =>
          fs.stat(candidate.startsWith(directory) ? candidate : path.join(directory, "absent")),
      }),
    };
  });

it.effect.each([
  { platform: "linux", environment: { DISPLAY: ":0" }, helper: 0o755, supported: true },
  // Windows has no exec bit to check.
  { platform: "win32", environment: {}, helper: 0o644, supported: true },
  { platform: "win32", environment: {}, helper: undefined, supported: false },
  // macOS 12.3 is Darwin 21.4.
  { platform: "darwin", kernel: "21.4.0", environment: {}, helper: 0o755, supported: true },
  { platform: "darwin", kernel: "21.3.0", environment: {}, helper: 0o755, supported: false },
  { platform: "linux", environment: {}, helper: 0o755, supported: false },
  {
    platform: "linux",
    environment: { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
    helper: 0o755,
    supported: false,
  },
] as const)(
  "advertises the desktop on $platform $kernel with $environment and helper mode $helper: $supported",
  ({ platform, environment, helper, supported, ...host }) =>
    Effect.gen(function* () {
      const installed = yield* installHelper(
        helper === undefined
          ? "unrelated"
          : platform === "win32"
            ? "t3-desktop-remote.exe"
            : "t3-desktop-remote",
        helper ?? 0o755,
      );
      const advertised = yield* RemoteDesktopHost.supported.pipe(
        Effect.provideService(FileSystem.FileSystem, installed.fileSystem),
        Effect.provideService(ServerConfig.ServerConfig, installed.config),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Environment, environment),
        Effect.provideService(HostProcess.KernelRelease, "kernel" in host ? host.kernel : "6.8.0"),
      );
      expect(advertised).toBe(supported);
    }).pipe(Effect.provide(layerTest)),
);

/** Runs `script` as the helper of a host the server takes for one with a desktop. */
const openDesktop = (script: string, platform: "linux" | "darwin" = "linux") =>
  Effect.gen(function* () {
    const installed = yield* installHelper("t3-desktop-remote", 0o755, script);
    const scope = yield* Scope.make();
    const desktop = yield* RemoteDesktopHost.RemoteDesktopHost.pipe(
      Effect.flatMap((host) => host.open),
      Scope.provide(scope),
      Effect.provide(RemoteDesktopHost.layer),
      Effect.provideService(ServerConfig.ServerConfig, installed.config),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.KernelRelease, "23.0.0"),
      Effect.provideService(HostProcess.Environment, { ...process.env, DISPLAY: ":0" }),
    );
    return { desktop, log: `${installed.helper}.log`, close: Scope.close(scope, Exit.void) };
  });

// Stands in for the native helper: a frame per command it reads, none before the first (the
// real one waits for its frame cap), and a note when its stdin ends, which is when the real
// one releases held keys and buttons. The frame's width counts the commands read so far.
const FAKE_HELPER = `#!/usr/bin/env node
const fs = require("node:fs");
const log = __filename + ".log";
let commands = 0;
const frame = (width) => {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(3, 0);
  header.writeUInt32BE(width, 4);
  header.writeUInt32BE(1080, 8);
  process.stdout.write(Buffer.concat([header, Buffer.from([1, 2, 3])]));
};
process.stdin.on("data", (chunk) => {
  fs.appendFileSync(log, chunk);
  commands += String(chunk).split("\\n").length - 1;
  frame(commands);
});
process.stdin.on("end", () => fs.appendFileSync(log, "released\\n"));
`;

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "runs the helper for one viewer and ends its stdin to release held inputs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { desktop, log, close } = yield* openDesktop(FAKE_HELPER);
      yield* desktop.send({ type: "frameCap", maxWidth: 1280, maxHeight: 800 });
      const first = yield* Queue.take(desktop.frames);
      expect({ ...first, data: [...first.data] }).toEqual({
        data: [1, 2, 3],
        width: 1,
        height: 1080,
      });
      yield* desktop.send({
        type: "key",
        action: "down",
        key: "Shift",
        code: "ShiftLeft",
        modifiers: 8,
      });
      // The helper answers each command with a frame, so this waits until it has read the key.
      expect((yield* Queue.take(desktop.frames)).width).toBe(2);
      yield* close;
      expect(yield* fs.readFileString(log)).toBe(
        '{"type":"frameCap","maxWidth":1280,"maxHeight":800}\n{"type":"key","action":"down","key":"Shift","code":"ShiftLeft","modifiers":8}\nreleased\n',
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "says why a helper exited by its code, and nothing it printed",
  () =>
    Effect.gen(function* () {
      for (const [exitCode, reason] of [
        [
          11,
          "Remote desktop needs Accessibility access. In System Settings > Privacy & Security > Accessibility, allow the app that starts T3 Code (the T3 Code app, or your terminal), then restart it.",
        ],
        [
          13,
          "Remote desktop could not start capturing this Mac's screen. Check the Mac for a screen recording prompt, then reconnect.",
        ],
      ] as const) {
        const { desktop } = yield* openDesktop(
          `#!/usr/bin/env node\nconsole.error("CGS secret detail");\nprocess.exit(${exitCode});\n`,
          "darwin",
        );
        expect(yield* desktop.ended).toBe(reason);
      }
    }).pipe(Effect.provide(layerTest)),
);
