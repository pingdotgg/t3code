#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { verifyHaloExportOptions, verifyHaloSignedBundles } from "./halo-testflight-archive.ts";

class TestFlightPreflightError extends Schema.TaggedError<
  TestFlightPreflightError,
  { readonly brand: unique symbol }
>()("TestFlightPreflightError", { message: Schema.String }) {}

interface ArchiveOptions {
  readonly archive: string;
  readonly version: string;
  readonly build: string;
  readonly exportOptions: string;
}

export const verifyHaloArchive = Effect.fn("haloTestFlight.verifyArchive")(function* (
  options: ArchiveOptions,
) {
  yield* verifyHaloExportOptions(options.exportOptions);
  const signed = yield* verifyHaloSignedBundles(options.archive, options);
  yield* Console.log(`Verified signed Halo archive ${options.version} (${options.build}).`);
  return signed;
});

export const readHaloUploadId = Effect.fn("haloTestFlight.readUploadId")(function* (log: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = yield* fs.readFileString(log).pipe(Effect.orElseSucceed(() => ""));
  const bundle = /Created bundle at path "([^"\r\n]+\.xcdistributionlogs)"/.exec(output)?.[1];
  if (!bundle) return;
  const delivery = yield* fs
    .readFileString(path.join(bundle, "ContentDelivery.log"))
    .pipe(Effect.orElseSucceed(() => ""));
  const ids = new Set(
    Array.from(delivery.matchAll(/Received buildUploads ID: ([a-f0-9-]{36})\b/gi), (match) =>
      match[1]!.toLowerCase(),
    ),
  );
  if (ids.size === 1) return ids.values().next().value;
});

const UPLOAD_HOST_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "DEVELOPER_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

const readUploadEnv = Effect.forEach(UPLOAD_HOST_KEYS, (key) =>
  Config.option(Config.String(key)).pipe(
    Effect.map((value) => [key, Option.getOrUndefined(value)] as const),
  ),
).pipe(
  Effect.map((entries) => {
    const host = Object.fromEntries(entries.filter(([, value]) => value !== undefined));
    // Apple's /usr/bin/rsync starts its helper from PATH, and Homebrew's rsync rejects its flags.
    const path = ["/usr/bin", ...(host.PATH ?? "/bin:/usr/sbin:/sbin").split(":")]
      .filter((entry, index, all) => entry && all.indexOf(entry) === index)
      .join(":");
    return { ...host, PATH: path };
  }),
);

export const uploadHaloArchive = Effect.fn("haloTestFlight.uploadArchive")(function* (
  options: ArchiveOptions & { readonly exportPath: string; readonly log?: string },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const keyPath = yield* Config.String("HALO_ASC_KEY_PATH");
  const keyId = yield* Config.String("HALO_ASC_KEY_ID");
  const issuerId = yield* Config.String("HALO_ASC_ISSUER_ID");
  const env = yield* readUploadEnv;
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
        env,
        stdout: options.log ? "pipe" : "inherit",
        stderr: options.log ? "pipe" : "inherit",
      },
    ),
  );
  if (options.log) {
    const fs = yield* FileSystem.FileSystem;
    yield* Stream.run(child.all, fs.sink(options.log));
    const output = yield* fs.readFileString(options.log);
    const warnings = output.split("\n").filter((line) => line.includes("Upload Symbols Failed"));
    if (warnings.length > 0) {
      yield* Console.warn(
        `Apple reported ${warnings.length} debug symbol warnings. See ${options.log}.`,
      );
    }
  }
  const status = yield* child.exitCode;
  if (status !== 0) {
    return yield* new TestFlightPreflightError({
      message: `Xcode TestFlight upload exited with status ${status}.${options.log ? ` See ${options.log}.` : ""}`,
    });
  }
}, Effect.scoped);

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
    yield* verifyHaloArchive(options);
    if (!options.verifyOnly) yield* uploadHaloArchive(options);
  }, Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
