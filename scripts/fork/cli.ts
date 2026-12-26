import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { cliArchiveFileName, cliArchivePlatformKey } from "../build-cli-archive.ts";
import { ReleaseError, run } from "./run.ts";

export const buildCli = Effect.fn("release.buildCli")(function* (input: {
  readonly root: string;
  readonly version: string;
  readonly output: string;
  readonly scratch: string;
  readonly log: string;
  readonly platform: "linux" | "mac" | "win";
  readonly arch: "x64" | "arm64";
  readonly resourceMonitor: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const { platform, arch, version } = input;
  const platformKey = cliArchivePlatformKey(platform, arch);
  const native =
    platformKey === `${yield* HostProcess.Platform}-${yield* HostProcess.Architecture}`;
  if (!native && platform === "linux") {
    return yield* new ReleaseError({
      message: `Build ${platformKey} on a matching Linux host to bundle its libatomic.`,
    });
  }

  const scratch = yield* fs.makeTempDirectoryScoped({ directory: input.scratch, prefix: "cli-" });
  const executableDir = path.join(scratch, "dist-exe");
  const monitorDir = path.join(scratch, "resource-monitor");
  const monitorName = platform === "win" ? "t3-resource-monitor.exe" : "t3-resource-monitor";
  const monitor = path.join(monitorDir, platformKey, monitorName);
  yield* fs.makeDirectory(path.join(monitorDir, platformKey), { recursive: true });
  yield* fs.copyFile(input.resourceMonitor, monitor);
  if (platform !== "win") yield* fs.chmod(monitor, 0o755);

  const options = {
    cwd: input.root,
    log: input.log,
    env: {
      APP_VERSION: version,
      TMPDIR: scratch,
      // Signing mutates staged native modules. Never change a pnpm store hard link.
      pnpm_config_package_import_method: "copy",
      pnpm_config_prefer_offline: "true",
      T3CODE_CLI_MAC_SIGN_IDENTITY: "-",
      AZURE_TRUSTED_SIGNING_ENDPOINT: "",
    },
  };
  const target = platform === "win" ? `win-${arch}` : platformKey;
  yield* run(
    node,
    [
      "apps/server/scripts/cli.ts",
      "build-exe",
      "--verbose",
      "--output-dir",
      executableDir,
      ...(native ? [] : ["--target", target]),
    ],
    options,
  );

  const output = path.resolve(input.output);
  yield* run(
    node,
    [
      "scripts/build-cli-archive.ts",
      "--platform",
      platform,
      "--arch",
      arch,
      "--version",
      version,
      "--executable-dir",
      executableDir,
      "--resource-monitor-dir",
      monitorDir,
      "--output-dir",
      output,
    ],
    options,
  );
  const archive = path.join(output, cliArchiveFileName(version, platform, arch));
  if (platform === "win") yield* run("unzip", ["-tq", archive], options);
  else yield* run("gzip", ["-t", archive], options);
  return archive;
}, Effect.scoped);
