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
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

const LINUX_PACKAGE_MANAGERS = ["apt-get", "dnf", "pacman", "zypper", "apk", "brew"] as const;
type LinuxPackageManager = (typeof LINUX_PACKAGE_MANAGERS)[number];

const LINUX_INSTALL: Record<LinuxPackageManager, string> = {
  "apt-get": "apt-get install -y",
  dnf: "dnf install -y",
  pacman: "pacman -S --needed --noconfirm",
  zypper: "zypper install -y",
  apk: "apk add",
  brew: "brew install",
};

const DOWNLOADS = {
  gitWindows: "https://git-scm.com/download/win",
  gitLinux: "https://git-scm.com/download/linux",
  curl: "https://curl.se/download.html",
};

type HostPrerequisiteFacts =
  | { readonly platform: "darwin"; readonly developerTools: boolean }
  | {
      readonly platform: "linux";
      readonly git: boolean;
      readonly curl: boolean;
      readonly packageManager: LinuxPackageManager | null;
      // Root, sudo that runs without asking for a password, or neither.
      readonly admin: "root" | "passwordlessSudo" | "password";
    }
  | {
      readonly platform: "win32";
      readonly git: boolean;
      readonly winget: boolean;
      // Claude Code on native Windows runs its shell tools in Git Bash.
      readonly gitBashNeeded: boolean;
      readonly gitBash: boolean;
    }
  | { readonly platform: "other" };

/** What is missing, each with one fix; on macOS the command line tools also bring git. */
function missingHostPrerequisites(facts: HostPrerequisiteFacts): HostPrerequisite[] {
  switch (facts.platform) {
    case "darwin":
      return facts.developerTools
        ? []
        : [
            {
              kind: "developerTools",
              fix: { type: "command", command: "xcode-select --install", needsAdmin: false },
            },
          ];
    case "linux": {
      const linuxFix = (pkg: string, download: string): HostPrerequisite["fix"] => {
        if (facts.packageManager === null) return { type: "download", url: download };
        const sudo = facts.packageManager !== "brew" && facts.admin !== "root";
        return {
          type: "command",
          command: `${sudo ? "sudo " : ""}${LINUX_INSTALL[facts.packageManager]} ${pkg}`,
          needsAdmin: sudo && facts.admin !== "passwordlessSudo",
        };
      };
      return [
        ...(facts.git ? [] : [{ kind: "git" as const, fix: linuxFix("git", DOWNLOADS.gitLinux) }]),
        ...(facts.curl ? [] : [{ kind: "curl" as const, fix: linuxFix("curl", DOWNLOADS.curl) }]),
      ];
    }
    case "win32": {
      const fix: HostPrerequisite["fix"] = facts.winget
        ? {
            type: "command",
            command: "winget install --id Git.Git -e --source winget",
            needsAdmin: false,
          }
        : { type: "download", url: DOWNLOADS.gitWindows };
      if (!facts.git) return [{ kind: "git", fix }];
      return facts.gitBashNeeded && !facts.gitBash ? [{ kind: "gitBash", fix }] : [];
    }
    case "other":
      return [];
  }
}

export class HostPrerequisites extends Context.Service<
  HostPrerequisites,
  { readonly check: Effect.Effect<HostPrerequisitesResult> }
>()("t3/environment/HostPrerequisites") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;

  const onPath = Effect.fn("HostPrerequisites.onPath")((executable: string) =>
    isExecutableOnPath(executable).pipe(Effect.orElseSucceed(() => false)),
  );

  // `xcode-select -p` only reads the selected path; running the /usr/bin/git stub instead would
  // open Apple's install dialog unasked.
  const developerToolsInstalled = spawner
    .exitCode(ChildProcess.make("xcode-select", ["-p"], { stdin: "ignore" }))
    .pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.map((code) => code === 0),
      Effect.orElseSucceed(() => false),
      Effect.withSpan("HostPrerequisites.developerToolsInstalled"),
    );

  // `-n` fails instead of prompting, so this never waits on a password.
  const passwordlessSudo = spawner
    .exitCode(ChildProcess.make("sudo", ["-n", "true"], { stdin: "ignore" }))
    .pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.map((code) => code === 0),
      Effect.orElseSucceed(() => false),
      Effect.withSpan("HostPrerequisites.passwordlessSudo"),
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

  const gatherFacts: Effect.Effect<HostPrerequisiteFacts> = Effect.gen(function* () {
    if (platform === "darwin") {
      return { platform, developerTools: yield* developerToolsInstalled };
    }
    if (platform === "linux") {
      let packageManager: LinuxPackageManager | null = null;
      for (const candidate of LINUX_PACKAGE_MANAGERS) {
        if (yield* onPath(candidate)) {
          packageManager = candidate;
          break;
        }
      }
      const git = yield* onPath("git");
      const curl = yield* onPath("curl");
      const root = typeof process.getuid === "function" && process.getuid() === 0;
      // sudo is only asked about when a fix would use it.
      const admin = root
        ? "root"
        : (!git || !curl) &&
            packageManager !== null &&
            packageManager !== "brew" &&
            (yield* passwordlessSudo)
          ? "passwordlessSudo"
          : "password";
      return { platform, git, curl, packageManager, admin };
    }
    if (platform === "win32") {
      const enabled = yield* instances.listInstances;
      const gitBashNeeded = enabled.some(
        (instance) => instance.enabled && instance.driverKind === "claudeAgent",
      );
      return {
        platform,
        git: yield* onPath("git"),
        winget: yield* onPath("winget"),
        gitBashNeeded,
        gitBash: gitBashNeeded ? yield* gitBashInstalled : true,
      };
    }
    return { platform: "other" };
  });

  // PATH is re-read first so a tool installed since launch counts. A burst of checks, such as
  // every client refocusing at once, shares one probe.
  const check = yield* refreshWindowsPath().pipe(
    Effect.andThen(refreshPathFromLoginShell()),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.ignore,
    Effect.andThen(gatherFacts),
    Effect.map((facts) => ({ missing: missingHostPrerequisites(facts) })),
    Effect.cachedWithTTL(Duration.seconds(2)),
  );

  return HostPrerequisites.of({ check });
});

export const layer = Layer.effect(HostPrerequisites, make);
