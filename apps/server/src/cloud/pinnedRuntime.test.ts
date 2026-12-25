// oxlint-disable effecttsgo/node-builtin-import -- node:path.win32 stands in for a Windows host in one test.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- only Node can create the NTFS junction this test needs.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as NodePath from "node:path";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t2code/shared/HostProcess";

import * as ProcessRunner from "../processRunner.ts";
import {
  ensurePinnedRuntimeInstalled,
  pinnedRuntimeCommand,
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  pointServicePathAtRuntime,
  type PinnedRuntimeProgress,
  prunePinnedRuntimes,
  findPosixLauncher,
  isVersionExecutable,
  isUnpublishedRelease,
  posixLauncherScript,
  resolveLauncherPath,
} from "./pinnedRuntime.ts";
import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

const version = "1.2.3";
const archiveName = `t2-${version}-linux-x64.tar.gz`;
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
const extractingRunner = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  commands: string[] = [],
  entry = "t2",
) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        commands.push(input.command);
        const targetIndex = input.args.indexOf("-C");
        const stagingDir = input.args[targetIndex + 1];
        if (input.command !== "tar" || stagingDir === undefined) {
          return yield* Effect.die(`unexpected command ${input.command}`);
        }
        yield* fs.writeFileString(path.join(stagingDir, entry), "#!/bin/sh\n").pipe(Effect.orDie);
        return {
          stdout: "",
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-archive-" });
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
        releaseBaseUrl: "https://releases.example/download",
        runner: extractingRunner(fs, path, commands),
        validate: (staging) =>
          fs.exists(staging.entryPath).pipe(
            Effect.flatMap((exists) => (exists ? Effect.void : Effect.die("missing runtime"))),
            Effect.orDie,
          ),
      });
      assert.equal(paths.entryPath, path.join(paths.versionDir, "t2"));
      assert.deepEqual(pinnedRuntimeCommand(paths), { command: paths.entryPath, args: [] });
      assert.deepEqual(requests, [
        `https://releases.example/download/v${version}/SHA256SUMS`,
        `https://releases.example/download/v${version}/${archiveName}`,
      ]);
      assert.deepEqual(commands, ["tar"]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.isFalse(yield* fs.exists(path.join(paths.versionDir, "t2-runtime-archive")));
    }),
  );

  it.effect("cleans up an interrupted download without reporting verification or extraction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-progress-failed-" });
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-archive-missing-" });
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
          // "404" in the mirror's path must not read a server error as a missing release.
          releaseBaseUrl: "https://updates.example.com/404/t2code",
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-retry-" });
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
    { name: "host cannot be reached", first: "transport fails", honorsRange: true },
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-retry-body-" });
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
          if (first === "transport fails") {
            return Effect.sleep("1 second").pipe(
              Effect.andThen(
                Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({ request }),
                  }),
                ),
              ),
            );
          }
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
      yield* TestClock.adjust(
        Duration.seconds(first === "body fails" || first === "transport fails" ? 3 : 63),
      );
      if (shortResume) {
        yield* Deferred.await(shortResumeRequested);
        // Its one-second delay, then the second, four-second backoff.
        yield* TestClock.adjust(Duration.seconds(5));
      }
      const paths = yield* Fiber.join(install);
      assert.deepEqual(checksumRanges, [undefined, undefined]);
      assert.deepEqual(ranges, [
        undefined,
        first === "headers stall" || first === "transport fails"
          ? undefined
          : `bytes=${heldBytes.length}-`,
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

  it.effect("reconnects a trickling archive and resumes it past the retry budget", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-trickle-" });
      const slice = 128 * 1024;
      const archive = new Uint8Array(32 * slice);
      const total = archive.length;
      const ranges: Array<string | undefined> = [];
      const requested = yield* Deferred.make<void>();
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          if (request.url.endsWith("/SHA256SUMS")) {
            return archiveHex(archive).pipe(
              Effect.map((hex) =>
                HttpClientResponse.fromWeb(request, new Response(`${hex}  ${archiveName}\n`)),
              ),
            );
          }
          ranges.push(request.headers["range"]);
          Deferred.doneUnsafe(requested, Effect.void);
          const start = Number(/^bytes=(\d+)-$/.exec(request.headers["range"] ?? "")?.[1] ?? 0);
          const response = HttpClientResponse.fromWeb(
            request,
            new Response(null, {
              status: start > 0 ? 206 : 200,
              headers:
                start > 0
                  ? { "content-range": `bytes ${start}-${total - 1}/${total}` }
                  : { "content-length": `${total}` },
            }),
          );
          // Every connection is slow: one 128 KiB slice each 20 seconds, never stalling.
          const slices = Array.from({ length: (total - start) / slice }, (_, index) =>
            archive.slice(start + index * slice, start + (index + 1) * slice),
          );
          const trickle = Stream.fromIterable(slices).pipe(
            Stream.mapEffect((bytes) => Effect.sleep("20 seconds").pipe(Effect.as(bytes))),
          );
          return Effect.succeed(Object.create(response, { stream: { value: trickle } }));
        }),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(requested);
      yield* TestClock.adjust(Duration.minutes(15));
      const installed = yield* Fiber.join(install);
      assert.equal(yield* fs.readFileString(installed.sentinelPath), `${version}\n`);
      // Four slices per one-minute window, so eight connections, each resuming the last.
      assert.deepEqual(
        ranges,
        Array.from({ length: 8 }, (_, index) =>
          index === 0 ? undefined : `bytes=${index * 4 * slice}-`,
        ),
      );
    }),
  );

  it.effect("keeps a lengthless archive whose last window is slow", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-lengthless-" });
      const unit = 256 * 1024;
      const archive = new Uint8Array(32 * unit);
      const checksums = yield* archiveHex(archive).pipe(
        Effect.map((hex) => `${hex}  ${archiveName}\n`),
      );
      // A mirror without a length: 7.5 MiB in the first window, then 0.5 MiB across the
      // second one, which ends the stream right after it closes.
      const body = Stream.concat(
        Stream.make(archive.slice(0, 26 * unit)),
        Stream.concat(
          Stream.fromEffect(
            Effect.sleep("30 seconds").pipe(Effect.as(archive.slice(26 * unit, 28 * unit))),
          ),
          Stream.concat(
            Stream.fromEffect(
              Effect.sleep("30 seconds").pipe(Effect.as(archive.slice(28 * unit, 30 * unit))),
            ),
            Stream.concat(
              Stream.fromEffect(
                Effect.sleep("30 seconds").pipe(Effect.as(archive.slice(30 * unit, 31 * unit))),
              ),
              Stream.fromEffect(
                Effect.sleep("30 seconds").pipe(Effect.as(archive.slice(31 * unit))),
              ),
            ),
          ),
        ),
      );
      const requested = yield* Deferred.make<void>();
      const progress: PinnedRuntimeProgress[] = [];
      let downloads = 0;
      const install = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient: HttpClient.make((request) => {
          if (request.url.endsWith("/SHA256SUMS")) {
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(checksums)));
          }
          downloads += 1;
          Deferred.doneUnsafe(requested, Effect.void);
          const response = HttpClientResponse.fromWeb(request, new Response(null));
          return Effect.succeed(Object.create(response, { stream: { value: body } }));
        }),
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
        onProgress: (event) => progress.push(event),
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(requested);
      yield* TestClock.adjust(Duration.seconds(30));
      yield* TestClock.adjust(Duration.minutes(4));
      const installed = yield* Fiber.join(install);
      assert.equal(yield* fs.readFileString(installed.sentinelPath), `${version}\n`);
      // A complete archive must not be thrown away and fetched again.
      assert.equal(downloads, 1);
      assert.deepEqual(
        progress.findLast((event) => event.stage === "download"),
        {
          stage: "download",
          received: archive.length,
          total: archive.length,
        },
      );
    }),
  );

  it.effect("refuses an archive whose checksum does not match the release", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-archive-bad-" });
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
      assert.equal(error.step, "verifying the t2 release archive checksum");
      assert.deepEqual(commands, []);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("validates a staging tree before atomically publishing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-runtime-test-" });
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-runtime-test-" });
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-runtime-repair-" });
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

  it.effect("reuses a cached runtime under a mirror only while the mirror lists it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-runtime-mirror-" });
      const cached = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(path.dirname(cached.entryPath), { recursive: true });
      yield* fs.writeFileString(cached.entryPath, "#!/bin/sh\n");
      yield* fs.writeFileString(cached.sentinelPath, `${version}\n`);
      const install = (checksums: string, requests: string[]) =>
        ensurePinnedRuntimeInstalled({
          baseDir,
          version,
          fs,
          path,
          platform: "linux",
          arch: "x64",
          httpClient: releaseHttpClient(checksums, requests),
          // A signed mirror URL keeps its query on every file it serves.
          releaseBaseUrl: "https://updates.example.com/t2code/?token=abc",
          requirePublishedRelease: true,
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        });

      const withdrawn = yield* install("", []).pipe(Effect.flip);
      assert.include(withdrawn.message, `finding ${archiveName} in the t2 release checksums`);
      const requests: string[] = [];
      assert.equal((yield* install(yield* validChecksums, requests)).entryPath, cached.entryPath);
      // Listed, so the cached runtime is used without downloading it again.
      assert.deepEqual(requests, [
        `https://updates.example.com/t2code/v${version}/SHA256SUMS?token=abc`,
      ]);
    }),
  );

  it.effect("preserves a completed runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-runtime-repair-" });
      const finalPaths = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(path.dirname(finalPaths.entryPath), { recursive: true });
      yield* fs.writeFileString(finalPaths.entryPath, "broken\n");
      yield* fs.writeFileString(finalPaths.sentinelPath, `${version}\n`);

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
      assert.deepEqual(requests, []);
      assert.equal(yield* fs.readFileString(finalPaths.entryPath), "broken\n");
    }),
  );

  it.effect("downloads draft preview release assets via the GitHub API when authenticated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-preview-" });
      const previewVersion = "1.2.4-preview.20261112.4603";
      const previewArchive = `t2-${previewVersion}-linux-x64.tar.gz`;
      const checksums = `${yield* archiveHex(archiveBytes)}  ${previewArchive}\n`;
      const requests: Array<{
        readonly url: string;
        readonly accept: string | undefined;
        readonly authorization: string | undefined;
      }> = [];
      const httpClient = HttpClient.make((request) => {
        requests.push({
          url: request.url,
          accept: request.headers.accept,
          authorization: request.headers.authorization,
        });
        if (
          request.url ===
          "https://api.github.com/repos/ashutoshpw/t2code/releases?per_page=100&page=1"
        ) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json([
                {
                  tag_name: `v${previewVersion}`,
                  draft: true,
                  assets: [
                    {
                      name: "SHA256SUMS",
                      url: "https://api.github.com/repos/ashutoshpw/t2code/releases/assets/101",
                    },
                    {
                      name: previewArchive,
                      url: "https://api.github.com/repos/ashutoshpw/t2code/releases/assets/102",
                    },
                  ],
                },
              ]),
            ),
          );
        }
        if (request.url === "https://api.github.com/repos/ashutoshpw/t2code/releases/assets/101") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(checksums)));
        }
        if (request.url === "https://api.github.com/repos/ashutoshpw/t2code/releases/assets/102") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(archiveBytes)));
        }
        return Effect.die(`unexpected url ${request.url}`);
      });

      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version: previewVersion,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient,
        githubToken: "gh-secret",
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      });

      assert.equal(paths.entryPath, path.join(paths.versionDir, "t2"));
      assert.deepEqual(requests, [
        {
          url: "https://api.github.com/repos/ashutoshpw/t2code/releases?per_page=100&page=1",
          accept: "application/vnd.github+json",
          authorization: "Bearer gh-secret",
        },
        {
          url: "https://api.github.com/repos/ashutoshpw/t2code/releases/assets/101",
          accept: "application/octet-stream",
          authorization: "Bearer gh-secret",
        },
        {
          url: "https://api.github.com/repos/ashutoshpw/t2code/releases/assets/102",
          accept: "application/octet-stream",
          authorization: "Bearer gh-secret",
        },
      ]);
    }),
  );

  it.effect("treats a missing preview release in the GitHub API as unpublished", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-preview-missing-" });
      const previewVersion = "1.2.4-preview.20261112.9999";
      const httpClient = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([]))),
      );

      const error = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version: previewVersion,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        httpClient,
        githubToken: "gh-secret",
        runner: extractingRunner(fs, path),
        validate: () => Effect.void,
      }).pipe(Effect.flip);

      assert.isTrue(isUnpublishedRelease(error));
    }),
  );
});

it("isVersionExecutable accepts only <version>/t2, never another drive or program", () => {
  const win32 = NodePath.win32 as unknown as Path.Path;
  assert.isTrue(isVersionExecutable(win32, "C:\\t2\\versions", "C:\\t2\\versions\\1.0.0\\t2.exe"));
  assert.isFalse(isVersionExecutable(win32, "C:\\t2\\versions", "D:\\t2.exe"));
  assert.isFalse(
    isVersionExecutable(win32, "C:\\t2\\versions", "C:\\t2\\versions\\1.0.0\\node.exe"),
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
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-prune-" });
    const versionsDir = path.join(baseDir, "runtime", "versions");
    const now = Duration.toMillis(Duration.days(1));
    yield* TestClock.setTime(now);
    const install = Effect.fn(function* (
      version: string,
      completed: "long ago" | "just now" | "never" = "long ago",
    ) {
      const directory = path.join(versionsDir, version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "t2"), "");
      if (completed === "never") return;
      const sentinel = path.join(directory, ".install-complete");
      yield* fs.writeFileString(sentinel, `${version}\n`);
      const at = completed === "just now" ? now : 0;
      yield* fs.utimes(sentinel, at, at);
    });
    for (const version of versions) yield* install(version);
    return { baseDir, versionsDir, install };
  });

  it.effect("keeps a reused runtime between preflight and launcher handoff", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* setup([version]);
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir,
        version,
        fs,
        path,
        platform: "linux",
        arch: "x64",
        runner: extractingRunner(fs, path),
        httpClient: releaseHttpClient(""),
        validate: () => Effect.void,
      });
      yield* prunePinnedRuntimes({ baseDir, keep: ["1.2.4"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p42\nftxt\nn/bin/sh\n")),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.isTrue(yield* fs.exists(paths.entryPath));
    }),
  );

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
      yield* fs.symlink(path.join(versionsDir, "1.2.0", "t2"), path.join(baseDir, "alias-t2"));
      yield* fs.symlink(path.join(baseDir, "alias-t2"), path.join(binDir, "t2"));
      yield* fs.symlink(path.join(versionsDir, "1.2.5", "t2"), path.join(customBinDir, "t2"));
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "launchers"),
        `${path.join(customBinDir, "t2")}\n`,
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
        references: [`ExecStart=${path.join(versionsDir, "1.3.5", "t2")} __service-launcher`],
      }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner(`p42\nftxt\nn${path.join(versionsDir, "1.3.0", "t2")}\n`),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { T2CODE_INSTALL_BIN_DIR: binDir }),
      );

      // 1.2.0 is the default launcher, 1.2.5 a recorded one, 1.3.0 running, 1.3.5 in the unit,
      // 1.4.0 active, 1.5.0 the rolled-back target, 2.0.0 the caller's, 0.5.0 just installed.
      // Being newer than the caller's version does not keep 2.1.0.
      assert.deepEqual(removed.toSorted(), ["0.8.0", "1.0.0", "1.1.0", "2.1.0"]);
      // The launcher found on PATH is remembered for a service that cannot see it.
      assert.equal(
        yield* fs.readFileString(path.join(baseDir, "runtime", "launchers")),
        `${path.join(customBinDir, "t2")}\n\n${path.join(binDir, "t2")}\n`,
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
      yield* fs.symlink(path.join(versionsDir, "1.1.0", "t2"), path.join(binDir, "t2"));
      const ownDir = path.join(versionsDir, "1.0.0");
      if (recorded) {
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", "launchers"),
          `${path.join(ownDir, "t2")}\n`,
        );
      }

      const home = linkedHome
        ? path.join(yield* fs.makeTempDirectoryScoped({ prefix: "t2-pinned-link-" }), "home")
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
          T2CODE_INSTALL_BIN_DIR: binDir,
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
        yield* fs.symlink(path.join(versionsDir, "1.0.0", "t2"), path.join(binDir, "t2"));
        yield* fs.writeFileString(
          path.join(baseDir, "runtime", "launchers"),
          `${path.join(binDir, "t2")}\n`,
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
    { name: "a record cut short after the read", recorded: "/opt/t2\n", cut: "/opt/t" },
  ])("remembers a launcher found on PATH after $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const binDir = path.join(baseDir, "custom-bin");
      yield* fs.makeDirectory(binDir);
      yield* fs.symlink(path.join(versionsDir, "1.0.0", "t2"), path.join(binDir, "t2"));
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
      assert.isTrue(yield* fs.exists(path.join(versionsDir, "1.0.0", "t2")));
    }),
  );

  it.effect("keeps a recorded Windows shim target reached through a junction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const root = yield* fs.makeTempDirectoryScoped();
      const alias = path.join(root, "alias");
      yield* Effect.promise(() => NodeFSP.symlink(baseDir, alias, "junction"));
      const shim = path.join(root, "t2.cmd");
      const target = path.join(alias, "runtime", "versions", "1.0.0", "t2.exe");
      yield* fs.writeFileString(path.join(versionsDir, "1.0.0", "t2.exe"), "");
      yield* fs.writeFileString(shim, `@echo off\r\n"${target}" %*`);
      yield* fs.writeFileString(path.join(baseDir, "runtime", "launchers"), `${shim}\r\n`);
      assert.isTrue(yield* fs.exists(target));

      yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("explorer.exe\n")),
        Effect.provideService(HostProcess.Environment, { USERPROFILE: root }),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );
      assert.isFalse(yield* fs.exists(path.join(versionsDir, "1.1.0")));
      assert.isTrue(yield* fs.exists(target));
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("matches a Windows shim whatever its casing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const shim = path.join(baseDir, "t2code.cmd");
      yield* fs.writeFileString(
        shim,
        `@echo off\r\n"${path.join(versionsDir, "1.0.0", "t2.exe").toUpperCase()}" %*`,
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
        Effect.provideService(HostProcess.Environment, { T2CODE_INSTALL_BIN_DIR: baseDir }),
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
        const entry = path.join(versionsDir, "1.0.0", "t2");
        // Multicall coreutils (Ubuntu's uutils) refuse to run renamed, so copy Node instead.
        yield* fs.copyFile(process.execPath, entry);
        yield* fs.chmod(entry, 0o755);
        const link = path.join(baseDir, "t2");
        yield* fs.symlink(entry, link);
        // Its argv names only the link, as with `t2 serve` run from PATH. Removing the link after
        // spawning leaves the process's executable as the only reference.
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.spawn(ChildProcess.make(link, ["-e", "setTimeout(() => {}, 30_000)"]));
        yield* fs.remove(link);

        const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { T2CODE_INSTALL_BIN_DIR: baseDir }),
          Effect.provide(ProcessRunner.layer),
        );
        assert.deepEqual(removed, ["1.1.0"]);
      }),
  );
});

it.layer(NodeServices.layer)("pointServicePathAtRuntime", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "points only a service child's PATH at its own runtime",
    () =>
      Effect.gen(function* () {
        const installedPath = "/home/user/.t3/runtime/versions/1.0.0:/usr/bin:/bin";
        const service = { PATH: installedPath, [SERVICE_LAUNCHER_CONTEXT_ENV]: "{}" };
        const foreground = { PATH: installedPath };
        for (const environment of [service, foreground]) {
          yield* pointServicePathAtRuntime("/home/user/.t3", "1.1.0").pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(HostProcess.Environment, environment),
          );
        }
        assert.equal(service.PATH, "/home/user/.t3/runtime/versions/1.1.0:/usr/bin:/bin");
        assert.equal(foreground.PATH, installedPath);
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
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t2-launcher-path-" });
        const launcher = path.join(root, "t2");
        yield* fs.writeFileString(launcher, "", { mode: 0o755 });
        const missing = path.join(root, "missing");
        const lookup = (platform: NodeJS.Platform, searchPath: string) =>
          resolveLauncherPath.pipe(
            Effect.provideService(HostProcess.InvokedAs, "t2"),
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
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t2-launcher-path-" });
      const versionsDir = path.join(root, ".t2", "runtime", "versions");
      const executable = path.join(versionsDir, "1.0.0", "t2");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.writeFileString(executable, "", { mode: 0o755 });
      const bin = path.join(root, "bin");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(path.join(bin, "t2"), posixLauncherScript(executable), {
        mode: 0o755,
      });
      const script = yield* fs.realPath(path.join(bin, "t2"));
      const missing = path.join(root, "missing");
      const lookup = (searchPath: string) =>
        findPosixLauncher({ launchedAs: executable, versionsDir }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: searchPath,
            T2CODE_INSTALL_BIN_DIR: missing,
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
