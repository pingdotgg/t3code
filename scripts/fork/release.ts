#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import server from "../../apps/server/package.json" with { type: "json" };
import {
  buildDesktopBundlesUnlocked,
  prepareDesktopInputs,
  withDesktopBuildLock,
} from "../build-desktop-artifact.ts";
import { buildAndroid } from "./android.ts";
import { prepareApple } from "./apple.ts";
import { buildCli } from "./cli.ts";
import { buildDesktop } from "./desktop.ts";
import { buildNitro } from "./nitro.ts";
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
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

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
      "2",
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
  const shared = yield* Effect.cached(
    Effect.gen(function* () {
      yield* Console.log("Building the shared renderer, server and Electron main process");
      yield* buildDesktopBundlesUnlocked(root, version, false, {
        T3CODE_WEB_SOURCEMAP: "0",
        RAYON_NUM_THREADS: "2",
        GOMAXPROCS: "2",
      });
      yield* prepareDesktopInputs(root, version);
    }),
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
          const result = yield* Effect.exit(build(target).pipe(Effect.annotateLogs({ target })));
          if (Exit.isFailure(result)) {
            const error = Cause.pretty(result.cause);
            yield* fs.writeFileString(path.join(logs, `${target}.error.log`), error, {
              mode: 0o600,
            });
            yield* Console.error(
              `[${target}] Failed: ${error.split("\n")[0]} (see ${logs}/${target}.error.log)`,
            );
          } else {
            yield* Console.log(`[${target}] Ready: ${filenames(result.value).join(", ")}`);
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
    return yield* new ReleaseError({
      message: `Incomplete build. Kept artifacts for ${complete} of ${selected.length} targets under ${staging}. Logs: ${logs}`,
    });
  }
  yield* verifySource();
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
  });
  yield* fs.rename(staging, output);
  yield* Console.log(`Verified ${files.length} release artifacts in ${output}`);
}, Effect.scoped);

const command = Command.make("release:personal", {
  version: Flag.String("build-version").pipe(
    Flag.withSchema(Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+-fork\.[1-9]\d*$/))),
    Flag.withDescription(`Personal build version, for example ${server.version}-fork.2`),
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
