// oxlint-disable effecttsgo/node-builtin-import -- isolated temp directory tests for MigrationService
import * as NodeFS from "node:fs";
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
  } as unknown as ServerConfig["Service"]);
  const hostLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.HomeDirectory, homeDir),
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(HostProcess.Platform, "linux"),
  );
  return MigrationService.layer.pipe(Layer.provide(Layer.merge(configLayer, hostLayer)));
}

describe("MigrationService", () => {
  it.effect("migrates to AK Code and migrates back to T3 Code while preserving service.env", () =>
    Effect.gen(function* () {
      const tmpHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-migrate-test-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(tmpHome, { recursive: true, force: true })),
      );
      const baseDir = NodePath.join(tmpHome, ".t3");
      const stateDir = NodePath.join(baseDir, "userdata");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(baseDir, "service.env"), "T3CODE_PORT=3773\n", "utf8");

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
      assert.include(result.envAfterAk, "T3CODE_DISABLE_AUTO_UPDATE=true");
      assert.include(result.envAfterAk, "T3CODE_BRAND=akcode");
      assert.strictEqual(result.backToT3.activeTrack, "t3code");
      assert.strictEqual(result.envAfterBack, "T3CODE_PORT=3773\n");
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
});
