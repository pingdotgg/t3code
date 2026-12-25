// oxlint-disable effecttsgo/node-builtin-import -- lays out fake launcher scripts and symlinks synchronously for the resolver to find
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t2code/shared/HostProcess";
import { SpawnExecutableResolution } from "@t2code/shared/shell";
import * as Effect from "effect/Effect";

import {
  ClaudeExecutableFileCheck,
  claudeProgramReader,
  claudeProgramWasReplaced,
  resolveClaudeSdkExecutablePath,
} from "./ClaudeExecutable.ts";

const NPM_DIR = "C:\\Users\\dev\\AppData\\Roaming\\npm";
const NPM_SHIM = `${NPM_DIR}\\claude.cmd`;
const NPM_PACKAGE_EXE = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
const NPM_PACKAGE_CLI = `${NPM_DIR}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
const WINGET_DIR = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet";
const WINGET_SHIM = `${WINGET_DIR}\\Links\\claude.cmd`;
const WINGET_EXE = `${WINGET_DIR}\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe`;

function withWindowsResolution(input: {
  readonly resolvedCommand: string | undefined;
  readonly existingFiles?: ReadonlyArray<string>;
}) {
  const existing = new Set(input.existingFiles ?? []);
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(SpawnExecutableResolution, async () => input.resolvedCommand),
      Effect.provideService(ClaudeExecutableFileCheck, (filePath) => existing.has(filePath)),
    );
}

describe("resolveClaudeSdkExecutablePath", () => {
  it.effect("follows an npm launcher shim to the packaged native binary", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          withWindowsResolution({
            resolvedCommand: NPM_SHIM,
            existingFiles: [NPM_PACKAGE_EXE, NPM_PACKAGE_CLI],
          }),
        ),
      ).toBe(NPM_PACKAGE_EXE);
    }),
  );

  it.effect("follows the WinGet launcher to the package's native binary", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
          withWindowsResolution({ resolvedCommand: WINGET_SHIM, existingFiles: [WINGET_EXE] }),
        ),
      ).toBe(WINGET_EXE);
    }),
  );

  it.effect("follows a pnpm global launcher to the hashed package's native binary", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pnpmHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "pnpm-home-" });
        const binDir = NodePath.join(pnpmHome, "bin");
        const shim = NodePath.join(binDir, "claude.CMD");
        const target =
          "global\\v11\\7674-1a16f3bff9d-6efed413fb25d243\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
        NodeFS.mkdirSync(binDir);
        NodeFS.writeFileSync(
          shim,
          [
            "@SETLOCAL",
            "@IF NOT DEFINED NODE_PATH (",
            '  @SET "NODE_PATH=C:\\pnpm\\global\\v11\\hash\\node_modules\\.pnpm\\node_modules"',
            ")",
            `@"%~dp0\\..\\${target}"  %*`,
            "",
          ].join("\r\n"),
        );
        const packageExe = NodePath.win32.join(binDir, "..", target);

        expect(
          yield* resolveClaudeSdkExecutablePath("claude", {}).pipe(
            withWindowsResolution({ resolvedCommand: shim, existingFiles: [packageExe] }),
          ),
        ).toBe(packageExe);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "follows a third-party npm Claude wrapper to its own entry beside stock Claude Code",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const npmDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "npm-global-" });
          const shim = NodePath.join(npmDir, "codemie-claude.cmd");
          NodeFS.writeFileSync(
            shim,
            [
              "@ECHO off",
              "GOTO start",
              ":find_dp0",
              "SET dp0=%~dp0",
              "EXIT /b",
              ":start",
              "SETLOCAL",
              "CALL :find_dp0",
              "",
              'IF EXIST "%dp0%\\node.exe" (',
              '  SET "_prog=%dp0%\\node.exe"',
              ") ELSE (",
              '  SET "_prog=node"',
              "  SET PATHEXT=%PATHEXT:;.JS;=;%",
              ")",
              "",
              'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@codemieai\\code\\bin\\codemie-claude.js" %*',
              "",
            ].join("\r\n"),
          );
          const scriptEntry = NodePath.win32.join(
            npmDir,
            "node_modules\\@codemieai\\code\\bin\\codemie-claude.js",
          );
          const stockClaudeExe = NodePath.win32.join(
            npmDir,
            "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
          );

          expect(
            yield* resolveClaudeSdkExecutablePath("codemie-claude", {}).pipe(
              withWindowsResolution({
                resolvedCommand: shim,
                existingFiles: [stockClaudeExe, scriptEntry],
              }),
            ),
          ).toBe(scriptEntry);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("follows pnpm launchers that run a .js or .mjs entry through node", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const binDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "pnpm-js-" });
        const js = "global\\5\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
        const mjs = "..\\global\\v11\\hash\\node_modules\\@codemieai\\code\\bin\\cli.mjs";
        const cjs = "global\\5\\node_modules\\wrapper\\cli.cjs";
        const cases = [
          [
            "claude.cmd",
            "claude",
            js,
            `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\${js}" %*\r\n) ELSE (\r\n  node  "%~dp0\\${js}" %*\r\n)`,
            true,
          ],
          [
            "claude-pinned.cmd",
            "claude",
            js,
            `@"C:\\Program Files\\nodejs\\node.exe"  "%~dp0\\${js}" %*`,
            true,
          ],
          ["codemie-claude.cmd", "codemie-claude", mjs, `node  "%~dp0\\${mjs}" %*`, true],
          ["wrapper-cjs.cmd", "wrapper-cjs", cjs, `"%~dp0\\node.exe"  "%~dp0\\${cjs}" %*`, false],
        ] as const;

        for (const [file, command, target, body, shouldResolve] of cases) {
          const shim = NodePath.join(binDir, file);
          const targetPath = NodePath.win32.join(binDir, target);
          NodeFS.writeFileSync(shim, `@SETLOCAL\r\n${body}\r\n`);
          expect(
            yield* resolveClaudeSdkExecutablePath(command, {}).pipe(
              withWindowsResolution({ resolvedCommand: shim, existingFiles: [targetPath] }),
            ),
          ).toBe(shouldResolve ? targetPath : command);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("follows an npm launcher for a third-party Claude wrapper to its script entry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const npmDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "npm-global-" });
        const shim = NodePath.join(npmDir, "codemie-claude.cmd");
        NodeFS.writeFileSync(
          shim,
          [
            "@ECHO off",
            "GOTO start",
            ":find_dp0",
            "SET dp0=%~dp0",
            "EXIT /b",
            ":start",
            "SETLOCAL",
            "CALL :find_dp0",
            "",
            'IF EXIST "%dp0%\\node.exe" (',
            '  SET "_prog=%dp0%\\node.exe"',
            ") ELSE (",
            '  SET "_prog=node"',
            "  SET PATHEXT=%PATHEXT:;.JS;=;%",
            ")",
            "",
            'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@codemieai\\code\\bin\\codemie-claude.js" %*',
            "",
          ].join("\r\n"),
        );
        const scriptEntry = NodePath.win32.join(
          npmDir,
          "node_modules\\@codemieai\\code\\bin\\codemie-claude.js",
        );

        expect(
          yield* resolveClaudeSdkExecutablePath("codemie-claude", {}).pipe(
            withWindowsResolution({ resolvedCommand: shim, existingFiles: [scriptEntry] }),
          ),
        ).toBe(scriptEntry);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("claudeProgramReader", () => {
  /** An install as the Claude installer lays it out: one file per version and a link. */
  const makeInstall = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-program-" });
    const bin = NodePath.join(root, "bin");
    const link = NodePath.join(bin, "claude");
    const version = (name: string) => {
      const file = NodePath.join(root, "versions", name);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
      return file;
    };
    NodeFS.mkdirSync(bin);
    NodeFS.symlinkSync(version("1.0.0"), link);
    return {
      bin,
      update: () => {
        NodeFS.unlinkSync(link);
        NodeFS.symlinkSync(version("1.0.1"), link);
      },
    };
  });

  it.effect("follows a bare command name through PATH", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { bin, update } = yield* makeInstall;
        const readProgram = yield* claudeProgramReader("claude", { PATH: bin });
        const startedFrom = yield* readProgram;
        expect(startedFrom).toBeDefined();
        expect(claudeProgramWasReplaced(startedFrom, yield* readProgram)).toBe(false);
        update();
        expect(claudeProgramWasReplaced(startedFrom, yield* readProgram)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sees an update that replaces the installed file at the same path", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const bin = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-program-" });
        const program = NodePath.join(bin, "claude.exe");
        NodeFS.writeFileSync(program, "1.0.0", { mode: 0o755 });
        const readProgram = yield* claudeProgramReader(program, {});
        const startedFrom = yield* readProgram;
        expect(startedFrom).toBeDefined();
        expect(claudeProgramWasReplaced(startedFrom, yield* readProgram)).toBe(false);

        // The Windows installer renames the running exe aside, then moves a copy into its place.
        NodeFS.writeFileSync(`${program}.new`, "1.0.1 update", { mode: 0o755 });
        NodeFS.renameSync(program, `${program}.old`);
        NodeFS.renameSync(`${program}.new`, program);
        expect(claudeProgramWasReplaced(startedFrom, yield* readProgram)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
