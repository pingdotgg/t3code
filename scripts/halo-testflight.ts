#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class TestFlightPreflightError extends Schema.TaggedError<
  TestFlightPreflightError,
  { readonly brand: unique symbol }
>()("TestFlightPreflightError", { message: Schema.String }) {}

const bundles = {
  "Halo.app": "com.columbuslabs.halo",
  "Halo.app/PlugIns/ExpoWidgetsTarget.appex": "com.columbuslabs.halo.widgets",
  "Halo.app/PlugIns/expo-sharing-extension.appex": "com.columbuslabs.halo.sharing",
} as const;

const requirePlistValue = Effect.fn("requirePlistValue")(function* (
  plist: string,
  key: string,
  expected: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const actual = yield* spawner.string(
    ChildProcess.make("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist]),
  );
  if (actual.trim() !== expected) {
    return yield* new TestFlightPreflightError({
      message: `${plist} has ${key}=${actual.trim()}, expected ${expected}.`,
    });
  }
});

const command = Command.make(
  "halo-testflight",
  {
    archive: Flag.String("archive"),
    version: Flag.String("app-version").pipe(
      Flag.withSchema(Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/))),
    ),
    build: Flag.String("build").pipe(
      Flag.withSchema(Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/))),
    ),
    exportOptions: Flag.String("export-options"),
    exportPath: Flag.String("export-path"),
    verifyOnly: Flag.Boolean("verify-only").pipe(Flag.withDefault(false)),
  },
  Effect.fn("haloTestFlight")(function* (options) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const archiveInfo = path.join(options.archive, "Info.plist");
    const appDir = path.join(options.archive, "Products", "Applications");
    yield* requirePlistValue(archiveInfo, "ApplicationProperties.CFBundleVersion", options.build);
    yield* requirePlistValue(
      archiveInfo,
      "ApplicationProperties.CFBundleShortVersionString",
      options.version,
    );
    for (const [relativePath, bundleId] of Object.entries(bundles)) {
      const plist = path.join(appDir, relativePath, "Info.plist");
      yield* requirePlistValue(plist, "CFBundleIdentifier", bundleId);
      yield* requirePlistValue(plist, "CFBundleShortVersionString", options.version);
      yield* requirePlistValue(plist, "CFBundleVersion", options.build);
    }
    yield* requirePlistValue(options.exportOptions, "method", "app-store-connect");
    yield* requirePlistValue(options.exportOptions, "destination", "upload");
    yield* requirePlistValue(options.exportOptions, "teamID", "78PXX669LQ");
    yield* requirePlistValue(options.exportOptions, "testFlightInternalTestingOnly", "true");
    yield* requirePlistValue(options.exportOptions, "manageAppVersionAndBuildNumber", "false");
    const signatureStatus = yield* spawner.exitCode(
      ChildProcess.make(
        "/usr/bin/codesign",
        ["--verify", "--deep", "--strict", path.join(appDir, "Halo.app")],
        { stderr: "inherit" },
      ),
    );
    if (signatureStatus !== 0) {
      return yield* new TestFlightPreflightError({
        message: "The Halo archive's signature failed verification.",
      });
    }
    yield* Console.log(`Verified signed Halo archive ${options.version} (${options.build}).`);
    if (options.verifyOnly) {
      return;
    }

    const keyPath = yield* Config.String("HALO_ASC_KEY_PATH");
    const keyId = yield* Config.String("HALO_ASC_KEY_ID");
    const issuerId = yield* Config.String("HALO_ASC_ISSUER_ID");
    const child = yield* spawner.spawn(
      ChildProcess.make(
        "/usr/bin/xcodebuild",
        [
          "-exportArchive",
          "-archivePath",
          options.archive,
          "-exportPath",
          options.exportPath,
          "-exportOptionsPlist",
          options.exportOptions,
          "-authenticationKeyPath",
          keyPath,
          "-authenticationKeyID",
          keyId,
          "-authenticationKeyIssuerID",
          issuerId,
        ],
        {
          env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
          stdout: "inherit",
          stderr: "inherit",
        },
      ),
    );
    const status = yield* child.exitCode;
    if (status !== 0) {
      return yield* new TestFlightPreflightError({
        message: `Xcode TestFlight upload exited with status ${status}.`,
      });
    }
  }, Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
