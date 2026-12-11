import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as LaunchFence from "../launchFence/LaunchFence.ts";

import * as ProcessRunner from "../processRunner.ts";
import {
  ensurePinnedRuntimeInstalled,
  pinnedRuntimeCommand,
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  pointServicePathAtRuntime,
  type PinnedRuntimeProgress,
  prunePinnedRuntimes,
} from "./pinnedRuntime.ts";
<<<<<<< HEAD
import { SERVICE_ENV_FILE, SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";
||||||| 163c174803
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";
=======
import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";
>>>>>>> 48308f146c

const version = "1.2.3";
const archiveName = `t3-${version}-linux-x64.tar.gz`;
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
const extractingRunner = (fs: FileSystem.FileSystem, path: Path.Path, commands: string[] = []) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        commands.push(input.command);
        const targetIndex = input.args.indexOf("-C");
        const stagingDir = input.args[targetIndex + 1];
        if (input.command !== "tar" || stagingDir === undefined) {
          return yield* Effect.die(`unexpected command ${input.command}`);
        }
        yield* fs.writeFileString(path.join(stagingDir, "t3"), "#!/bin/sh\n").pipe(Effect.orDie);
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-archive-" });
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
      assert.equal(paths.entryPath, path.join(paths.versionDir, "t3"));
      assert.deepEqual(pinnedRuntimeCommand(paths), { command: paths.entryPath, args: [] });
      assert.deepEqual(requests, [
        `https://releases.example/download/v${version}/SHA256SUMS`,
        `https://releases.example/download/v${version}/${archiveName}`,
      ]);
      assert.deepEqual(commands, ["tar"]);
      assert.equal(yield* fs.readFileString(paths.sentinelPath), `${version}\n`);
      assert.isFalse(yield* fs.exists(path.join(paths.versionDir, "t3-runtime-archive")));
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-retry-body-" });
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

  it.effect("refuses an archive whose checksum does not match the release", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-archive-bad-" });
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
      assert.equal(error.step, "verifying the t3 release archive checksum");
      assert.deepEqual(commands, []);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions")), []);
    }),
  );

  it.effect("validates a staging tree before atomically publishing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-test-" });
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-test-" });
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-repair-" });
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
<<<<<<< HEAD

  it.effect("reuses a cached runtime under a mirror only while the mirror lists it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-mirror-" });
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
          releaseBaseUrl: "https://updates.example.com/t3code/?token=abc",
          requirePublishedRelease: true,
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        });

      const withdrawn = yield* install("", []).pipe(Effect.flip);
      assert.include(withdrawn.message, `finding ${archiveName} in the t3 release checksums`);
      const requests: string[] = [];
      assert.equal((yield* install(yield* validChecksums, requests)).entryPath, cached.entryPath);
      // Listed, so the cached runtime is used without downloading it again.
      assert.deepEqual(requests, [
        `https://updates.example.com/t3code/v${version}/SHA256SUMS?token=abc`,
      ]);
    }),
  );

  it.effect("preserves a completed runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-repair-" });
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-preview-" });
      const previewVersion = "1.2.4-preview.20261112.4603";
      const previewArchive = `t3-${previewVersion}-linux-x64.tar.gz`;
      const releasesUrl = "https://api.github.com/repos/mayberuk/rucode/releases";
      const releaseListUrl = `${releasesUrl}?per_page=100&page=1`;
      const checksumAssetUrl = `${releasesUrl}/assets/101`;
      const archiveAssetUrl = `${releasesUrl}/assets/102`;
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
        if (request.url === releaseListUrl) {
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
                      url: checksumAssetUrl,
                    },
                    {
                      name: previewArchive,
                      url: archiveAssetUrl,
                    },
                  ],
                },
              ]),
            ),
          );
        }
        if (request.url === checksumAssetUrl) {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(checksums)));
        }
        if (request.url === archiveAssetUrl) {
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

      assert.equal(paths.entryPath, path.join(paths.versionDir, "t3"));
      assert.deepEqual(requests, [
        {
          url: releaseListUrl,
          accept: "application/vnd.github+json",
          authorization: "Bearer gh-secret",
        },
        {
          url: checksumAssetUrl,
          accept: "application/octet-stream",
          authorization: "Bearer gh-secret",
        },
        {
          url: archiveAssetUrl,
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-preview-missing-" });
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

it("isVersionExecutable accepts only <version>/t3, never another drive or program", () => {
  const win32 = NodePath.win32 as unknown as Path.Path;
  assert.isTrue(isVersionExecutable(win32, "C:\\t3\\versions", "C:\\t3\\versions\\1.0.0\\t3.exe"));
  assert.isFalse(isVersionExecutable(win32, "C:\\t3\\versions", "D:\\t3.exe"));
  assert.isFalse(
    isVersionExecutable(win32, "C:\\t3\\versions", "C:\\t3\\versions\\1.0.0\\node.exe"),
  );
||||||| 163c174803

  it.effect("reuses a cached runtime under a mirror only while the mirror lists it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-mirror-" });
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
          releaseBaseUrl: "https://updates.example.com/t3code/?token=abc",
          requirePublishedRelease: true,
          runner: extractingRunner(fs, path),
          validate: () => Effect.void,
        });

      const withdrawn = yield* install("", []).pipe(Effect.flip);
      assert.include(withdrawn.message, `finding ${archiveName} in the t3 release checksums`);
      const requests: string[] = [];
      assert.equal((yield* install(yield* validChecksums, requests)).entryPath, cached.entryPath);
      // Listed, so the cached runtime is used without downloading it again.
      assert.deepEqual(requests, [
        `https://updates.example.com/t3code/v${version}/SHA256SUMS?token=abc`,
      ]);
    }),
  );

  it.effect("preserves a completed runtime when validation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-runtime-repair-" });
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-preview-" });
      const previewVersion = "1.2.4-preview.20261112.4603";
      const previewArchive = `t3-${previewVersion}-linux-x64.tar.gz`;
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
          "https://api.github.com/repos/pingdotgg/t3code/releases?per_page=100&page=1"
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
                      url: "https://api.github.com/repos/pingdotgg/t3code/releases/assets/101",
                    },
                    {
                      name: previewArchive,
                      url: "https://api.github.com/repos/pingdotgg/t3code/releases/assets/102",
                    },
                  ],
                },
              ]),
            ),
          );
        }
        if (request.url === "https://api.github.com/repos/pingdotgg/t3code/releases/assets/101") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(checksums)));
        }
        if (request.url === "https://api.github.com/repos/pingdotgg/t3code/releases/assets/102") {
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

      assert.equal(paths.entryPath, path.join(paths.versionDir, "t3"));
      assert.deepEqual(requests, [
        {
          url: "https://api.github.com/repos/pingdotgg/t3code/releases?per_page=100&page=1",
          accept: "application/vnd.github+json",
          authorization: "Bearer gh-secret",
        },
        {
          url: "https://api.github.com/repos/pingdotgg/t3code/releases/assets/101",
          accept: "application/octet-stream",
          authorization: "Bearer gh-secret",
        },
        {
          url: "https://api.github.com/repos/pingdotgg/t3code/releases/assets/102",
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-preview-missing-" });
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

it("isVersionExecutable accepts only <version>/t3, never another drive or program", () => {
  const win32 = NodePath.win32 as unknown as Path.Path;
  assert.isTrue(isVersionExecutable(win32, "C:\\t3\\versions", "C:\\t3\\versions\\1.0.0\\t3.exe"));
  assert.isFalse(isVersionExecutable(win32, "C:\\t3\\versions", "D:\\t3.exe"));
  assert.isFalse(
    isVersionExecutable(win32, "C:\\t3\\versions", "C:\\t3\\versions\\1.0.0\\node.exe"),
  );
=======
>>>>>>> 48308f146c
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
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pinned-prune-" });
    const versionsDir = path.join(baseDir, "runtime", "versions");
    const now = Duration.toMillis(Duration.days(1));
    yield* TestClock.setTime(now);
    const install = Effect.fn(function* (
      version: string,
      completed: "long ago" | "just now" | "never" = "long ago",
    ) {
      const directory = path.join(versionsDir, version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "t3"), "");
      if (completed === "never") return;
      const sentinel = path.join(directory, ".install-complete");
      yield* fs.writeFileString(sentinel, `${version}\n`);
      const at = completed === "just now" ? now : 0;
      yield* fs.utimes(sentinel, at, at);
    });
    for (const version of versions) yield* install(version);
    return { baseDir, versionsDir, install };
  });

  it.effect.each([
    { state: "closed", content: "valid" },
    { state: "stale", content: "expired" },
    { state: "unreadable", content: "malformed" },
  ])("keeps runtimes while the fence is $state and prunes after release", ({ content }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir, install } = yield* setup(["1.0.0", "2.0.0"]);
      yield* install(".pruned-0.9.0");
      yield* install(".staging-old", "never");
      yield* fs.utimes(path.join(versionsDir, ".staging-old"), 0, 0);
      const fencePath = path.join(baseDir, "test-account.json");
      yield* fs.writeFileString(
        fencePath,
        content === "malformed"
          ? "{"
          : JSON.stringify({
              v: 1,
              account: "test-account",
              id: "test-fence",
              operator: "test-operator",
              reason: "keep the restore runtime",
              closed_at: "1970-01-01T00:00:00Z",
              expires_at:
                content === "expired" ? "1970-01-02T00:00:00Z" : "1970-01-02T00:00:00.001Z",
              token_sha256: "a".repeat(64),
            }),
      );
      yield* Effect.gen(function* () {
        const prune = prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] });
        assert.deepEqual(yield* prune, []);
        assert.deepEqual((yield* fs.readDirectory(versionsDir)).toSorted(), [
          ".pruned-0.9.0",
          ".staging-old",
          "1.0.0",
          "2.0.0",
        ]);
        yield* fs.remove(fencePath);
        assert.deepEqual((yield* prune).toSorted(), ["0.9.0", "1.0.0"]);
        assert.deepEqual(yield* fs.readDirectory(versionsDir), ["2.0.0"]);
      }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {
          DP_FENCE_DIR: baseDir,
          DP_FENCE_ACCOUNT: "test-account",
          T3CODE_LAUNCH_FENCE_ENFORCE: "true",
        }),
      );
    }),
  );

  it.effect("honors the enforced fence from service.env when pruning from a plain shell", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "2.0.0"]);
      const fencePath = path.join(baseDir, "service-account.json");
      yield* fs.writeFileString(fencePath, "{");
      yield* fs.writeFileString(
        path.join(baseDir, SERVICE_ENV_FILE),
        [
          `DP_FENCE_DIR=${JSON.stringify(baseDir)}`,
          "DP_FENCE_ACCOUNT=service-account",
          "T3CODE_LAUNCH_FENCE_ENFORCE=true",
        ].join("\n"),
      );
      const prune = prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { HOME: baseDir }),
      );

      assert.deepEqual(yield* prune, []);
      assert.isTrue(yield* fs.exists(path.join(versionsDir, "1.0.0")));
      yield* fs.remove(fencePath);
      assert.deepEqual(yield* prune, ["1.0.0"]);
    }),
  );

  it.effect("keeps the restore runtime if the fence closes during the process scan", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir, install } = yield* setup(["1.0.0", "2.0.0"]);
      yield* install(".pruned-0.9.0");
      yield* install(".staging-old", "never");
      yield* fs.utimes(path.join(versionsDir, ".staging-old"), 0, 0);
      let closed = false;
      const runner = lsofRunner("p1\nftxt\nn/bin/sh\n");
      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(LaunchFence.LaunchFence, {
          enforced: true,
          read: Effect.sync(() => (closed ? { state: "closed" as const } : null)),
        }),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.sync(() => {
              closed = true;
            }).pipe(Effect.andThen(runner.run(input))),
        }),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(removed, []);
      assert.deepEqual((yield* fs.readDirectory(versionsDir)).toSorted(), [
        ".pruned-0.9.0",
        ".staging-old",
        "1.0.0",
        "2.0.0",
      ]);
    }),
  );

  it.effect("still prunes with a closed fence on an unenforced profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "2.0.0"]);
      const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
        Effect.provideService(LaunchFence.LaunchFence, {
          enforced: false,
          read: Effect.succeed({ state: "closed" as const }),
        }),
        Effect.provideService(ProcessRunner.ProcessRunner, lsofRunner("p1\nftxt\nn/bin/sh\n")),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepEqual(removed, ["1.0.0"]);
      assert.deepEqual(yield* fs.readDirectory(versionsDir), ["2.0.0"]);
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
      yield* fs.symlink(path.join(versionsDir, "1.2.0", "t3"), path.join(baseDir, "alias-t3"));
      yield* fs.symlink(path.join(baseDir, "alias-t3"), path.join(binDir, "t3"));
      yield* fs.symlink(path.join(versionsDir, "1.2.5", "t3"), path.join(customBinDir, "t3"));
      yield* fs.writeFileString(
        path.join(baseDir, "runtime", "launchers"),
        `${path.join(customBinDir, "t3")}\n`,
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
        references: [`ExecStart=${path.join(versionsDir, "1.3.5", "t3")} __service-launcher`],
      }).pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          lsofRunner(`p42\nftxt\nn${path.join(versionsDir, "1.3.0", "t3")}\n`),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { T3CODE_INSTALL_BIN_DIR: binDir }),
      );

      // 1.2.0 is the default launcher, 1.2.5 a recorded one, 1.3.0 running, 1.3.5 in the unit,
      // 1.4.0 active, 1.5.0 the rolled-back target, 2.0.0 the caller's, 0.5.0 just installed.
      // Being newer than the caller's version does not keep 2.1.0.
      assert.deepEqual(removed.toSorted(), ["0.8.0", "1.0.0", "1.1.0", "2.1.0"]);
      // The launcher found on PATH is remembered for a service that cannot see it.
      assert.equal(
        yield* fs.readFileString(path.join(baseDir, "runtime", "launchers")),
        `${path.join(customBinDir, "t3")}\n\n${path.join(binDir, "t3")}\n`,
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

  it.effect("matches a Windows shim whatever its casing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir, versionsDir } = yield* setup(["1.0.0", "1.1.0"]);
      const shim = path.join(baseDir, "t3.cmd");
      yield* fs.writeFileString(
        shim,
        `@echo off\r\n"${path.join(versionsDir, "1.0.0", "t3.exe").toUpperCase()}" %*`,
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
        Effect.provideService(HostProcess.Environment, { T3CODE_INSTALL_BIN_DIR: baseDir }),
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
        const entry = path.join(versionsDir, "1.0.0", "t3");
        // Multicall coreutils (Ubuntu's uutils) refuse to run renamed, so copy Node instead.
        yield* fs.copyFile(process.execPath, entry);
        yield* fs.chmod(entry, 0o755);
        const link = path.join(baseDir, "t3");
        yield* fs.symlink(entry, link);
        // Its argv names only the link, as with `t3 serve` run from PATH. Removing the link after
        // spawning leaves the process's executable as the only reference.
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.spawn(ChildProcess.make(link, ["-e", "setTimeout(() => {}, 30_000)"]));
        yield* fs.remove(link);

        const removed = yield* prunePinnedRuntimes({ baseDir, keep: ["2.0.0"] }).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { T3CODE_INSTALL_BIN_DIR: baseDir }),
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
