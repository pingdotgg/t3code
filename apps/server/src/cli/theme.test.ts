// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { checkSync } from "proper-lockfile";
import { expect, vi } from "vite-plus/test";

import { cli } from "../binCli.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

vi.mock("node:fs", { spy: true });

// Windows chmod cannot force these directory or file permission failures.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const runCli = (args: ReadonlyArray<string>, fileSystem?: FileSystem.FileSystem) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        TestConsole.layer,
        fileSystem ? Layer.succeed(FileSystem.FileSystem, fileSystem) : Layer.empty,
      ),
    ),
  );

const runCliIn = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.cwd();
      process.chdir(cwd);
      return previous;
    }),
    () => runCli(args),
    (previous) => Effect.sync(() => process.chdir(previous)),
  );

const makeBaseDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-theme-cli-"));

const settingsPathFor = (baseDir: string) => NodePath.join(baseDir, "userdata", "settings.json");

const NIGHTFALL_THEME_JSON = `${JSON.stringify({
  name: "Nightfall",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
})}\n`;
const JUNK_THEME_JSON = `${JSON.stringify({ name: "Junk" })}\n`;

const readSettings = (baseDir: string): Record<string, unknown> => {
  const raw = NodeFS.readFileSync(settingsPathFor(baseDir), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
};

const writeSettings = (baseDir: string, settings: Record<string, unknown>) => {
  NodeFS.mkdirSync(NodePath.dirname(settingsPathFor(baseDir)), { recursive: true });
  NodeFS.writeFileSync(settingsPathFor(baseDir), `${JSON.stringify(settings, null, 2)}\n`);
};

describe("t3 theme", () => {
  it.effect.each([false, true])(
    "preserves unrelated settings (concurrent save: %s)",
    (concurrentSave) =>
      Effect.gen(function* () {
        const baseDir = makeBaseDir();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(baseDir, { recursive: true, force: true })),
        );
        writeSettings(baseDir, {
          enableProviderUpdateChecks: concurrentSave,
          somethingFromANewerBuild: { nested: true },
        });
        const fs = yield* FileSystem.FileSystem;
        let saved = false;
        yield* runCli(["theme", "set", "ocean", "--base-dir", baseDir], {
          ...fs,
          rename: (from, to) =>
            Effect.gen(function* () {
              // A separate writer saves after the CLI's read and before its replacement.
              // A server save waits while the CLI holds the settings lock.
              const locked = checkSync(to, { realpath: false });
              if (concurrentSave && !saved && to === settingsPathFor(baseDir) && !locked) {
                yield* fs.writeFileString(
                  to,
                  JSON.stringify({ ...readSettings(baseDir), enableProviderUpdateChecks: false }),
                );
                saved = readSettings(baseDir).enableProviderUpdateChecks === false;
              }
              yield* fs.rename(from, to);
            }),
        });
        if (concurrentSave && !saved) {
          writeSettings(baseDir, { ...readSettings(baseDir), enableProviderUpdateChecks: false });
          saved = true;
        }

        expect(saved).toBe(concurrentSave);
        expect(readSettings(baseDir).enableProviderUpdateChecks).toBe(false);
        expect(readSettings(baseDir).defaultTheme).toBe("ocean");
        assert.deepEqual(readSettings(baseDir).somethingFromANewerBuild, { nested: true });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ extension: "json", relativePath: null }])(
    "publishes a .$extension theme file under its filename and sets it",
    ({ extension, relativePath }) =>
      Effect.gen(function* () {
        const baseDir = makeBaseDir();
        const themeFile = NodePath.join(baseDir, `nightfall.${extension}`);
        NodeFS.writeFileSync(themeFile, NIGHTFALL_THEME_JSON);

        yield* runCliIn(baseDir, [
          "theme",
          "set",
          relativePath ?? themeFile,
          "--base-dir",
          baseDir,
        ]);

        const published = NodePath.join(baseDir, "userdata", "themes", "nightfall.json");
        assert.equal(NodeFS.readFileSync(published, "utf8"), NIGHTFALL_THEME_JSON);
        assert.equal(readSettings(baseDir).defaultTheme, "nightfall");
        const residue = NodeFS.readdirSync(NodePath.dirname(published)).filter(
          (entry) => !entry.endsWith(".json"),
        );
        assert.deepEqual(residue, []);
      }),
  );

  it.effect("rejects a file that is not a theme and sets nothing", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const themeFile = NodePath.join(baseDir, "junk.json");
      NodeFS.writeFileSync(themeFile, JUNK_THEME_JSON);

      const failure = yield* runCli(["theme", "set", themeFile, "--base-dir", baseDir]).pipe(
        Effect.flip,
      );

      assert.include(String(failure), "not a valid theme file");
      assert.equal(NodeFS.existsSync(NodePath.join(baseDir, "userdata", "themes")), false);
      assert.equal(NodeFS.existsSync(settingsPathFor(baseDir)), false);
    }),
  );

  it.effect.skipIf(windowsHost)("restores the previous theme when a re-publish fails to set", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      writeSettings(baseDir, {});
      const userdataDir = NodePath.dirname(settingsPathFor(baseDir));
      const themesDir = NodePath.join(userdataDir, "themes");
      NodeFS.mkdirSync(themesDir, { recursive: true });
      const publishedPath = NodePath.join(themesDir, "nightfall.json");
      const previous =
        '{ "name": "Old Nightfall", "appearance": "dark", "canvas": "#000000", "accent": "#ffffff" }\n';
      NodeFS.writeFileSync(publishedPath, previous);
      const themeFile = NodePath.join(baseDir, "nightfall.json");
      NodeFS.writeFileSync(themeFile, NIGHTFALL_THEME_JSON);

      NodeFS.chmodSync(userdataDir, 0o555);
      try {
        yield* runCli(["theme", "set", themeFile, "--base-dir", baseDir]).pipe(Effect.flip);
        assert.equal(NodeFS.readFileSync(publishedPath, "utf8"), previous);
      } finally {
        NodeFS.chmodSync(userdataDir, 0o755);
      }
    }),
  );
});
