// @effect-diagnostics nodeBuiltinImport:off -- The spawn resolver reads through node:fs.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeFS from "node:fs";
import { expect, vi } from "vite-plus/test";

import {
  CommandResolutionCache,
  makePathDirectoryListings,
  PathDirectoryListings,
  resolveCommandPath,
  SpawnExecutableResolution,
} from "./shell.ts";

const KELVIN_KIRO = "\u212Airo.Cmd";

// Each case is a case-sensitive Windows PATH directory: only the listed spellings exist. The spawn
// resolver keeps listings for the process, so every case gets a directory of its own.
const cases = [
  { command: "code", entries: { "code.Cmd": "File" }, expected: "code.Cmd" },
  { command: "code", entries: { "code.Cmd": "File", "code.cmd": "File" }, expected: "code.cmd" },
  { command: "kiro", entries: { [KELVIN_KIRO]: "File" }, expected: null },
  { command: "My Tool", entries: { "My Tool.Cmd": "File" }, expected: "My Tool.Cmd" },
  {
    command: "Claude (Work)",
    entries: { "Claude (Work).Cmd": "File" },
    expected: "Claude (Work).Cmd",
  },
] as const;
// A fixed mtime keeps the listing current for the whole lookup.
// @effect-diagnostics-next-line globalDate:off
const MTIME = Option.some(new Date(0));
const directoryFor = (testCase: (typeof cases)[number]) => `C:\\cased-${cases.indexOf(testCase)}`;

effectIt.layer(NodeServices.layer)("case-sensitive Windows PATH directories", (it) => {
  it.effect.each(cases)("resolveCommandPath finds $expected for $command", (testCase) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const directory = directoryFor(testCase);
      const entries: Record<string, "File" | "Directory"> = testCase.entries;
      const missing = FileSystem.makeNoop({});
      const fileSystem = FileSystem.makeNoop({
        stat: (filePath) => {
          const type =
            filePath === directory ? "Directory" : entries[filePath.slice(directory.length + 1)];
          return type === undefined
            ? missing.stat(filePath)
            : Effect.succeed({ type, mtime: MTIME } as FileSystem.File.Info);
        },
        readDirectory: () => Effect.succeed(Object.keys(entries)),
      });
      const resolved = yield* resolveCommandPath(testCase.command, {
        env: { PATH: directory, PATHEXT: ".EXE;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideServiceEffect(PathDirectoryListings, makePathDirectoryListings),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      expect(resolved).toBe(
        testCase.expected === null ? null : path.join(directory, testCase.expected),
      );
    }),
  );

  it.effect.each(cases)("the spawn resolver finds $expected for $command", (testCase) =>
    Effect.gen(function* () {
      const directory = directoryFor(testCase);
      const entries: Record<string, "File" | "Directory"> = testCase.entries;
      const directoryStat = yield* Effect.promise(() => NodeFS.promises.stat(".."));
      const fileStat = yield* Effect.promise(() => NodeFS.promises.stat(import.meta.filename));
      using _stat = vi.spyOn(NodeFS.promises, "stat").mockImplementation(async (candidate) => {
        const type =
          candidate === directory
            ? "Directory"
            : entries[String(candidate).slice(directory.length + 1)];
        if (type === undefined) throw Object.assign(new Error("not found"), { code: "ENOENT" });
        return type === "File" ? fileStat : directoryStat;
      });
      using _readdir = vi
        .spyOn(NodeFS.promises, "readdir")
        .mockResolvedValue(Object.keys(entries) as never);
      const resolve = SpawnExecutableResolution.defaultValue();
      const explicit = yield* Effect.promise(async () =>
        resolve(`${directory}\\${testCase.command}`, "win32", { PATHEXT: ".EXE;.CMD" }),
      );
      const found = yield* Effect.promise(async () =>
        resolve(testCase.command, "win32", { PATH: directory, PATHEXT: ".EXE;.CMD" }),
      );
      expect(found).toBe(
        testCase.expected === null ? undefined : `${directory}\\${testCase.expected}`,
      );
      expect(explicit).toBe(found);
    }),
  );
});
