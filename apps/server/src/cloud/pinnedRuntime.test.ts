// @effect-diagnostics nodeBuiltinImport:off - node:path.win32 stands in for a Windows host in one test.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as NodePath from "node:path";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@l3tools/shared/HostProcess";

import * as ProcessRunner from "../processRunner.ts";
import {
  findPosixLauncher,
  isVersionExecutable,
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  pinnedRuntimeCommand,
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  PINNED_RUNTIME_PROVENANCE_FILE,
  type PinnedRuntimeProgress,
  posixLauncherScript,
  prunePinnedRuntimes,
  resolveLauncherPath,
} from "./pinnedRuntime.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

const version = "1.2.3";
const archiveName = `l3-${version}-linux-x64.tar.gz`;
const archiveBytes = new TextEncoder().encode("not really a tarball");
const archiveHex = (bytes: Uint8Array) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    ),
  );
const validChecksums = archiveHex(archiveBytes).pipe(
  Effect.map((hex) => `${hex}  ${archiveName}\n`),
);
const releaseHttpClient = (checksums: string, requests: string[] = []) =>
  HttpClient.make((request) => {
    requests.push(request.url);
    const body = new URL(request.url).pathname.endsWith("/SHA256SUMS") ? checksums : archiveBytes;
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
  });
const releaseUrl = (fileName: string) =>
  `https://github.com/luinbytes/l3code/releases/download/v${version}/${fileName}`;
const extractingRunner = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  commands: string[] = [],
  archive: {
    readonly members?: ReadonlyArray<string>;
    /** `tar -tvf` lines; by default each member as a directory or a regular file. */
    readonly verbose?: ReadonlyArray<string>;
    readonly extract?: (stagingDir: string) => Effect.Effect<void, PlatformError.PlatformError>;
  } = {},
) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        commands.push(`${input.command} ${input.args[0]}`);
        const listing = input.args[0] === "-tf" || input.args[0] === "-tvf";
        const stagingDir = input.args[input.args.indexOf("-C") + 1];
        if (input.command !== "tar" || (!listing && stagingDir === undefined)) {
          return yield* Effect.die(`unexpected command ${input.command}`);
        }
        if (!listing && stagingDir !== undefined) {
          yield* (
            archive.extract ??
            ((dir: string) =>
              fs
                .writeFileString(path.join(dir, "l3"), "#!/bin/sh\n")
                .pipe(Effect.andThen(fs.chmod(path.join(dir, "l3"), 0o755))))
          )(stagingDir).pipe(Effect.orDie);
        }
        const members = archive.members ?? [
          `l3-${version}-linux-x64/`,
          `l3-${version}-linux-x64/l3`,
        ];
        const lines =
          input.args[0] === "-tvf"
            ? (archive.verbose ??
              members.map(
                (member) =>
                  `${member.endsWith("/") ? "drwxr-xr-x" : "-rwxr-xr-x"}  0 l3 l3  0 Jan  1 00:00 ${member}`,
              ))
            : members;
        return {
          stdout: listing ? lines.map((line) => `${line}\n`).join("") : "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

it.layer(NodeServices.layer)("ensurePinnedRuntimeInstalled", (it) => {
  it.effect("installs the verified release archive as the runtime executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-archive-" });
      const requests: string[] = [];
      const commands: string[] = [];
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        runner: extractingRunner(fs, path, commands),
        validate: (staging) =>
          fs.exists(staging.entryPath).pipe(
            Effect.flatMap((exists) => (exists ? Effect.void : Effect.die("missing runtime"))),
            Effect.orDie,
          ),
      });
      assert.equal(paths.entryPath, path.join(paths.versionDir, "l3"));
      assert.deepEqual(pinnedRuntimeCommand(paths), { command: paths.entryPath, args: [] });
      assert.deepEqual(requests, [releaseUrl("SHA256SUMS"), releaseUrl(archiveName)]);
      assert.deepEqual(commands, ["tar -tf", "tar -tvf", "tar -xf"]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.deepEqual(
        JSON.parse(
          yield* fs.readFileString(path.join(paths.versionDir, PINNED_RUNTIME_PROVENANCE_FILE)),
        ),
        { url: releaseUrl(archiveName), sha256: yield* archiveHex(archiveBytes) },
      );
      assert.isFalse(yield* fs.exists(path.join(paths.versionDir, "l3-runtime-archive")));
    }),
  );

  it.effect("cleans up an interrupted download without reporting verification or extraction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-progress-failed-" });
      const checksums = yield* validChecksums;
      const progress: PinnedRuntimeProgress[] = [];
      let cancelled = false;
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/SHA256SUMS")
              ? new Response(checksums)
              : new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(archiveBytes.slice(0, 4));
                    },
                    cancel() {
                      cancelled = true;
                    },
                  }),
                ),
          ),
        ),
      );
      const firstChunk = yield* Deferred.make<void>();
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: client,
        runner: extractingRunner(fs, path),
        validate: () => Effect.die("must not validate an interrupted archive"),
        onProgress: (event) => {
          progress.push(event);
          if (event.stage === "download" && event.received === 4)
            Deferred.doneUnsafe(firstChunk, Effect.void);
        },
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(firstChunk);
      // Nothing is staged mid-download, so an age-based prune elsewhere cannot remove it.
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
      yield* Fiber.interrupt(install);
      assert.deepEqual(progress.at(-1), { stage: "download", received: 4, total: undefined });
      assert.isTrue(progress.every((event) => event.stage === "download"));
      assert.isTrue(cancelled);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("reports a release that lists an archive it does not serve as unpublished", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-archive-missing-" });
      const checksums = yield* validChecksums;
      const failsWith = (status: number) =>
        ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/SHA256SUMS")
                  ? new Response(checksums)
                  : new Response("", { status }),
              ),
            ),
          ),
          runner: extractingRunner(fs, path),
          validate: () => Effect.die("must not validate a missing archive"),
        }).pipe(Effect.flip);
      assert.isTrue(isUnpublishedRelease(yield* failsWith(404)));
      assert.isFalse(isUnpublishedRelease(yield* failsWith(403)));
    }),
  );

  it.effect("retries a release download that GitHub answers with a gateway timeout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-retry-" });
      const checksums = yield* validChecksums;
      const requests: string[] = [];
      const gatewayTimeoutServed = yield* Deferred.make<void>();
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          requests.push(request.url);
          const isChecksums = request.url.endsWith("/SHA256SUMS");
          if (requests.length === 1) {
            Deferred.doneUnsafe(gatewayTimeoutServed, Effect.void);
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("", { status: 504 })),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(isChecksums ? checksums : archiveBytes),
            ),
          );
        }),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(gatewayTimeoutServed);
      yield* TestClock.adjust(Duration.seconds(2));
      const paths = yield* Fiber.join(install);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.equal(requests.filter((url) => url.endsWith("/SHA256SUMS")).length, 2);
    }),
  );

  it.effect.each([
    { name: "body fails after the host answered", first: "body fails", honorsRange: true },
    {
      name: "body stalls and its resume ends early",
      first: "body stalls",
      honorsRange: true,
      shortResume: true,
    },
    { name: "body stalls on a host that ignores Range", first: "body stalls", honorsRange: false },
    { name: "response headers stall", first: "headers stall", honorsRange: true },
    {
      name: "whole body arrives and then stalls",
      first: "body stalls",
      honorsRange: true,
      wholeArchive: true,
    },
  ] as const)("resumes a release archive download when its $name", (row) =>
    Effect.gen(function* () {
      const { first, honorsRange } = row;
      const shortResume = "shortResume" in row;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-retry-body-" });
      const checksums = yield* validChecksums;
      const ranges: Array<string | undefined> = [];
      const checksumRanges: Array<string | undefined> = [];
      const progress: PinnedRuntimeProgress[] = [];
      const checksumsRequested = yield* Deferred.make<void>();
      const archiveRequested = yield* Deferred.make<void>();
      const shortResumeRequested = yield* Deferred.make<void>();
      const total = archiveBytes.length;
      const heldBytes = "wholeArchive" in row ? archiveBytes : archiveBytes.slice(0, 4);
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          if (request.url.endsWith("/SHA256SUMS")) {
            checksumRanges.push(request.headers["range"]);
            const response = HttpClientResponse.fromWeb(request, new Response(checksums));
            if (checksumRanges.length > 1) return Effect.succeed(response);
            Deferred.doneUnsafe(checksumsRequested, Effect.void);
            // The checksums fail once after a prefix, which their retry must not resume from.
            const failingBody = Stream.concat(
              Stream.make(new TextEncoder().encode(checksums).slice(0, 8)),
              Stream.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.DecodeError({ request, response }),
                }),
              ),
            );
            return Effect.sleep("1 second").pipe(
              Effect.as<HttpClientResponse.HttpClientResponse>(
                Object.create(response, { stream: { value: failingBody } }),
              ),
            );
          }
          const range = request.headers["range"];
          ranges.push(range);
          if (ranges.length > 1) {
            const start = honorsRange ? Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0) : 0;
            // A short resume stops one byte early; the next retry asks for that byte.
            const end = shortResume && ranges.length === 2 ? total - 1 : total;
            const response = HttpClientResponse.fromWeb(
              request,
              start >= total
                ? new Response("", {
                    status: 416,
                    headers: { "content-range": `bytes */${total}` },
                  })
                : start > 0
                  ? new Response(archiveBytes.slice(start, end), {
                      status: 206,
                      headers: { "content-range": `bytes ${start}-${end - 1}/${total}` },
                    })
                  : new Response(archiveBytes, { headers: { "content-length": `${total}` } }),
            );
            if (end === total) return Effect.succeed(response);
            Deferred.doneUnsafe(shortResumeRequested, Effect.void);
            // An Effect stream keeps the body, and so the retry wait after it, on the test clock.
            const body = Stream.make(archiveBytes.slice(start, end));
            return Effect.sleep("1 second").pipe(
              Effect.as<HttpClientResponse.HttpClientResponse>(
                Object.create(response, { stream: { value: body } }),
              ),
            );
          }
          Deferred.doneUnsafe(archiveRequested, Effect.void);
          if (first === "headers stall") return Effect.never;
          const response = HttpClientResponse.fromWeb(
            request,
            new Response(archiveBytes, { headers: { "content-length": `${total}` } }),
          );
          const failingBody = Stream.concat(
            Stream.make(heldBytes),
            first === "body stalls"
              ? Stream.never
              : Stream.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.DecodeError({ request, response }),
                  }),
                ),
          );
          // TestClock follows the work a woken sleep starts, so one adjust reaches the retry wait.
          return Effect.sleep("1 second").pipe(
            Effect.as<HttpClientResponse.HttpClientResponse>(
              Object.create(response, { stream: { value: failingBody } }),
            ),
          );
        }),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
        onProgress: (event) => progress.push(event),
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(checksumsRequested);
      yield* TestClock.adjust(Duration.seconds(3));
      yield* Deferred.await(archiveRequested);
      // The one-minute stall bound, then the first two-second retry backoff.
      yield* TestClock.adjust(Duration.seconds(first === "body fails" ? 3 : 63));
      if (shortResume) {
        yield* Deferred.await(shortResumeRequested);
        // Its one-second delay, then the second, four-second backoff.
        yield* TestClock.adjust(Duration.seconds(5));
      }
      const paths = yield* Fiber.join(install);
      assert.deepEqual(checksumRanges, [undefined, undefined]);
      assert.deepEqual(ranges, [
        undefined,
        first === "headers stall" ? undefined : `bytes=${heldBytes.length}-`,
        ...(shortResume ? [`bytes=${total - 1}-`] : []),
      ]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.deepEqual(
        progress.findLast((event) => event.stage === "download"),
        {
          stage: "download",
          received: total,
          total,
        },
      );
    }),
  );

  it.effect("fails at once when the release host cannot be reached", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-offline-" });
      let requests = 0;
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          requests += 1;
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request }),
            }),
          );
        }),
        runner: extractingRunner(fs, path),
        validate: () => Effect.die("must not validate without a download"),
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.equal(requests, 1);
    }),
  );

  it.effect("refuses an archive whose checksum does not match the release", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-archive-bad-" });
      const commands: string[] = [];
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(`${"0".repeat(64)}  ${archiveName}\n`),
        runner: extractingRunner(fs, path, commands),
        validate: () => Effect.die("must not validate an unverified archive"),
      }).pipe(Effect.flip);
      assert.instanceOf(error, PinnedRuntimeInstallError);
      assert.equal(error.step, "verifying the l3 release archive checksum");
      assert.deepEqual(commands, []);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("validates a staging tree before atomically publishing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      let validatedDirectory = "";

      const installed = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: (staging) =>
          Effect.gen(function* () {
            validatedDirectory = staging.versionDir;
            assert.isFalse(yield* fs.exists(finalPaths.versionDir));
            assert.isTrue(yield* fs.exists(staging.entryPath));
          }).pipe(Effect.orDie),
      });

      assert.notEqual(validatedDirectory, finalPaths.versionDir);
      assert.deepEqual(installed, finalPaths);
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
      assert.equal(yield* fs.readFileString(finalPaths.sentinelPath), `${version}\n`);
    }),
  );

  it.effect("removes staging and leaves no final runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-runtime-test-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");

      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () =>
          Effect.fail(new PinnedRuntimeInstallError({ step: "validating the staged runtime" })),
      }).pipe(Effect.flip);

      assert.isFalse(yield* fs.exists(finalPaths.versionDir));
      assert.deepEqual(
        (yield* fs.readDirectory(path.dirname(finalPaths.versionDir))).filter((entry) =>
          entry.startsWith(".staging-"),
        ),
        [],
      );
    }),
  );

  it.effect("replaces an incomplete pinned runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(finalPaths.versionDir, { recursive: true });
      yield* fs.writeFileString(path.join(finalPaths.versionDir, "partial"), "incomplete\n");

      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });

      assert.isFalse(yield* fs.exists(path.join(finalPaths.versionDir, "partial")));
      assert.isTrue(yield* fs.exists(finalPaths.entryPath));
    }),
  );

  // regression: a runtime the install script wrote has no provenance and may be the one in use
  it.effect.each([
    { name: "its replacement fails verification", checksum: "0".repeat(64) },
    { name: "its replacement fails validation", failValidation: true },
  ])("keeps a runtime without provenance in place when $name", (row) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-runtime-keep-" });
      const cached = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(cached.versionDir, { recursive: true });
      yield* fs.writeFileString(cached.entryPath, "in use\n");
      yield* fs.writeFileString(cached.sentinelPath, `${version}\n`);

      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(
          row.checksum === undefined ? yield* validChecksums : `${row.checksum}  ${archiveName}\n`,
        ),
        runner: extractingRunner(fs, path),
        validate: () =>
          row.failValidation === true
            ? Effect.fail(new PinnedRuntimeInstallError({ step: "validating the staged runtime" }))
            : Effect.void,
      }).pipe(Effect.flip);

      assert.equal(yield* fs.readFileString(cached.entryPath), "in use\n");
      assert.equal(yield* fs.readFileString(cached.sentinelPath), `${version}\n`);
      assert.deepEqual(yield* fs.readDirectory(path.dirname(cached.versionDir)), [version]);
    }),
  );

  // regression: an installer that loses the publish race must not adopt an unverified winner
  it.effect("replaces a concurrently published runtime that does not record this archive", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-runtime-race-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      const validated: string[] = [];

      const installed = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        validate: (staging) =>
          Effect.gen(function* () {
            validated.push(staging.versionDir);
            // Another process publishes a runtime with only a version sentinel meanwhile.
            yield* fs.makeDirectory(finalPaths.versionDir, { recursive: true });
            yield* fs.writeFileString(finalPaths.entryPath, "unverified\n");
            yield* fs.writeFileString(finalPaths.sentinelPath, `${version}\n`);
          }).pipe(Effect.orDie),
      });

      assert.deepEqual(installed, finalPaths);
      assert.equal(validated.length, 1);
      assert.notEqual(validated[0], finalPaths.versionDir);
      assert.equal(yield* fs.readFileString(finalPaths.entryPath), "#!/bin/sh\n");
      assert.deepEqual(
        JSON.parse(
          yield* fs.readFileString(
            path.join(finalPaths.versionDir, PINNED_RUNTIME_PROVENANCE_FILE),
          ),
        ),
        { url: releaseUrl(archiveName), sha256: yield* archiveHex(archiveBytes) },
      );
      assert.deepEqual(yield* fs.readDirectory(path.dirname(finalPaths.versionDir)), [version]);
    }),
  );

  // regression: a runtime staged from an old mirror setting must not be reused by an update
  it.effect("reuses a cached runtime only when it records the published archive", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-runtime-cached-" });
      const cached = pinnedRuntimePaths(path, baseDir, version, "linux");
      const provenancePath = path.join(cached.versionDir, PINNED_RUNTIME_PROVENANCE_FILE);
      const seed = Effect.fn(function* (provenance: unknown) {
        yield* fs.makeDirectory(cached.versionDir, { recursive: true });
        yield* fs.writeFileString(cached.entryPath, "cached\n");
        yield* fs.writeFileString(cached.sentinelPath, `${version}\n`);
        if (provenance !== undefined) {
          yield* fs.writeFileString(provenancePath, JSON.stringify(provenance));
        }
      });
      const install = (requests: string[], runningExecutable?: string) =>
        Effect.gen(function* () {
          return yield* ensurePinnedRuntimeInstalled({
            baseDir,
            version,
            fs,
            path,
            platform: "linux",
            arch: "x64",
            httpClient: releaseHttpClient(yield* validChecksums, requests),
            ...(runningExecutable === undefined ? {} : { runningExecutable }),
            runner: extractingRunner(fs, path),
            validate: () => Effect.void,
          });
        });
      const sha256 = yield* archiveHex(archiveBytes);

      // Another executable that merely runs the same version proves nothing about this copy.
      const elsewhere = path.join(baseDir, "elsewhere-l3");
      yield* fs.writeFileString(elsewhere, "cached\n");
      for (const [provenance, runningExecutable] of [
        [undefined, undefined],
        [undefined, elsewhere],
        [{ url: `https://mirror.example.com/v${version}/${archiveName}`, sha256 }, undefined],
        [{ url: releaseUrl(archiveName), sha256: "0".repeat(64) }, undefined],
      ] as const) {
        yield* seed(provenance);
        const requests: string[] = [];
        yield* install(requests, runningExecutable);
        assert.deepEqual(requests, [
          releaseUrl("SHA256SUMS"),
          releaseUrl("SHA256SUMS"),
          releaseUrl(archiveName),
        ]);
        assert.equal(yield* fs.readFileString(cached.entryPath), "#!/bin/sh\n");
        yield* fs.remove(cached.versionDir, { recursive: true });
      }

      yield* seed({ url: releaseUrl(archiveName), sha256 });
      const requests: string[] = [];
      assert.equal((yield* install(requests)).entryPath, cached.entryPath);
      assert.deepEqual(requests, [releaseUrl("SHA256SUMS")]);
      assert.equal(yield* fs.readFileString(cached.entryPath), "cached\n");

      // The executable this process runs, reached through a launcher link, is already trusted.
      yield* fs.remove(cached.versionDir, { recursive: true });
      yield* seed(undefined);
      const launcher = path.join(baseDir, "l3-link");
      yield* fs.symlink(cached.entryPath, launcher);
      const offline: string[] = [];
      assert.equal((yield* install(offline, launcher)).entryPath, cached.entryPath);
      assert.deepEqual(offline, []);
      assert.equal(yield* fs.readFileString(cached.entryPath), "cached\n");
    }),
  );

  it.effect("follows release redirects only to GitHub's release asset hosts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checksums = yield* validChecksums;
      const install = (redirectTo: string, requests: string[]) =>
        Effect.gen(function* () {
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-redirect-" });
          return yield* ensurePinnedRuntimeInstalled({
            baseDir,
            version,
            fs,
            path,
            platform: "linux",
            arch: "x64",
            httpClient: HttpClient.make((request) => {
              requests.push(request.url);
              const url = new URL(request.url);
              if (url.host === "github.com") {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(null, {
                      status: 302,
                      headers: { location: `${redirectTo}${url.pathname}` },
                    }),
                  ),
                );
              }
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(url.pathname.endsWith("/SHA256SUMS") ? checksums : archiveBytes),
                ),
              );
            }),
            runner: extractingRunner(fs, path),
            validate: () => Effect.void,
          });
        });

      const followed: string[] = [];
      yield* install("https://release-assets.githubusercontent.com", followed);
      assert.deepEqual(
        followed.map((url) => new URL(url).host),
        [
          "github.com",
          "release-assets.githubusercontent.com",
          "github.com",
          "release-assets.githubusercontent.com",
        ],
      );

      const refused: string[] = [];
      const error = yield* install("https://mirror.example.com", refused).pipe(Effect.flip);
      assert.deepEqual(refused, [releaseUrl("SHA256SUMS")]);
      assert.equal(error._tag, "PinnedRuntimeInstallError");
      assert.equal(
        error._tag === "PinnedRuntimeInstallError" ? error.downloadHost : undefined,
        "mirror.example.com",
      );
    }),
  );

  it.effect.each([
    {
      name: "a member with an absolute path",
      members: ["/etc/l3", `l3-${version}-linux-x64/l3`],
      step: "/etc/l3 leaves its directory",
    },
    {
      name: "a member that climbs out of the archive",
      members: [`l3-${version}-linux-x64/../../l3`],
      step: "leaves its directory",
    },
    {
      name: "a symlink pointing outside the staging directory",
      link: "/etc/passwd",
      step: "escape links outside it",
    },
    {
      name: "a hardlink member",
      members: [
        `l3-${version}-linux-x64/`,
        `l3-${version}-linux-x64/l3`,
        `l3-${version}-linux-x64/h`,
      ],
      verbose: [
        `drwxr-xr-x  0 l3 l3  0 Jan  1 00:00 l3-${version}-linux-x64/`,
        `-rwxr-xr-x  0 l3 l3  9 Jan  1 00:00 l3-${version}-linux-x64/l3`,
        `hrwxr-xr-x  0 l3 l3  0 Jan  1 00:00 l3-${version}-linux-x64/h link to l3-${version}-linux-x64/l3`,
      ],
      step: "/h is not a file, directory, or symlink",
    },
    {
      name: "a fifo member",
      members: [`l3-${version}-linux-x64/l3`, `l3-${version}-linux-x64/fifo`],
      verbose: [
        `-rwxr-xr-x  0 l3 l3  9 Jan  1 00:00 l3-${version}-linux-x64/l3`,
        `prw-r--r--  0 l3 l3  0 Jan  1 00:00 l3-${version}-linux-x64/fifo`,
      ],
      step: "/fifo is not a file, directory, or symlink",
    },
    {
      name: "a symlink member whose target climbs out",
      members: [`l3-${version}-linux-x64/l3`, `l3-${version}-linux-x64/lib/a link`],
      verbose: [
        `-rwxr-xr-x  0 l3 l3  9 Jan  1 00:00 l3-${version}-linux-x64/l3`,
        `lrwxr-xr-x  0 l3 l3  0 Jan  1 00:00 l3-${version}-linux-x64/lib/a link -> ../../etc`,
      ],
      step: "/lib/a link links outside it",
    },
    {
      name: "a symlink that escapes only through another symlink",
      chainedLink: true,
      step: "lib/sub/out links outside it",
    },
    {
      name: "a member whose name splits on a backslash",
      members: [`l3-${version}-linux-x64/l3`, `l3-${version}-linux-x64/a\\b/link`],
      verbose: [
        `-rwxr-xr-x  0 l3 l3  9 Jan  1 00:00 l3-${version}-linux-x64/l3`,
        `lrwxr-xr-x  0 l3 l3  0 Jan  1 00:00 l3-${version}-linux-x64/a\\b/link -> ../../x`,
      ],
      step: "is not a POSIX path",
    },
    {
      name: "an extracted link below a directory named with a backslash",
      backslashDirectory: true,
      step: "links outside it",
    },
    {
      name: "a provenance member at the runtime root",
      members: [`l3-${version}-linux-x64/l3`, `l3-${version}-linux-x64/.provenance`],
      step: ".provenance is reserved",
    },
    {
      name: "a sentinel member reached through ./",
      members: [`l3-${version}-linux-x64/l3`, `./l3-${version}-linux-x64/./.install-complete`],
      step: ".install-complete is reserved",
    },
    { name: "an extracted link at a reserved name", reservedLink: true, step: "is reserved" },
    { name: "an extracted hardlink", hardlink: true, step: "is not a file, directory, or symlink" },
    { name: "a symlinked entrypoint", entryLink: true, step: "not an executable file" },
    { name: "a non-executable entrypoint", mode: 0o644, step: "not an executable file" },
  ])("refuses an archive with $name before running it", (row) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-unsafe-" });
      let validated = false;
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path, [], {
          ...(row.members === undefined ? {} : { members: row.members }),
          ...(row.verbose === undefined ? {} : { verbose: row.verbose }),
          extract: (dir) =>
            Effect.gen(function* () {
              const entry = path.join(dir, "l3");
              if (row.entryLink === true) {
                yield* fs.writeFileString(path.join(dir, "real-l3"), "#!/bin/sh\n");
                yield* fs.chmod(path.join(dir, "real-l3"), 0o755);
                yield* fs.symlink("real-l3", entry);
              } else {
                yield* fs.writeFileString(entry, "#!/bin/sh\n");
                yield* fs.chmod(entry, row.mode ?? 0o755);
              }
              if (row.link !== undefined) {
                yield* fs.makeDirectory(path.join(dir, "lib"));
                yield* fs.symlink(row.link, path.join(dir, "lib", "escape"));
              }
              if (row.chainedLink === true) {
                // Read as text, lib/sub/up/../.. is lib; through `up`, it is the staging parent.
                yield* fs.makeDirectory(path.join(dir, "lib", "sub"), { recursive: true });
                yield* fs.symlink("..", path.join(dir, "lib", "sub", "up"));
                yield* fs.symlink("up/../..", path.join(dir, "lib", "sub", "out"));
              }
              if (row.hardlink === true) yield* fs.link(entry, path.join(dir, "again"));
              if (row.backslashDirectory === true) {
                // One POSIX directory, so `../..` climbs out of the staging directory.
                yield* fs.makeDirectory(path.join(dir, "a\\b"));
                yield* fs.symlink("../../x", path.join(dir, "a\\b", "link"));
              }
              // A metadata write through this link would overwrite the executable.
              if (row.reservedLink === true) yield* fs.symlink("l3", path.join(dir, ".provenance"));
            }),
        }),
        validate: () => Effect.sync(() => void (validated = true)),
      }).pipe(Effect.flip);
      assert.include(error.message, row.step);
      assert.isFalse(validated);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("checks the staged tree again after validating and recording it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-recheck-" });
      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums),
        runner: extractingRunner(fs, path),
        // The validated executable runs, so it can change the tree after the first check.
        validate: (staging) =>
          fs.symlink("/etc/passwd", path.join(staging.versionDir, "escape")).pipe(Effect.orDie),
      }).pipe(Effect.flip);
      assert.include(error.message, "escape links outside it");
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  // regression: a crash between the swap's two renames left the version directory missing
  it.effect("restores a runtime an interrupted swap moved aside before resolving it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-swap-crash-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      const versionsDir = path.dirname(finalPaths.versionDir);
      const held = path.join(versionsDir, ".previous-abc123", version);
      yield* fs.makeDirectory(held, { recursive: true });
      yield* fs.writeFileString(path.join(held, "l3"), "cached\n");
      yield* fs.writeFileString(path.join(held, ".install-complete"), `${version}\n`);
      yield* fs.writeFileString(
        path.join(held, PINNED_RUNTIME_PROVENANCE_FILE),
        JSON.stringify({ url: releaseUrl(archiveName), sha256: yield* archiveHex(archiveBytes) }),
      );

      const requests: string[] = [];
      const installed = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });

      assert.deepEqual(installed, finalPaths);
      assert.deepEqual(requests, [releaseUrl("SHA256SUMS")]);
      assert.equal(yield* fs.readFileString(finalPaths.entryPath), "cached\n");
      assert.deepEqual(yield* fs.readDirectory(versionsDir), [version]);
    }),
  );

  it.effect("preserves a completed runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(path.dirname(finalPaths.entryPath), { recursive: true });
      yield* fs.writeFileString(finalPaths.entryPath, "broken\n");
      yield* fs.writeFileString(finalPaths.sentinelPath, `${version}\n`);
      yield* fs.writeFileString(
        path.join(finalPaths.versionDir, PINNED_RUNTIME_PROVENANCE_FILE),
        JSON.stringify({ url: releaseUrl(archiveName), sha256: yield* archiveHex(archiveBytes) }),
      );

      let validations = 0;
      const requests: string[] = [];
      yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: releaseHttpClient(yield* validChecksums, requests),
        runner: extractingRunner(fs, path),
        validate: (paths) =>
          Effect.gen(function* () {
            validations += 1;
            const source = yield* fs.readFileString(paths.entryPath).pipe(Effect.orDie);
            if (source === "broken\n") {
              return yield* new PinnedRuntimeInstallError({ step: "validating the runtime" });
            }
          }),
      }).pipe(Effect.flip);

      assert.equal(validations, 1);
      assert.deepEqual(requests, [releaseUrl("SHA256SUMS")]);
      assert.equal(yield* fs.readFileString(finalPaths.entryPath), "broken\n");
    }),
  );
});

it("isVersionExecutable accepts only <version>/l3, never another drive or program", () => {
  const win32 = NodePath.win32 as unknown as Path.Path;
  assert.isTrue(isVersionExecutable(win32, "C:\\l3\\versions", "C:\\l3\\versions\\1.0.0\\l3.exe"));
  assert.isFalse(isVersionExecutable(win32, "C:\\l3\\versions", "D:\\l3.exe"));
  assert.isFalse(
    isVersionExecutable(win32, "C:\\l3\\versions", "C:\\l3\\versions\\1.0.0\\node.exe"),
  );
});

it.layer(NodeServices.layer)("prunePinnedRuntimes", (it) => {
  const lsofRunner = (stdout: string) =>
    ProcessRunner.ProcessRunner.of({
      run: () =>
        Effect.succeed({
          stdout,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    });

  const setup = Effect.fn(function* (versions: ReadonlyArray<string>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-prune-" });
    const versionsDir = path.join(baseDir, "runtime", "versions");
    const now = Duration.toMillis(Duration.days(1));
    yield* TestClock.setTime(now);
    const install = Effect.fn(function* (
      version: string,
      completed: "long ago" | "just now" | "never" = "long ago",
    ) {
      const directory = path.join(versionsDir, version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "l3"), "");
      if (completed === "never") return;
      const sentinel = path.join(directory, ".install-complete");
      yield* fs.writeFileString(sentinel, `${version}\n`);
      const at = completed === "just now" ? now : 0;
      yield* fs.utimes(sentinel, at, at);
    });
    for (const version of versions) yield* install(version);
    return { baseDir, versionsDir, install };
  });

  it.effect("removes only completed runtimes nothing references", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir, install } = yield* setup([
        "1.0.0",
        "1.1.0",
        "1.2.0",
        "1.2.5",
        "1.3.0",
        "1.3.5",
        "1.4.0",
        "1.5.0",
        "2.0.0",
        "2.1.0",
      ]);
      // A downgrade another process installed but has not pointed anything at yet.
      yield* install("0.5.0", "just now");
      yield* install("1.0.1", "never");
      yield* install(".staging-abc", "never");
      yield* install(".pruned-0.8.0");
      yield* install("other", "never");
      yield* fs.symlink(path.join(versionsDir, "other"), path.join(versionsDir, "0.9.0"));
      const binDir = path.join(baseDir, "bin");
      const customBinDir = path.join(baseDir, "custom-bin");
      yield* fs.makeDirectory(binDir);
      yield* fs.makeDirectory(customBinDir);
      // Chained: the launcher reaches its runtime through a second link.
      yield* fs.symlink(path.join(versionsDir, "1.2.0", "l3"), path.join(baseDir, "alias-l3"));
      yield* fs.symlink(path.join(baseDir, "alias-l3"), path.join(binDir, "l3"));
      yield* fs.symlink(path.join(versionsDir, "1.2.5", "l3"), path.join(customBinDir, "l3"));
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "launchers"),
        `${path.join(customBinDir, "l3")}\n`,
      );
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "service-state.json"),
        JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.4.0",
          update: { id: "u", fromVersion: "1.4.0", targetVersion: "1.5.0", status: "rolled-back" },
        }),
      );

      const removed = yield* prunePinnedRuntimes({
        baseDir,
        keep: ["2.0.0"],
        references: [`ExecStart=${path.join(versionsDir, "1.3.5", "l3")} __service-launcher`],
      }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner(`p42\nftxt\nn${path.join(versionsDir, "1.3.0", "l3")}\n`),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { L3CODE_INSTALL_BIN_DIR: binDir }),
      );

      // 1.2.0 is the default launcher, 1.2.5 a recorded one, 1.3.0 running, 1.3.5 in the unit,
      // 1.4.0 active, 1.5.0 the rolled-back target, 2.0.0 the caller's, 0.5.0 just installed.
      // Being newer than the caller's version does not keep 2.1.0.
      assert.deepEqual(removed.toSorted(), ["0.8.0", "1.0.0", "1.1.0", "2.1.0"]);
      // The launcher found on PATH is remembered for a service that cannot see it.
      assert.equal(
        yield* fs.readFileString(path.join(baseDir, "runtime", "launchers")),
        `${path.join(customBinDir, "l3")}\n\n${path.join(binDir, "l3")}\n`,
      );
      assert.deepEqual((yield* fs.readDirectory(versionsDir)).toSorted(), [
        ".staging-abc",
        "0.5.0",
        "0.9.0",
        "1.0.1",
        "1.2.0",
        "1.2.5",
        "1.3.0",
        "1.3.5",
        "1.4.0",
        "1.5.0",
        "2.0.0",
        "other",
      ]);
    }),
  );

  it.effect("removes the runtime a committed update replaced", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* setup(["1.0.0", "1.1.0"]);
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "service-state.json"),
        JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.1.0",
          update: { id: "u", fromVersion: "1.0.0", targetVersion: "1.1.0", status: "committed" },
        }),
      );

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["1.1.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(removed, ["1.0.0"]);
    }),
  );

  // regression: the holder of an interrupted swap may be the only copy of a runtime in use
  it.effect("never removes a swap holder whose runtime is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir, install } = yield* setup(["1.0.0"]);
      yield* install(".previous-orphan/1.1.0");
      yield* install(".previous-done/1.0.0");
      for (const holder of [".previous-orphan", ".previous-done"]) {
        yield* fs.utimes(path.join(versionsDir, holder), 0, 0);
      }

      yield* prunePinnedRuntimes({ baseDir, keep: ["1.0.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual((yield* fs.readDirectory(versionsDir)).toSorted(), [
        ".previous-orphan",
        "1.0.0",
      ]);
    }),
  );

  it.effect("removes a staging directory an interrupted install abandoned long ago", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir, install } = yield* setup(["1.0.0"]);
      yield* install(".staging-abc", "never");
      yield* fs.utimes(path.join(versionsDir, ".staging-abc"), 0, 0);

      yield* prunePinnedRuntimes({ baseDir, keep: ["1.0.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(yield* fs.readDirectory(versionsDir), ["1.0.0"]);
    }),
  );

  it.effect.each([
    { name: "its directory is on PATH", onPath: true, recorded: false, linkedHome: false },
    {
      name: "an earlier prune recorded its entry as a launcher",
      onPath: false,
      recorded: true,
      linkedHome: false,
    },
    {
      name: "its real directory in a symlinked home is on PATH",
      onPath: true,
      recorded: false,
      linkedHome: true,
    },
  ])("removes a runtime only its own entry names when $name", ({ onPath, recorded, linkedHome }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const binDir = path.join(baseDir, "bin");
      yield* fs.makeDirectory(binDir);
      yield* fs.symlink(path.join(versionsDir, "1.1.0", "l3"), path.join(binDir, "l3"));
      const ownDir = path.join(versionsDir, "1.0.0");
      if (recorded) {
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", "launchers"),
          `${path.join(ownDir, "l3")}\n`,
        );
      }

      const home = linkedHome
        ? path.join(yield* fs.makeTempDirectoryScoped({ prefix: "l3-pinned-link-" }), "home")
        : baseDir;
      if (linkedHome) yield* fs.symlink(baseDir, home);

      // The launch agent puts the running runtime's own directory on PATH.
      const removed = yield* prunePinnedRuntimes({ baseDir: home, keep: ["2.0.0"] }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner("p1\nftxt\nn/sbin/launchd\n"),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {
          L3CODE_INSTALL_BIN_DIR: binDir,
          PATH: onPath ? `${ownDir}:/usr/bin:/bin` : "/usr/bin:/bin",
        }),
      );
      assert.deepEqual(removed, ["1.0.0"]);
    }),
  );

  it.effect.each([
    { name: "a launcher inside the versions directory", via: "bin" as const },
    { name: "a PATH directory linked to its version directory", via: "linked dir" as const },
    {
      name: "a PATH directory in the versions directory linked to its version directory",
      via: "linked versions dir" as const,
    },
  ])("keeps a runtime $name names", ({ via }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      let pathDirs = "/usr/bin:/bin";
      if (via === "bin") {
        // The installer accepts any bin directory, including one under the versions directory.
        const binDir = path.join(versionsDir, "bin");
        yield* fs.makeDirectory(binDir);
        yield* fs.symlink(path.join(versionsDir, "1.0.0", "l3"), path.join(binDir, "l3"));
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", "launchers"),
          `${path.join(binDir, "l3")}\n`,
        );
      } else {
        const linkedDir = path.join(via === "linked dir" ? baseDir : versionsDir, "current");
        yield* fs.symlink(path.join(versionsDir, "1.0.0"), linkedDir);
        pathDirs = `${linkedDir}:${pathDirs}`;
      }

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner("p1\nftxt\nn/sbin/launchd\n"),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: pathDirs }),
      );
      assert.deepEqual(removed, ["1.1.0"]);
    }),
  );

  it.effect.each([
    // An interrupted append cut this record short.
    { name: "an unterminated launcher record", recorded: "/opt/t", cut: "" },
    // Another process's append is cut short after prune reads the records.
    { name: "a record cut short after the read", recorded: "/opt/l3\n", cut: "/opt/t" },
  ])("remembers a launcher found on PATH after $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const binDir = path.join(baseDir, "custom-bin");
      yield* fs.makeDirectory(binDir);
      yield* fs.symlink(path.join(versionsDir, "1.0.0", "l3"), path.join(binDir, "l3"));
      const launchersFile = path.join(baseDir, "runtime", "launchers");
      yield* fs.writeFileString(launchersFile, recorded);
      const prune = (environment: Record<string, string>) =>
        prunePinnedRuntimes({ baseDir, keep: [] }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Environment, environment),
          Effect.provideService(HostProcess.HomeDirectory, baseDir),
        );

      yield* prune({ PATH: binDir }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            fs
              .readFileString(file, encoding)
              .pipe(
                Effect.tap(() =>
                  file === launchersFile
                    ? fs.writeFileString(file, cut, { flag: "a" })
                    : Effect.void,
                ),
              ),
        }),
      );
      // A service that cannot see the interactive PATH.
      const removed = yield* prune({});

      assert.deepEqual(removed, []);
      assert.isTrue(yield* fs.exists(path.join(versionsDir, "1.0.0", "l3")));
    }),
  );

  it.effect("matches a Windows shim whatever its casing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const shim = path.join(baseDir, "l3.cmd");
      yield* fs.writeFileString(
        shim,
        `@echo off\r\n"${path.join(versionsDir, "1.0.0", "l3.exe").toUpperCase()}" %*`,
      );
      yield* fs.writeFileString(path.join(baseDir, "runtime", "launchers"), `${shim}\n`);

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner("C:\\Windows\\explorer.exe\n"),
        ),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(removed, ["1.1.0"]);
    }),
  );

  it.effect.each([
    { name: "the process list is unavailable", state: undefined, lsof: "" },
    { name: "the service state is unparseable", state: "{", lsof: "p1\nftxt\nn/sbin/launchd\n" },
    {
      name: "the service state cannot be read",
      state: null,
      lsof: "p1\nftxt\nn/sbin/launchd\n",
    },
  ])("keeps everything when $name", ({ state, lsof }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0"]);
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      if (state === null) yield* fs.makeDirectory(statePath);
      else if (state !== undefined) yield* fs.writeFileString(statePath, state);

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner(lsof)),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { L3CODE_INSTALL_BIN_DIR: baseDir }),
      );
      assert.deepEqual(removed, []);
      assert.deepEqual(yield* fs.readDirectory(versionsDir), ["1.0.0"]);
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps a runtime a process runs through a symlink",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
        const entry = path.join(versionsDir, "1.0.0", "l3");
        // Multicall coreutils (Ubuntu's uutils) refuse to run renamed, so copy Node instead.
        yield* fs.copyFile(process.execPath, entry);
        yield* fs.chmod(entry, 0o755);
        const link = path.join(baseDir, "l3");
        yield* fs.symlink(entry, link);
        // Its argv names only the link, as with `l3 serve` run from PATH. Removing the link after
        // spawning leaves the process's executable as the only reference.
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.spawn(ChildProcess.make(link, ["-e", "setTimeout(() => {}, 30_000)"]));
        yield* fs.remove(link);

        const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { L3CODE_INSTALL_BIN_DIR: baseDir }),
          Effect.provide(ProcessRunner.layer),
        );
        assert.deepEqual(removed, ["1.1.0"]);
      }),
  );
});

// NTFS reports no exec bits, and these lookups pass over files without them.
const posixHost = HostProcess.Platform.defaultValue() !== "win32";

it.layer(NodeServices.layer)("launcher lookup on PATH", (it) => {
  it.effect.skipIf(!posixHost)(
    "resolves an empty entry of a nonempty PATH against the working directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "l3-launcher-path-" });
        const launcher = path.join(root, "l3");
        yield* fs.writeFileString(launcher, "", { mode: 0o755 });
        const missing = path.join(root, "missing");
        const lookup = (platform: NodeJS.Platform, searchPath: string) =>
          resolveLauncherPath.pipe(
            Effect.provideService(HostProcess.InvokedAs, "l3"),
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(HostProcess.Environment, { PATH: searchPath }),
            Effect.provideService(HostProcess.WorkingDirectory, root),
          );

        assert.equal(yield* lookup("linux", `:${missing}`), launcher);
        assert.equal(yield* lookup("linux", `${missing}:`), launcher);
        assert.equal(yield* lookup("linux", `${missing}::${missing}`), launcher);
        // An empty PATH searches nothing, and Windows has no such rule.
        assert.isUndefined(yield* lookup("linux", ""));
        assert.isUndefined(yield* lookup("win32", `;${missing}`));
      }),
  );

  it.effect.skipIf(!posixHost)("finds a launcher script through an empty PATH entry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "l3-launcher-path-" });
      const versionsDir = path.join(root, ".l3", "runtime", "versions");
      const executable = path.join(versionsDir, "1.0.0", "l3");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.writeFileString(executable, "", { mode: 0o755 });
      const bin = path.join(root, "bin");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(path.join(bin, "l3"), posixLauncherScript(executable), {
        mode: 0o755,
      });
      const script = yield* fs.realPath(path.join(bin, "l3"));
      const missing = path.join(root, "missing");
      const lookup = (searchPath: string) =>
        findPosixLauncher({ launchedAs: executable, versionsDir }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: searchPath,
            L3CODE_INSTALL_BIN_DIR: missing,
          }),
          Effect.provideService(HostProcess.WorkingDirectory, bin),
        );

      assert.equal(yield* lookup(`:${missing}`), script);
      assert.equal(yield* lookup(`${missing}:`), script);
      // An empty PATH searches nothing, not even the working directory.
      assert.isUndefined(yield* lookup(""));
    }),
  );
});
