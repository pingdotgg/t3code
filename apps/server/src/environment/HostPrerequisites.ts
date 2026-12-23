import type { HostPrerequisite, HostPrerequisitesResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isExecutableOnPath } from "@t3tools/source-control-core/server/discovery";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { refreshPathFromLoginShell, refreshWindowsPath } from "../os-jank.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

const LINUX_INSTALL = {
  "apt-get": "apt-get install -y",
  dnf: "dnf install -y",
  pacman: "pacman -S --needed --noconfirm",
  zypper: "zypper install -y",
  apk: "apk add",
  brew: "brew install",
};

const LINUX_DOWNLOADS = {
  git: "https://git-scm.com/download/linux",
  curl: "https://curl.se/download.html",
};

export class HostPrerequisites extends Context.Service<
  HostPrerequisites,
  { readonly check: Effect.Effect<HostPrerequisitesResult> }
>()("t3/environment/HostPrerequisites") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;

  const onPath = Effect.fn("HostPrerequisites.onPath")((executable: string) =>
    isExecutableOnPath(executable).pipe(Effect.orElseSucceed(() => false)),
  );

  const succeeds = Effect.fn("HostPrerequisites.succeeds")((command: string, args: string[]) =>
    spawner.exitCode(ChildProcess.make(command, args, { stdin: "ignore" })).pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.map((code) => code === 0),
      Effect.orElseSucceed(() => false),
    ),
  );

  const fileExists = Effect.fn("HostPrerequisites.fileExists")((filePath: string) =>
    fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false)),
  );

  const gitBashInstalled = Effect.gen(function* () {
    const configured = env.CLAUDE_CODE_GIT_BASH_PATH?.trim();
    if (configured) return yield* fileExists(configured);
    const roots = [
      env.ProgramFiles,
      env["ProgramFiles(x86)"],
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"),
    ];
    for (const root of roots) {
      if (root && (yield* fileExists(path.join(root, "Git", "bin", "bash.exe")))) return true;
    }
    return false;
  });

  const probe = Effect.fn("HostPrerequisites.probe")(function* (): Effect.fn.Return<
    HostPrerequisite[]
  > {
    if (platform === "darwin") {
      // Running the git stub would open Apple's installer unasked.
      if (yield* succeeds("xcode-select", ["-p"])) return [];
      return [
        {
          kind: "developerTools",
          fix: { type: "command", command: "xcode-select --install", needsAdmin: false },
        },
      ];
    }
    if (platform === "linux") {
      const missing = yield* Effect.filter(["git", "curl"] as const, (tool) =>
        Effect.map(onPath(tool), (found) => !found),
      );
      if (missing.length === 0) return [];
      for (const [manager, install] of Object.entries(LINUX_INSTALL)) {
        if (!(yield* onPath(manager))) continue;
        const sudo = manager !== "brew" && (yield* HostProcess.UserId) !== 0;
        // -n fails instead of prompting for a password.
        const needsAdmin = sudo && !(yield* succeeds("sudo", ["-n", "true"]));
        return missing.map((kind) => ({
          kind,
          fix: { type: "command", command: `${sudo ? "sudo " : ""}${install} ${kind}`, needsAdmin },
        }));
      }
      return missing.map((kind) => ({
        kind,
        fix: { type: "download", url: LINUX_DOWNLOADS[kind] },
      }));
    }
    if (platform === "win32") {
      const providers = yield* registry.getProviders;
      const git = yield* onPath("git");
      const needsBash = providers.some(
        (provider) => provider.enabled && provider.driver === "claudeAgent",
      );
      const missing: HostPrerequisite[] = [];
      if (!git || (needsBash && !(yield* gitBashInstalled))) {
        missing.push({
          kind: git ? "gitBash" : "git",
          // winget is an app execution alias, which a file lookup cannot stat.
          fix: (yield* succeeds("winget", ["--version"]))
            ? {
                type: "command",
                command: "winget install --id Git.Git -e --source winget",
                needsAdmin: false,
              }
            : { type: "download", url: "https://git-scm.com/download/win" },
        });
      }
      const needsNpm = providers.some(
        (provider) =>
          provider.driver === "opencode" && !provider.installed && provider.setup?.canInstall,
      );
      if (needsNpm && !(yield* onPath("npm"))) {
        missing.push({
          kind: "npm",
          fix: { type: "download", url: "https://nodejs.org/en/download" },
        });
      }
      return missing;
    }
    return [];
  });

  // PATH is re-read first so a tool installed since launch counts. A burst of checks, such as
  // every client refocusing at once, shares one probe.
  const check = yield* refreshWindowsPath().pipe(
    Effect.andThen(refreshPathFromLoginShell()),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.ignore,
    Effect.andThen(probe()),
    Effect.map((missing) => ({ missing })),
    Effect.cachedWithTTL(Duration.seconds(2)),
  );

  return HostPrerequisites.of({ check });
});

export const layer = Layer.effect(HostPrerequisites, make);
