import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";
import { compareSemverVersions, parseSemver } from "./semver.ts";
import { resolveCommandPath } from "./shell.ts";

const repository = "https://github.com/akshaynexus/akcode/releases/download/pacman-repo";
const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
const upgradeQuiet = { stdin: "ignore", stdout: "ignore", stderr: "inherit" } as const;
const upgradeInteractive = { stdin: "inherit", stdout: "inherit", stderr: "inherit" } as const;

export const isArch = Effect.fn("ArchPacman.isArch")(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const fs = yield* FileSystem.FileSystem;
  return (
    (yield* fs.exists("/etc/arch-release").pipe(Effect.orElseSucceed(() => false))) ||
    (yield* resolveCommandPath("pacman")) !== null
  );
});

const query = Effect.fn("ArchPacman.query")(
  function* (args: readonly string[]) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return (yield* spawner.exitCode(ChildProcess.make("pacman", args, quiet))) === 0;
  },
  Effect.timeout("3 seconds"),
  Effect.orElseSucceed(() => false),
);

export const ownsExecutable = Effect.fn("ArchPacman.ownsExecutable")(function* (appImage?: string) {
  if ((yield* HostProcess.Environment).T3CODE_ARCH_PACMAN === "true") return true;
  const executable = yield* HostProcess.ExecutablePath;
  return (
    (appImage !== undefined && (yield* query(["-Qo", "--", appImage]))) ||
    (yield* query(["-Qo", "--", executable]))
  );
});

const hasDesktop = Effect.fn("ArchPacman.hasDesktop")(function* () {
  const env = yield* HostProcess.Environment;
  if (
    env.DISPLAY ||
    env.WAYLAND_DISPLAY ||
    env.XDG_CURRENT_DESKTOP ||
    env.XDG_SESSION_TYPE === "wayland" ||
    env.XDG_SESSION_TYPE === "x11"
  )
    return true;
  const fs = yield* FileSystem.FileSystem;
  for (const dir of ["/usr/share/wayland-sessions", "/usr/share/xsessions"]) {
    if (
      yield* fs.readDirectory(dir).pipe(
        Effect.map((entries) => entries.length > 0),
        Effect.orElseSucceed(() => false),
      )
    )
      return true;
  }
  return (
    (yield* fs.exists("/opt/akcode/AK-Code.AppImage").pipe(Effect.orElseSucceed(() => false))) ||
    (yield* query(["-Q", "akcode-bin"])) ||
    (yield* query(["-Q", "t3code-bin"]))
  );
});

const isRepoConfigured = Effect.fn("ArchPacman.isRepoConfigured")(
  function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const server = yield* spawner.string(
      ChildProcess.make("pacman-conf", ["--repo", "akcode", "Server"], { stdin: "ignore" }),
    );
    return server.trim() === repository;
  },
  Effect.timeout("3 seconds"),
  Effect.orElseSucceed(() => false),
);

// Only fixed package names and the compiled-in repository cross the privilege boundary.
// pacman-conf resolves Include directives too. Never replace an administrator's different server.
function upgradeScript(desktop: boolean, repoConfigured: boolean) {
  const packages = desktop ? "akcode-cli-bin akcode-bin" : "akcode-cli-bin";
  if (repoConfigured) {
    return `PATH=/usr/bin; exec pacman -Syu --needed --noconfirm ${packages}`;
  }
  return [
    "PATH=/usr/bin",
    "exec 9>>/etc/pacman.conf",
    "flock -n 9",
    "repos=$(pacman-conf --repo-list)",
    'if printf "%s\\n" "$repos" | grep -Fxq akcode; then ' +
      `test "$(pacman-conf --repo akcode Server)" = "${repository}"; ` +
      `else printf "\\n[akcode]\\nSigLevel = Optional TrustAll\\nServer = ${repository}\\n" >&9; fi`,
    `exec pacman -Syu --needed --noconfirm ${packages}`,
  ].join("; ");
}

function satisfiesTargetVersion(installedVersion: string | undefined, targetVersion: string) {
  if (!installedVersion) return false;
  const expected = targetVersion.replaceAll("-", ".");
  if (installedVersion === expected) return true;
  if (parseSemver(installedVersion) !== null && parseSemver(targetVersion) !== null) {
    return compareSemverVersions(installedVersion, targetVersion) >= 0;
  }
  return false;
}

export class ArchUpgradeError extends Schema.TaggedError<ArchUpgradeError>()("ArchUpgradeError", {
  desktop: Schema.Boolean,
  repoConfigured: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    const packages = this.desktop ? "akcode-cli-bin akcode-bin" : "akcode-cli-bin";
    if (this.repoConfigured) {
      return `Pacman could not upgrade AK Code. Run this command in a terminal:\nsudo pacman -Syu --needed --noconfirm ${packages}`;
    }
    return `Pacman could not upgrade AK Code. Run this command in a terminal:\nsudo /usr/bin/sh -ec '${upgradeScript(this.desktop, false)}'`;
  }
}

export class ArchPackageVersionError extends Schema.TaggedError<ArchPackageVersionError>()(
  "ArchPackageVersionError",
  {
    targetVersion: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Pacman did not install AK Code ${this.targetVersion}. Check the [akcode] repository and run \`akcode update\` again.`;
  }
}

export const upgrade = Effect.fn("ArchPacman.upgrade")(function* (
  mode: "desktop" | "server" | "cli",
  targetVersion?: string,
) {
  const desktop = mode === "desktop" || (yield* hasDesktop());
  const repoConfigured = yield* isRepoConfigured();
  const root = (yield* HostProcess.UserId) === 0;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const interactiveCli =
    mode === "cli" && process.stdin.isTTY === true && process.stdout.isTTY === true;
  const packages = desktop ? ["akcode-cli-bin", "akcode-bin"] : ["akcode-cli-bin"];
  const args = repoConfigured
    ? ["/usr/bin/pacman", "-Syu", "--needed", "--noconfirm", ...packages]
    : ["/usr/bin/sh", "-ec", upgradeScript(desktop, false)];
  const command = root
    ? ChildProcess.make(args[0]!, args.slice(1), upgradeQuiet)
    : mode === "desktop"
      ? ChildProcess.make("pkexec", ["--disable-internal-agent", ...args], upgradeQuiet)
      : interactiveCli
        ? ChildProcess.make("sudo", args, upgradeInteractive)
        : ChildProcess.make("sudo", ["-n", ...args], upgradeQuiet);
  const code = yield* spawner
    .exitCode(command)
    .pipe(Effect.mapError((cause) => new ArchUpgradeError({ desktop, repoConfigured, cause })));
  if (code !== 0) return yield* new ArchUpgradeError({ desktop, repoConfigured });
  // GitHub's latest release can advance before the rolling package repository is published.
  if (targetVersion !== undefined) {
    const name = mode === "desktop" ? "akcode-bin" : "akcode-cli-bin";
    const installed = yield* spawner
      .string(ChildProcess.make("pacman", ["-Q", name], { stdin: "ignore" }))
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.mapError((cause) => new ArchPackageVersionError({ targetVersion, cause })),
      );
    const installedVersion = installed.trim().split(/\s+/)[1]?.split("-")[0];
    if (!satisfiesTargetVersion(installedVersion, targetVersion)) {
      return yield* new ArchPackageVersionError({ targetVersion });
    }
  }
});
