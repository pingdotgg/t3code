#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AKCODE_RELEASES_LATEST_URL,
  CLI_RELEASE_CHECKSUMS_FILE,
  cliArchiveFileName,
  parseChecksums,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import server from "../../apps/server/package.json" with { type: "json" };
import {
  buildDesktopBundlesUnlocked,
  prepareDesktopInputs,
  withDesktopBuildLock,
} from "../build-desktop-artifact.ts";
import { serializeUpdateManifest } from "../lib/update-manifest.ts";
import { buildAndroid } from "./android.ts";
import { prepareApple } from "./apple.ts";
import { buildCli } from "./cli.ts";
import { buildDesktop } from "./desktop.ts";
import { buildNitro } from "./nitro.ts";
import { ActiveBuildLane, createBuildProgressReporter } from "./progress.ts";
import { ReleaseError, run } from "./run.ts";

const machines = {
  "mac-arm64": { platform: "mac", arch: "arm64" },
  "linux-x64": { platform: "linux", arch: "x64" },
  "win-x64": { platform: "win", arch: "x64" },
  "mac-x64": { platform: "mac", arch: "x64" },
} as const;
type Machine = keyof typeof machines;

const targets = [
  "android",
  "nitro-android",
  "mac-arm64",
  "linux-x64",
  "win-x64",
  "mac-x64",
  "cli-mac-arm64",
  "cli-linux-x64",
  "cli-win-x64",
  "cli-mac-x64",
  "web",
] as const;
type Target = (typeof targets)[number];
const targetLabels: Record<Target, string> = {
  android: "Android Preview APK",
  "nitro-android": "Android Nitro APK",
  "mac-arm64": "macOS arm64 Desktop",
  "linux-x64": "Linux x64 AppImage",
  "win-x64": "Windows x64 Desktop",
  "mac-x64": "macOS x64 Desktop",
  "cli-mac-arm64": "CLI macOS arm64",
  "cli-linux-x64": "CLI Linux x64",
  "cli-win-x64": "CLI Windows x64",
  "cli-mac-x64": "CLI macOS x64",
  web: "Web Bundle",
};
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Desktop-only tags have no downloadable server. Pin these builds to the last full release.
export const serverVersionForBuild = Effect.fn("release.serverVersionForBuild")(function* (
  version: string,
  selected: readonly Target[],
) {
  if (
    selected.includes("cli-linux-x64") &&
    selected.includes("cli-win-x64") &&
    selected.includes("cli-mac-arm64")
  )
    return version;

  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const manifest = yield* client
    .get(`${AKCODE_RELEASES_LATEST_URL}/download/${CLI_RELEASE_CHECKSUMS_FILE}`)
    .pipe(
      Effect.flatMap((response) => response.text),
      Effect.timeout("30 seconds"),
      Effect.mapError(
        (cause) =>
          new ReleaseError({ message: `Cannot read published server checksums: ${cause}` }),
      ),
    );
  const sums = parseChecksums(manifest);
  for (const file of sums.keys()) {
    const candidate = /^t3-(\d+\.\d+\.\d+)-linux-x64\.tar\.gz$/.exec(file)?.[1];
    if (
      candidate &&
      compareSemverVersions(candidate, version) <= 0 &&
      sums.has(cliArchiveFileName(candidate, "darwin-arm64")) &&
      sums.has(cliArchiveFileName(candidate, "win32-x64"))
    )
      return candidate;
  }
  return yield* new ReleaseError({ message: "No compatible CLI archives in SHA256SUMS" });
}, Effect.provide(FetchHttpClient.layer));

const nativeMonitor = Effect.fn("release.nativeMonitor")(function* (
  machine: Machine,
  input: {
    readonly root: string;
    readonly scratch: string;
    readonly cache: string;
    readonly log: string;
    readonly requireSdk: boolean;
  },
) {
  const path = yield* Path.Path;
  const { platform, arch } = machines[machine];
  if (platform === "mac") {
    return path.join(yield* prepareApple({ ...input, arch }), "t3-resource-monitor");
  }
  const win = platform === "win";
  const triple = win ? "x86_64-pc-windows-gnullvm" : "x86_64-unknown-linux-gnu";
  const dir = path.join(input.cache, "native");
  yield* run(
    "cargo",
    [
      "build",
      "--release",
      "--locked",
      "--manifest-path",
      "native/resource-monitor/Cargo.toml",
      "--target",
      triple,
      "--target-dir",
      dir,
      "--jobs",
      "30",
    ],
    {
      cwd: input.root,
      log: input.log,
      ...(win
        ? { env: { CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER: "x86_64-w64-mingw32-clang" } }
        : {}),
    },
  );
  return path.join(dir, triple, "release", win ? "t3-resource-monitor.exe" : "t3-resource-monitor");
});

export const writeUpdateFeeds = Effect.fn("release.writeUpdateFeeds")(function* (
  staging: string,
  version: string,
  artifacts: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const releaseDate = DateTime.formatIso(yield* DateTime.now);
  const feeds: string[] = [];
  for (const [name, pattern] of [
    ["latest-linux.yml", /\.AppImage$/],
    ["latest-mac.yml", /-mac-(arm64|x64)\.zip$/],
    ["latest.yml", /\.exe$/],
  ] as const) {
    const files = yield* Effect.forEach(
      artifacts.filter((file) => pattern.test(file)),
      (url) =>
        Effect.gen(function* () {
          // Stream the large binaries through coreutils instead of buffering an AppImage in Node.
          const sum = yield* spawner.string(
            ChildProcess.make("sha512sum", ["--", url], { cwd: staging }),
          );
          const hex = /^([a-f0-9]{128})\s/.exec(sum)?.[1];
          if (!hex) return yield* new ReleaseError({ message: `Missing SHA-512 for ${url}.` });
          const size = Number((yield* fs.stat(path.join(staging, url))).size);
          return { url, sha512: Buffer.from(hex, "hex").toString("base64"), size };
        }),
    );
    const primary = files[0];
    if (!primary) continue;
    const contents = serializeUpdateManifest(
      {
        version,
        releaseDate,
        files,
        extras: { path: primary.url, sha512: primary.sha512 },
      },
      { platformLabel: name },
    );
    yield* fs.writeFileString(path.join(staging, name), contents);
    feeds.push(name);
  }
  return feeds;
});

export const release = Effect.fn("release.personal")(function* (config: {
  readonly version: string;
  readonly jobs: number;
  readonly selected: readonly Target[];
  readonly sdk: Option.Option<string>;
  readonly dryRun: boolean;
}) {
  const { version, jobs, dryRun } = config;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("../../", import.meta.url));
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const cache = path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "t3code/release");
  const output = path.join(root, "release", `personal-${version}`);
  const selected = config.selected.length ? [...new Set(config.selected)] : targets;
  const git = (args: readonly string[]) =>
    spawner.string(ChildProcess.make("git", args, { cwd: root })).pipe(Effect.map((s) => s.trim()));
  const commit = yield* git(["rev-parse", "HEAD"]);
  yield* Console.log(
    `AK Code ${version} (${commit.slice(0, 10)}) · up to ${jobs} jobs\n${selected.join(", ")}\n${output}`,
  );
  if (dryRun) return;
  if ((yield* HostProcess.Platform) !== "linux" || (yield* HostProcess.Architecture) !== "x64") {
    return yield* new ReleaseError({ message: "Run this personal build on Linux x86-64." });
  }
  if (yield* fs.exists(output))
    return yield* new ReleaseError({
      message: `Already built: ${output}. Choose a new --build-version.`,
    });
  // Android uses a Git archive. Everything else compiles against this checkout.
  const verifySource = Effect.fn("release.verifySource")(function* () {
    if (
      (yield* git(["rev-parse", "HEAD"])) !== commit ||
      (yield* git(["status", "--porcelain", "--untracked-files=normal"]))
    ) {
      return yield* new ReleaseError({
        message:
          "The checkout changed or has uncommitted files. Commit the release source before building.",
      });
    }
  });
  yield* verifySource();
  yield* fs.makeDirectory(cache, { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(path.dirname(output), { recursive: true });
  const logs = yield* fs.makeTempDirectory({ directory: cache, prefix: `logs-${version}-` });
  const staging = yield* fs.makeTempDirectory({
    directory: path.dirname(output),
    prefix: `.personal-${version}-`,
  });
  const scratch = yield* fs.makeTempDirectoryScoped({ directory: cache, prefix: "work-" });
  yield* Console.log(`Logs: ${logs}\nStaging: ${staging}`);
  const needsShared = selected.some((t) => t !== "android" && t !== "nitro-android");
  const progress = createBuildProgressReporter({
    // Separate attempts can build different targets of the same version concurrently.
    id: `akcode-release:${version}:${path.basename(staging).slice(-6)}`,
    label:
      selected.length === targets.length
        ? `AK Code ${version}`
        : `AK Code ${version} · ${selected.length} target${selected.length === 1 ? "" : "s"}`,
    groupId: "akcode-release",
    env,
  });
  // Gradle and nested builds report individual step percentages. Use wall time for this job mix.
  const startedAt = yield* Clock.currentTimeMillis;
  const timingFile = path.join(cache, `duration-${jobs}-${selected.join("_")}.txt`);
  const previousSeconds = yield* fs.readFileString(timingFile).pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => 0),
  );
  progress.registerLanes(
    [
      ...(needsShared ? [{ id: "shared", label: "Shared Web & Server", detail: "Queued" }] : []),
      ...selected.map((target) => ({
        id: target,
        label: targetLabels[target],
        detail: "Queued",
      })),
      { id: "finalize", label: "Checksums & Manifest", detail: "Waiting for targets" },
    ],
    Number.isFinite(previousSeconds) && previousSeconds > 0 ? previousSeconds : undefined,
  );
  let buildSucceeded = false;
  let buildSummary = `Release ${version} interrupted`;
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => progress.finish(buildSucceeded ? "completed" : "error", buildSummary)),
  );
  const sharedLane = progress.lane("shared", "Shared Web & Server");
  const shared = yield* Effect.cached(
    Effect.gen(function* () {
      sharedLane.update({
        state: "normal",
        percent: 5,
        pid: process.pid,
        detail: "Building renderer, server and Electron main",
        immediate: true,
      });
      yield* Console.log("Building the shared renderer, server and Electron main process");
      const serverVersion = yield* serverVersionForBuild(version, selected);
      yield* Console.log(`Server update target: ${serverVersion}`);
      yield* buildDesktopBundlesUnlocked(root, version, false, {
        VITE_AKCODE_SERVER_VERSION: serverVersion,
        T3CODE_WEB_SOURCEMAP: "0",
        RAYON_NUM_THREADS: "30",
        GOMAXPROCS: "30",
      });
      sharedLane.update({
        state: "normal",
        percent: 75,
        pid: process.pid,
        detail: "Preparing desktop inputs",
        immediate: true,
      });
      yield* prepareDesktopInputs(root, version);
      sharedLane.update({
        state: "completed",
        percent: 100,
        etaSeconds: 0,
        detail: "Shared bundles ready",
        immediate: true,
      });
    }).pipe(
      Effect.provideService(ActiveBuildLane, sharedLane),
      Effect.tapError(() =>
        Effect.sync(() =>
          sharedLane.update({
            state: "error",
            detail: "Shared bundle build failed",
            immediate: true,
          }),
        ),
      ),
    ),
  );
  const sdk = yield* Effect.cached(
    Effect.gen(function* () {
      if (Option.isSome(config.sdk)) {
        yield* run("xtool", ["sdk", "install", path.resolve(config.sdk.value)], {
          cwd: root,
          log: path.join(logs, "xtool.log"),
          env: { APPIMAGE_EXTRACT_AND_RUN: "1" },
        });
      }
    }),
  );
  const monitors = new Map(
    yield* Effect.forEach(Object.keys(machines) as Machine[], (machine) =>
      Effect.cached(
        Effect.gen(function* () {
          if (machines[machine].platform === "mac") yield* sdk;
          return yield* nativeMonitor(machine, {
            root,
            scratch,
            cache,
            requireSdk: Option.isSome(config.sdk),
            log: path.join(logs, `native-${machine}.log`),
          });
        }),
      ).pipe(Effect.map((load) => [machine, load] as const)),
    ),
  );
  const build = Effect.fn("release.target")(function* (target: Target) {
    const work = path.join(scratch, target);
    yield* fs.makeDirectory(work);
    const input = {
      root,
      version,
      cache,
      output: staging,
      scratch: work,
      log: path.join(logs, `${target}.log`),
    };
    yield* Console.log(`[${target}] Starting`);
    if (target === "android") return yield* buildAndroid(input);
    if (target === "nitro-android") return yield* buildNitro(input);
    if (target === "web") {
      yield* shared;
      const archive = path.join(staging, `AK-Code-${version}-web.tar.gz`);
      yield* run("tar", ["-czf", archive, "-C", "apps/server/dist/client", "."], {
        cwd: root,
        log: input.log,
      });
      yield* run("gzip", ["-t", archive], { cwd: root, log: input.log });
      return archive;
    }
    const cli = target.startsWith("cli-");
    const machine = target.replace(/^cli-/, "") as Machine;
    const [resourceMonitor] = yield* Effect.all([monitors.get(machine)!, shared], {
      concurrency: 2,
    });
    const platformInput = { ...input, ...machines[machine], resourceMonitor };
    if (cli) return yield* buildCli(platformInput);
    return yield* buildDesktop(platformInput);
  }, Effect.scoped);

  const filenames = (value: string | readonly string[]) =>
    (typeof value === "string" ? [value] : value).map((file) => path.basename(file));
  const results = yield* withDesktopBuildLock(
    root,
    Effect.forEach(
      selected,
      (target) =>
        Effect.gen(function* () {
          const lane = progress.lane(target, targetLabels[target]);
          lane.update({
            state: "normal",
            percent: 2,
            pid: null,
            detail: "Starting",
            immediate: true,
          });
          const result = yield* Effect.exit(
            build(target).pipe(
              Effect.provideService(ActiveBuildLane, lane),
              Effect.annotateLogs({ target }),
            ),
          );
          if (Exit.isFailure(result)) {
            const error = Cause.pretty(result.cause);
            const firstLine = error.split("\n")[0] ?? "Target failed";
            lane.update({
              state: "error",
              detail: firstLine.slice(0, 120),
              immediate: true,
            });
            yield* fs.writeFileString(path.join(logs, `${target}.error.log`), error, {
              mode: 0o600,
            });
            yield* Console.error(
              `[${target}] Failed: ${firstLine} (see ${logs}/${target}.error.log)`,
            );
          } else {
            const builtNames = filenames(result.value).join(", ");
            lane.update({
              state: "completed",
              percent: 100,
              etaSeconds: 0,
              detail: builtNames.slice(0, 120),
              immediate: true,
            });
            yield* Console.log(`[${target}] Ready: ${builtNames}`);
          }
          return result;
        }),
      { concurrency: jobs },
    ),
  );
  const files = results
    .flatMap((result) => (Exit.isSuccess(result) ? filenames(result.value) : []))
    .sort();
  const complete = results.filter(Exit.isSuccess).length;
  if (complete !== selected.length || new Set(files).size !== files.length) {
    buildSummary = `Incomplete build (${complete}/${selected.length} targets)`;
    return yield* new ReleaseError({
      message: `Incomplete build. Kept artifacts for ${complete} of ${selected.length} targets under ${staging}. Logs: ${logs}`,
    });
  }
  const finalizeLane = progress.lane("finalize", "Checksums & Manifest");
  finalizeLane.update({
    state: "normal",
    percent: 20,
    pid: process.pid,
    detail: "Verifying artifacts & SHA256SUMS",
    immediate: true,
  });
  yield* verifySource();
  files.push(...(yield* writeUpdateFeeds(staging, version, files)));
  const checksums: string[] = [];
  for (const file of files) {
    const stat = yield* fs.stat(path.join(staging, file));
    if (file.endsWith(".app") && stat.type === "Directory") {
      const members = yield* spawner.string(
        ChildProcess.make("find", [file, "-type", "f", "-print0"], { cwd: staging }),
      );
      if (!members) return yield* new ReleaseError({ message: `Empty app bundle ${file}.` });
      checksums.push(...members.split("\0").filter(Boolean).sort());
    } else if (stat.type !== "File" || stat.size === 0n) {
      return yield* new ReleaseError({ message: `Invalid release artifact ${file}.` });
    } else {
      checksums.push(file);
    }
  }
  yield* fs.copyFile(
    path.join(root, "docs/operations/06_fork.md"),
    path.join(staging, "SWITCHING.md"),
  );
  yield* fs.writeFileString(
    path.join(staging, "BUILD.json"),
    (yield* encodeManifest({ version, commit, targets: selected, files })) + "\n",
  );
  const sums = yield* spawner.string(
    ChildProcess.make("sha256sum", ["--", ...checksums, "BUILD.json", "SWITCHING.md"], {
      cwd: staging,
    }),
  );
  if (sums.trim().split("\n").length !== checksums.length + 2) {
    return yield* new ReleaseError({ message: `Incomplete checksum list for ${staging}.` });
  }
  yield* fs.writeFileString(path.join(staging, "SHA256SUMS"), sums);
  yield* run("sha256sum", ["--check", "--strict", "SHA256SUMS"], {
    cwd: staging,
    log: path.join(logs, "checksums.log"),
  }).pipe(Effect.provideService(ActiveBuildLane, finalizeLane));
  yield* fs.rename(staging, output);
  finalizeLane.update({
    state: "completed",
    percent: 100,
    etaSeconds: 0,
    detail: `Verified ${files.length} artifacts`,
    immediate: true,
  });
  buildSucceeded = true;
  const elapsedSeconds = Math.round(((yield* Clock.currentTimeMillis) - startedAt) / 1000);
  yield* fs
    .writeFileString(timingFile, String(elapsedSeconds), { mode: 0o600 })
    .pipe(Effect.ignore);
  buildSummary = `Verified ${files.length} release artifacts in ${output}`;
  yield* Console.log(buildSummary);
}, Effect.scoped);

const command = Command.make("release:personal", {
  version: Flag.String("build-version").pipe(
    Flag.withSchema(Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-fork\.[1-9]\d*)?$/))),
    Flag.withDescription("AK Code release version, for example 1.0.0"),
  ),
  jobs: Flag.Int("jobs").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: targets.length }))),
    Flag.withDescription("Maximum concurrent targets (default 4)."),
    Flag.withDefault(4),
  ),
  selected: Flag.Literals("target", targets).pipe(
    Flag.withDescription("Repeat to choose targets. Defaults to all."),
    Flag.atLeast(0),
  ),
  sdk: Flag.String("xtool-sdk").pipe(
    Flag.withDescription(
      "Install a local Xcode.xip, Xcode.app or darwin.xtoolsdk through xtool before Mac builds.",
    ),
    Flag.optional,
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Print the release plan without building."),
    Flag.withDefault(false),
  ),
}).pipe(Command.withHandler(release));

if (import.meta.main) {
  Command.run(command, { version: server.version }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
