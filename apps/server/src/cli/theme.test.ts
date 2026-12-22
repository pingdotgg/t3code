// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import { updateSettingsFile } from "./theme.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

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

const makeRenameGate = (fs: FileSystem.FileSystem, targetFileName: string) =>
  Effect.gen(function* () {
    let renames = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let competitorArrived = false;
    const firstAtRename = yield* Deferred.make<void>();
    const competitorAtRename = yield* Deferred.make<void>();
    const firstInFlight = yield* Deferred.make<void>();
    // Holds the first writer between its staleness check and its rename, so the second writer
    // can reach the same point. With the lock, the second cannot, and the hold times out.
    const gatedFs = FileSystem.FileSystem.of({
      ...fs,
      rename: (from, to) => {
        if (NodePath.basename(to) !== targetFileName) return fs.rename(from, to);
        renames += 1;
        const position = renames;
        return Effect.gen(function* () {
          if (position === 1) {
            yield* Deferred.succeed(firstAtRename, undefined);
            competitorArrived = Option.isSome(
              yield* Deferred.await(competitorAtRename).pipe(Effect.timeoutOption("500 millis")),
            );
          } else {
            yield* Deferred.succeed(competitorAtRename, undefined);
            yield* Deferred.await(firstInFlight);
          }
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          yield* Deferred.succeed(firstInFlight, undefined);
          return yield* fs.rename(from, to).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                inFlight -= 1;
              }),
            ),
          );
        });
      },
    });
    return {
      gatedFs,
      firstAtRename,
      stats: () => ({ maxInFlight, competitorArrived }),
    };
  });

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

  // A second CLI process used to pass the write-before check from the same old file and then
  // rename its own copy over the first, so both reported success while one update vanished.
  it.live("keeps both settings when two writers race, and releases the lock on failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = makeBaseDir();
      writeSettings(baseDir, { existing: true });
      const settingsPath = settingsPathFor(baseDir);
      const lockPath = NodePath.join(NodePath.dirname(settingsPath), ".settings.json.lock");
      const { gatedFs, firstAtRename, stats } = yield* makeRenameGate(fs, "settings.json");
      const update = (key: string, value: string) =>
        updateSettingsFile(settingsPath, (settings) => ({ ...settings, [key]: value })).pipe(
          Effect.provideService(FileSystem.FileSystem, gatedFs),
        );

      const first = yield* Effect.forkChild(update("environmentName", "Alpha"));
      yield* Deferred.await(firstAtRename);
      const second = yield* Effect.forkChild(update("defaultTheme", "ocean"));
      yield* Fiber.join(first);
      yield* Fiber.join(second);

      assert.deepEqual(readSettings(baseDir), {
        existing: true,
        environmentName: "Alpha",
        defaultTheme: "ocean",
      });
      assert.deepEqual(stats(), { maxInFlight: 1, competitorArrived: false });
      assert.isFalse(NodeFS.existsSync(lockPath));

      NodeFS.writeFileSync(settingsPath, "{ not json\n");
      const failure = yield* updateSettingsFile(settingsPath, (settings) => settings).pipe(
        Effect.provideService(FileSystem.FileSystem, gatedFs),
        Effect.flip,
      );
      assert.include(String(failure), "is not a JSON object");
      assert.isFalse(NodeFS.existsSync(lockPath));

      NodeFS.writeFileSync(settingsPath, `${JSON.stringify({ existing: true })}\n`);
      yield* update("environmentName", "Beta");
      assert.equal(readSettings(baseDir).environmentName, "Beta");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("serializes concurrent writes through linked directories sharing one settings file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = makeBaseDir();
      const realDir = NodePath.join(baseDir, "real");
      const linkDirA = NodePath.join(baseDir, "alias-a");
      const linkDirB = NodePath.join(baseDir, "alias-b");
      NodeFS.mkdirSync(realDir, { recursive: true });
      const targetPath = NodePath.join(realDir, "settings.json");
      NodeFS.writeFileSync(targetPath, `${JSON.stringify({ existing: true })}\n`);
      const dirLinkType = windowsHost ? "junction" : "dir";
      NodeFS.symlinkSync(realDir, linkDirA, dirLinkType);
      NodeFS.symlinkSync(realDir, linkDirB, dirLinkType);
      const lockPath = NodePath.join(realDir, ".settings.json.lock");
      const { gatedFs, firstAtRename, stats } = yield* makeRenameGate(fs, "settings.json");

      const first = yield* Effect.forkChild(
        updateSettingsFile(NodePath.join(linkDirA, "settings.json"), (settings) => ({
          ...settings,
          environmentName: "Alpha",
        })).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs)),
      );
      yield* Deferred.await(firstAtRename);
      const second = yield* Effect.forkChild(
        updateSettingsFile(NodePath.join(linkDirB, "settings.json"), (settings) => ({
          ...settings,
          defaultTheme: "ocean",
        })).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs)),
      );
      yield* Fiber.join(first);
      yield* Fiber.join(second);

      assert.deepEqual(JSON.parse(NodeFS.readFileSync(targetPath, "utf8")), {
        existing: true,
        environmentName: "Alpha",
        defaultTheme: "ocean",
      });
      assert.deepEqual(stats(), { maxInFlight: 1, competitorArrived: false });
      assert.isFalse(NodeFS.existsSync(lockPath));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(!symlinksSupported)(
    "serializes concurrent writes through file symlinks sharing one target",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = makeBaseDir();
        const sharedDir = NodePath.join(baseDir, "shared");
        const linkDirA = NodePath.join(baseDir, "link-a");
        const linkDirB = NodePath.join(baseDir, "link-b");
        NodeFS.mkdirSync(sharedDir, { recursive: true });
        NodeFS.mkdirSync(linkDirA, { recursive: true });
        NodeFS.mkdirSync(linkDirB, { recursive: true });
        const targetPath = NodePath.join(sharedDir, "my-settings.json");
        NodeFS.writeFileSync(targetPath, `${JSON.stringify({ existing: true })}\n`);
        const linkA = NodePath.join(linkDirA, "settings.json");
        const linkB = NodePath.join(linkDirB, "settings.json");
        NodeFS.symlinkSync(targetPath, linkA);
        NodeFS.symlinkSync(targetPath, linkB);
        const lockPath = NodePath.join(sharedDir, ".my-settings.json.lock");
        const { gatedFs, firstAtRename, stats } = yield* makeRenameGate(fs, "my-settings.json");

        const first = yield* Effect.forkChild(
          updateSettingsFile(linkA, (settings) => ({
            ...settings,
            environmentName: "Alpha",
          })).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs)),
        );
        yield* Deferred.await(firstAtRename);
        const second = yield* Effect.forkChild(
          updateSettingsFile(linkB, (settings) => ({
            ...settings,
            defaultTheme: "ocean",
          })).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs)),
        );
        yield* Fiber.join(first);
        yield* Fiber.join(second);

        assert.deepEqual(JSON.parse(NodeFS.readFileSync(targetPath, "utf8")), {
          existing: true,
          environmentName: "Alpha",
          defaultTheme: "ocean",
        });
        assert.deepEqual(stats(), { maxInFlight: 1, competitorArrived: false });
        assert.isTrue(NodeFS.lstatSync(linkA).isSymbolicLink());
        assert.isTrue(NodeFS.lstatSync(linkB).isSymbolicLink());
        assert.isFalse(NodeFS.existsSync(lockPath));
        assert.isFalse(NodeFS.existsSync(NodePath.join(linkDirA, ".settings.json.lock")));
        assert.isFalse(NodeFS.existsSync(NodePath.join(linkDirB, ".settings.json.lock")));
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
