// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the filesystem boundary.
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
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";
import { check } from "proper-lockfile";

import { runCliWith } from "../binCli.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import { updateSettingsFile } from "./theme.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

// Windows chmod cannot force these directory or file permission failures.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const runCli = (args: ReadonlyArray<string>) =>
  runCliWith(args, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        TestConsole.layer,
      ),
    ),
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
  it.effect("preserves settings it does not recognise", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      writeSettings(baseDir, {
        enableProviderUpdateChecks: false,
        somethingFromANewerBuild: { nested: true },
      });

      yield* runCli(["theme", "set", "ocean", "--base-dir", baseDir]);

      const settings = readSettings(baseDir);
      assert.equal(settings.defaultTheme, "ocean");
      assert.equal(settings.enableProviderUpdateChecks, false);
      assert.deepEqual(settings.somethingFromANewerBuild, { nested: true });
    }),
  );

  it.effect("publishes a .json theme file under its filename and sets it", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const themeFile = NodePath.join(baseDir, "nightfall.json");
      NodeFS.writeFileSync(themeFile, NIGHTFALL_THEME_JSON);

      yield* runCli(["theme", "set", themeFile, "--base-dir", baseDir]);

      const published = NodePath.join(baseDir, "userdata", "themes", "nightfall.json");
      assert.equal(NodeFS.readFileSync(published, "utf8"), NIGHTFALL_THEME_JSON);
      assert.equal(readSettings(baseDir).defaultTheme, "nightfall");
      const residue = NodeFS.readdirSync(NodePath.dirname(published)).filter(
        (entry) => !entry.endsWith(".json"),
      );
      assert.deepEqual(residue, []);
    }),
  );

  it.effect("names the clear command for the same home when no theme is given", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();

      const failure = yield* runCli(["theme", "set", "  ", "--base-dir", baseDir]).pipe(
        Effect.flip,
      );

      const { command } = yield* resolveHostCliCommand("theme clear", ["--base-dir", baseDir]);
      assert.include(String(failure), `run \`${command}\` to remove the theme`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prints an unknown theme id as a plain message", () =>
    Effect.gen(function* () {
      yield* runCliWith(["theme", "set", "nightfal", "--base-dir", makeBaseDir()], {
        version: "0.0.0",
      }).pipe(Effect.flip);

      assert.include(
        (yield* TestConsole.errorLines).join("\n"),
        'No theme named "nightfal". Available: ',
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          FetchHttpClient.layer,
          TestConsole.layer,
        ),
      ),
    ),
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

  it.effect("rejects a theme whose CSS loads remote files and sets nothing", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const themeFile = NodePath.join(baseDir, "remote-css.json");
      NodeFS.writeFileSync(
        themeFile,
        `${JSON.stringify({
          name: "Remote CSS",
          appearance: "dark",
          canvas: "#1a1b26",
          accent: "#7aa2f7",
          css: '@import url("https://example.com/theme.css");',
        })}\n`,
      );

      const failure = yield* runCli(["theme", "set", themeFile, "--base-dir", baseDir]).pipe(
        Effect.flip,
      );

      assert.include(
        String(failure),
        'Theme "remote-css" has CSS that loads files. Remove @import, image-set(), and url() that is not data: or #id.',
      );
      assert.equal(NodeFS.existsSync(NodePath.join(baseDir, "userdata", "themes")), false);
      assert.equal(NodeFS.existsSync(settingsPathFor(baseDir)), false);
    }),
  );

  it.effect("keeps an update that lands while the new settings are being written", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = makeBaseDir();
      writeSettings(baseDir, { existing: true });
      let interrupted = false;
      const racingFs = FileSystem.FileSystem.of({
        ...fs,
        makeTempDirectory: (options) =>
          Effect.suspend(() => {
            if (!interrupted) {
              interrupted = true;
              writeSettings(baseDir, { existing: true, environmentName: "Alpha" });
            }
            return fs.makeTempDirectory(options);
          }),
      });

      yield* updateSettingsFile(settingsPathFor(baseDir), (settings) => ({
        ...settings,
        defaultTheme: "ocean",
      })).pipe(Effect.provideService(FileSystem.FileSystem, racingFs));

      assert.deepEqual(readSettings(baseDir), {
        existing: true,
        environmentName: "Alpha",
        defaultTheme: "ocean",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("holds one lock through the rename for every path to the same settings file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = makeBaseDir();
      writeSettings(baseDir, { existing: true });
      const settingsPath = settingsPathFor(baseDir);
      const lockfilePath = NodePath.join(baseDir, "userdata", ".settings.json.lock");
      const linkedDir = NodePath.join(baseDir, "linked");
      NodeFS.symlinkSync(
        NodePath.dirname(settingsPath),
        linkedDir,
        windowsHost ? "junction" : "dir",
      );
      const heldAtRename: boolean[] = [];
      const observedFs = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          Effect.promise(() => check(settingsPath, { realpath: false, lockfilePath })).pipe(
            Effect.tap((held) => Effect.sync(() => heldAtRename.push(held))),
            Effect.andThen(fs.rename(from, to)),
          ),
      });

      for (const path of [settingsPath, NodePath.join(linkedDir, "settings.json")]) {
        yield* updateSettingsFile(path, (settings) => settings).pipe(
          Effect.provideService(FileSystem.FileSystem, observedFs),
        );
        assert.isFalse(NodeFS.existsSync(lockfilePath));
      }
      assert.deepEqual(heldAtRename, [true, true]);
    }).pipe(Effect.provide(NodeServices.layer)),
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
