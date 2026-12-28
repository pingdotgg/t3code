// oxlint-disable effecttsgo/node-builtin-import -- isolated temp directory tests for MigrationService
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readSavedDataDirPointer } from "@t3tools/shared/dataDirPointer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import * as MigrationService from "./MigrationService.ts";

function makeTestLayer(homeDir: string, baseDir: string) {
  const stateDir = NodePath.join(baseDir, "userdata");
  const configLayer = Layer.succeed(ServerConfig, {
    baseDir,
    stateDir,
    dbPath: NodePath.join(stateDir, "statev2.sqlite"),
  } as unknown as ServerConfig["Service"]);
  const hostLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.HomeDirectory, homeDir),
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Architecture, "x64"),
  );
  return MigrationService.layer.pipe(Layer.provide(Layer.merge(configLayer, hostLayer)));
}

describe("MigrationService", () => {
  it.effect("refuses an incompatible return before changing the service or the saved track", () =>
    Effect.gen(function* () {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ak-track-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
      );
      const base = NodePath.join(home, ".t3");
      NodeFS.mkdirSync(NodePath.join(base, "userdata"), { recursive: true });
      const db = new NodeSqlite.DatabaseSync(NodePath.join(base, "userdata", "statev2.sqlite"));
      try {
        db.exec(
          "CREATE TABLE effect_sql_migrations(migration_id INTEGER, name TEXT); INSERT INTO effect_sql_migrations VALUES (195, 'LaunchNotices')",
        );
      } finally {
        db.close();
      }
      yield* Effect.gen(function* () {
        const svc = yield* MigrationService.MigrationService;
        yield* svc.migrateTrack({ track: "akcode" });
        const error = yield* Effect.flip(svc.migrateTrack({ track: "t3code" }));
        assert.include(error.detail, "195_LaunchNotices");
        assert.strictEqual((yield* svc.getStatus).activeTrack, "akcode");
        assert.include(
          NodeFS.readFileSync(NodePath.join(base, "service.env"), "utf8"),
          "T3CODE_BRAND=akcode",
        );
      }).pipe(Effect.provide(makeTestLayer(home, base)));
    }),
  );

  it.effect("migrates to AK Code and migrates back to T3 Code while preserving service.env", () =>
    Effect.gen(function* () {
      const tmpHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-migrate-test-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(tmpHome, { recursive: true, force: true })),
      );
      const baseDir = NodePath.join(tmpHome, ".t3");
      const stateDir = NodePath.join(baseDir, "userdata");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(baseDir, "service.env"),
        "T3CODE_PORT=3773\nT3CODE_DISABLE_AUTO_UPDATE=true\n",
        "utf8",
      );

      const layer = makeTestLayer(tmpHome, baseDir);
      const result = yield* Effect.gen(function* () {
        const svc = yield* MigrationService.MigrationService;
        const initial = yield* svc.getStatus;
        const toAk = yield* svc.migrateTrack({ track: "akcode" });
        const envAfterAk = NodeFS.readFileSync(NodePath.join(baseDir, "service.env"), "utf8");
        const backToT3 = yield* svc.migrateTrack({ track: "t3code" });
        const envAfterBack = NodeFS.readFileSync(NodePath.join(baseDir, "service.env"), "utf8");
        return { initial, toAk, envAfterAk, backToT3, envAfterBack };
      }).pipe(Effect.provide(layer));

      assert.strictEqual(result.initial.activeTrack, "t3code");
      assert.strictEqual(result.toAk.activeTrack, "akcode");
      assert.include(result.envAfterAk, "T3CODE_PORT=3773");
      assert.notInclude(result.envAfterAk, "T3CODE_DISABLE_AUTO_UPDATE");
      assert.include(result.envAfterAk, "T3CODE_BRAND=akcode");
      assert.strictEqual(result.backToT3.activeTrack, "t3code");
      assert.strictEqual(
        result.envAfterBack,
        "T3CODE_PORT=3773\nT3CODE_DISABLE_AUTO_UPDATE=true\n",
      );
    }),
  );

  it.effect(
    "preserves clean rollback after repeated AK Code migrations and removes duplicate disable flags",
    () =>
      Effect.gen(function* () {
        const tmpHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-migrate-repeat-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tmpHome, { recursive: true, force: true })),
        );
        const baseDir = NodePath.join(tmpHome, ".t3");
        NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });

        const layer = makeTestLayer(tmpHome, baseDir);
        const result = yield* Effect.gen(function* () {
          const svc = yield* MigrationService.MigrationService;
          yield* svc.migrateTrack({ track: "akcode" });
          NodeFS.appendFileSync(
            NodePath.join(baseDir, "service.env"),
            "T3CODE_DISABLE_AUTO_UPDATE=true\nT3CODE_DISABLE_AUTO_UPDATE=true\n",
            "utf8",
          );
          yield* svc.migrateTrack({ track: "akcode" });
          const envAfterSecond = NodeFS.readFileSync(NodePath.join(baseDir, "service.env"), "utf8");
          yield* svc.migrateTrack({ track: "t3code" });
          const envAfterRollback = NodeFS.readFileSync(
            NodePath.join(baseDir, "service.env"),
            "utf8",
          );
          return { envAfterSecond, envAfterRollback };
        }).pipe(Effect.provide(layer));

        assert.notInclude(result.envAfterSecond, "T3CODE_DISABLE_AUTO_UPDATE");
        assert.notInclude(result.envAfterRollback, "T3CODE_BRAND=akcode");
      }),
  );

  it.effect(
    "creates a missing destination folder, copies userdata, saves pointer, and resets cleanly",
    () =>
      Effect.gen(function* () {
        const tmpHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-movedata-test-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tmpHome, { recursive: true, force: true })),
        );
        const baseDir = NodePath.join(tmpHome, ".t3");
        const stateDir = NodePath.join(baseDir, "userdata");
        NodeFS.mkdirSync(stateDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(stateDir, "settings.json"), '{"hello":true}\n', "utf8");
        NodeFS.writeFileSync(NodePath.join(stateDir, "statev2.sqlite"), "fake-db", "utf8");

        const destDir = NodePath.join(tmpHome, "second-drive", "akcode-home");
        const layer = makeTestLayer(tmpHome, baseDir);

        const moved = yield* Effect.gen(function* () {
          const svc = yield* MigrationService.MigrationService;
          return yield* svc.moveDataDirectory({ targetBaseDir: destDir });
        }).pipe(Effect.provide(layer));

        assert.strictEqual(moved.createdDirectory, true);
        assert.isAtLeast(moved.copiedEntries, 2);
        assert.strictEqual(moved.restartRequired, true);
        assert.strictEqual(readSavedDataDirPointer(tmpHome), destDir);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(destDir, "userdata", "settings.json"), "utf8"),
          '{"hello":true}\n',
        );

        const reset = yield* Effect.gen(function* () {
          const svc = yield* MigrationService.MigrationService;
          return yield* svc.moveDataDirectory({ resetToDefault: true });
        }).pipe(Effect.provide(layer));
        assert.isNull(readSavedDataDirPointer(tmpHome));
        assert.strictEqual(reset.destinationBaseDir, baseDir);
      }),
  );

  it.effect("installs and removes Linux AppImage GNOME desktop launcher cleanly", () =>
    Effect.gen(function* () {
      const tmpHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-gnome-test-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(tmpHome, { recursive: true, force: true })),
      );
      const baseDir = NodePath.join(tmpHome, ".t3");
      const fakeAppImage = NodePath.join(tmpHome, "Downloads", "AK-Code-0.1.18-fork.2.AppImage");
      NodeFS.mkdirSync(NodePath.dirname(fakeAppImage), { recursive: true });
      NodeFS.writeFileSync(fakeAppImage, "#!/bin/sh\necho akcode\n", { mode: 0o755 });

      const layer = makeTestLayer(tmpHome, baseDir);
      const installed = yield* Effect.gen(function* () {
        const svc = yield* MigrationService.MigrationService;
        return yield* svc.installLinuxDesktopLauncher({
          action: "install",
          appImagePath: fakeAppImage,
        });
      }).pipe(Effect.provide(layer));

      assert.strictEqual(installed.installed, true);
      assert.isTrue(NodeFS.existsSync(installed.desktopEntryPath));
      assert.isTrue(
        installed.installedAppImagePath !== null &&
          NodeFS.existsSync(installed.installedAppImagePath),
      );
      const desktopText = NodeFS.readFileSync(installed.desktopEntryPath, "utf8");
      assert.include(desktopText, "Name=AK Code");
      assert.include(desktopText, "AK-Code.AppImage");

      const removed = yield* Effect.gen(function* () {
        const svc = yield* MigrationService.MigrationService;
        return yield* svc.installLinuxDesktopLauncher({ action: "uninstall" });
      }).pipe(Effect.provide(layer));

      assert.strictEqual(removed.installed, false);
      assert.isFalse(NodeFS.existsSync(installed.desktopEntryPath));
    }),
  );

  it.effect("installs and cleanly removes akcode-progress shell profile blocks", () =>
    Effect.gen(function* () {
      const tmpHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-shell-prog-test-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(tmpHome, { recursive: true, force: true })),
      );
      const baseDir = NodePath.join(tmpHome, ".t3");
      const bashrc = NodePath.join(tmpHome, ".bashrc");
      const zshrc = NodePath.join(tmpHome, ".zshrc");
      NodeFS.writeFileSync(bashrc, "export EXISTING_VAR=1\n", "utf8");
      NodeFS.writeFileSync(zshrc, "export ZSH_KEEP=1\n", "utf8");

      const layer = makeTestLayer(tmpHome, baseDir);
      const installed = yield* Effect.gen(function* () {
        const svc = yield* MigrationService.MigrationService;
        return yield* svc.configureShellProgress({ action: "install" });
      }).pipe(Effect.provide(layer));

      assert.strictEqual(installed.installed, true);
      assert.strictEqual(installed.status.shellProgressInstalled, true);
      assert.include(NodeFS.readFileSync(bashrc, "utf8"), "AKCODE_PROGRESS");
      assert.include(NodeFS.readFileSync(zshrc, "utf8"), "AKCODE_PROGRESS");

      const removed = yield* Effect.gen(function* () {
        const svc = yield* MigrationService.MigrationService;
        return yield* svc.configureShellProgress({ action: "uninstall" });
      }).pipe(Effect.provide(layer));

      assert.strictEqual(removed.installed, false);
      assert.strictEqual(removed.status.shellProgressInstalled, false);
      assert.strictEqual(NodeFS.readFileSync(bashrc, "utf8"), "export EXISTING_VAR=1\n");
      assert.strictEqual(NodeFS.readFileSync(zshrc, "utf8"), "export ZSH_KEEP=1\n");
    }),
  );
});
