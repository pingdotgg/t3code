import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const SETUP_SUBCOMMAND = "browser setup";

export const NO_SANDBOX_SIGNATURE = "No usable sandbox";
/** What chrome-headless-shell prints itself when started sandboxed as root. */
const ROOT_SANDBOX_SIGNATURE = "Running as root without --no-sandbox";

export const sandboxDisabled = (env: Readonly<Record<string, string | undefined>>) =>
  env.T3CODE_SERVER_BROWSER_SANDBOX === "0";

export class PreviewBrowserPathError extends Schema.TaggedError<PreviewBrowserPathError>()(
  "PreviewBrowserPathError",
  {},
) {
  override get message(): string {
    return "T3CODE_BROWSER_PATH must be an absolute path to an executable file.";
  }
}

class PreviewBrowserUnusableError extends Schema.TaggedError<PreviewBrowserUnusableError>()(
  "PreviewBrowserUnusableError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "This host cannot run the browser. Set T3CODE_BROWSER_PATH to a working Chromium-compatible executable and restart T3.";
  }
}

export const resolveExecutable = Effect.fn("PreviewBrowserHost.resolveExecutable")(function* (
  configured: string,
) {
  const path = yield* Path.Path;
  const executable = path.isAbsolute(configured) ? yield* resolveCommandPath(configured) : null;
  if (executable === null) {
    return yield* new PreviewBrowserPathError();
  }
  return executable;
});

/** Set on Ubuntu 23.10+: unprivileged user namespaces need an AppArmor profile. */
const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

/** Match Ubuntu's Chrome profile; unconfined adds nothing beyond userns. */
const appArmorProfile = (name: string, target: string) => ({
  path: `/etc/apparmor.d/${name}`,
  content: `# Written by \`t3 browser setup\`: lets T3 Code's headless browser use Chrome's sandbox.
abi <abi/4.0>,
include <tunables/global>

profile ${name} ${target} flags=(unconfined) {
  userns,

  include if exists <local/${name}>
}
`,
});

export const DEFAULT_PROFILE = appArmorProfile(
  "t3-chrome-headless-shell",
  "/**/tools/chrome-headless-shell/*/*/chrome-headless-shell",
);

export const browserConfig = (env: NodeJS.ProcessEnv) => {
  const configured = env.T3CODE_BROWSER_PATH?.trim() || undefined;
  // T3's profile only covers the browser it installs.
  return { configured, profile: configured ? undefined : DEFAULT_PROFILE };
};

/** Ubuntu 24.04 and Debian 13 use some t64 library names; choose names available through apt. */
export const DEBIAN_PACKAGES: ReadonlyArray<ReadonlyArray<string>> = [
  ["libnss3"],
  ["libglib2.0-0t64", "libglib2.0-0"],
  ["libatk1.0-0t64", "libatk1.0-0"],
  ["libatk-bridge2.0-0t64", "libatk-bridge2.0-0"],
  ["libatspi2.0-0t64", "libatspi2.0-0"],
  ["libdbus-1-3"],
  ["libx11-6"],
  ["libxcb1"],
  ["libxcomposite1"],
  ["libxdamage1"],
  ["libxext6"],
  ["libxfixes3"],
  ["libxrandr2"],
  ["libxkbcommon0"],
  ["libgbm1"],
  ["libasound2t64", "libasound2"],
  ["libexpat1"],
];

export class PreviewBrowserSandboxError extends Schema.TaggedError<PreviewBrowserSandboxError>()(
  "PreviewBrowserSandboxError",
  { setupCommand: Schema.optionalKey(Schema.String), profilePath: Schema.optional(Schema.String) },
) {
  override get message(): string {
    if (this.setupCommand === undefined) {
      if (!this.profilePath) {
        return "The configured browser could not start its sandbox. Check its sandbox policy on the host.";
      }
      return `Chrome's sandbox cannot start. Check the host's user namespace policy. In Incus or LXC, check the container's host too. If AppArmor restricts user namespaces, ask the administrator to install T3's profile on that host, then run apparmor_parser -r ${this.profilePath}.`;
    }
    return `This host blocks the sandbox T3's browser runs in (AppArmor on Ubuntu 23.10+). Run \`${this.setupCommand}\` on the host once to allow it, then try again.`;
  }
}

export class PreviewBrowserLibrariesError extends Schema.TaggedError<PreviewBrowserLibrariesError>()(
  "PreviewBrowserLibrariesError",
  { setupCommand: Schema.optionalKey(Schema.String), libraries: Schema.Array(Schema.String) },
) {
  override get message(): string {
    if (this.setupCommand === undefined) {
      return `The configured browser is missing ${this.libraries.join(", ")}. Install them on the host.`;
    }
    return `This host is missing libraries T3's browser needs (${this.libraries.join(", ")}). Run \`${this.setupCommand}\` on the host to install them, then try again.`;
  }
}

/** Chrome will not start its sandbox as root (crbug.com/638180), which no host setup fixes. */
export class PreviewBrowserRootError extends Schema.TaggedError<PreviewBrowserRootError>()(
  "PreviewBrowserRootError",
  {},
) {
  override get message(): string {
    return "T3 server is running as root; Chrome's sandbox cannot start. Run T3 as a nonroot user. Otherwise set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the T3 server's environment and restart the server; this disables Chrome's sandbox. Manual: `T3CODE_SERVER_BROWSER_SANDBOX=0 t3 serve`. Systemd: add `Environment=T3CODE_SERVER_BROWSER_SANDBOX=0` under `[Service]`, reload systemd, then restart the service. `t3 browser setup` cannot fix root sandboxing.";
  }
}

export const PreviewBrowserHostError = Schema.Union([
  PreviewBrowserPathError,
  PreviewBrowserSandboxError,
  PreviewBrowserLibrariesError,
  PreviewBrowserRootError,
]);
export type PreviewBrowserHostError = typeof PreviewBrowserHostError.Type;

const MISSING_LIBRARY = /^\s*(\S+) => not found$/gm;
const LOADER_ERROR = /error while loading shared libraries: ([^:\s]+)/;

export const diagnoseLaunchFailure = Effect.fn("PreviewBrowserHost.diagnoseLaunchFailure")(
  function* (input: {
    readonly executable: string;
    readonly output: string;
    readonly setupCommand: string;
  }) {
    if (input.output.includes(ROOT_SANDBOX_SIGNATURE)) return new PreviewBrowserRootError();
    const { configured, profile } = browserConfig(yield* HostProcess.Environment);
    if (input.output.includes(NO_SANDBOX_SIGNATURE)) {
      // Playwright reports Chrome's refusal to sandbox as root as a sandbox failure too.
      if ((yield* HostProcess.UserId) === 0) return new PreviewBrowserRootError();
      return new PreviewBrowserSandboxError(
        (yield* sandboxBlocked)
          ? { setupCommand: input.setupCommand }
          : { profilePath: profile?.path },
      );
    }
    if ((yield* HostProcess.Platform) !== "linux") return undefined;
    const libraries = yield* missingLibraries(input.executable).pipe(
      Effect.orElseSucceed(() => []),
    );
    return libraries.length === 0
      ? undefined
      : new PreviewBrowserLibrariesError({
          ...(configured ? {} : { setupCommand: input.setupCommand }),
          libraries,
        });
  },
);

const probeVersion = Effect.fn("PreviewBrowserHost.probeVersion")(
  function* (executable: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(executable, ["--version"], { stdin: "ignore", forceKillAfter: "1 second" }),
    );
    return yield* Effect.all(
      [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: 2 },
    );
  },
  Effect.scoped,
  Effect.timeout("5 seconds"),
  Effect.mapError((cause) => new PreviewBrowserUnusableError({ cause })),
);

export const browserVersion = Effect.fn("PreviewBrowserHost.browserVersion")(
  function* (executable: string) {
    // Windows Chrome can open a window instead of printing its version.
    if ((yield* HostProcess.Platform) === "win32") return undefined;
    const [output, exitCode] = yield* probeVersion(executable);
    return exitCode === 0
      ? output.match(
          /^(?:Google Chrome(?: for Testing)?|Chromium|HeadlessChrome) (\d+\.\d+\.\d+\.\d+)\b/m,
        )?.[1]
      : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

/** Detect missing libraries with --version; ldd can report misses that NixOS nix-ld provides. */
export const missingLibraries = Effect.fn("PreviewBrowserHost.missingLibraries")(function* (
  executable: string,
) {
  const [output, exitCode] = yield* probeVersion(executable);
  if (exitCode === 0) return [];
  const loaderError = LOADER_ERROR.exec(output)?.[1];
  if (loaderError === undefined) return yield* new PreviewBrowserUnusableError({});
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ldd = yield* spawner
    .string(ChildProcess.make("ldd", [executable], { stdin: "ignore" }), { includeStderr: true })
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ""),
    );
  const listed = [...ldd.matchAll(MISSING_LIBRARY)].map((match) => match[1]!);
  return listed.length > 0 ? listed : [loaderError];
});

export const usernsRestricted = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(USERNS_RESTRICTION).pipe(
    Effect.map((value) => value.trim() === "1"),
    Effect.orElseSucceed(() => false),
  );
}).pipe(Effect.withSpan("PreviewBrowserHost.usernsRestricted"));

/** A profile on disk can still be unloaded; only a failed launch shows that without root. */
export const sandboxBlocked = Effect.gen(function* () {
  const { profile } = browserConfig(yield* HostProcess.Environment);
  if (!profile) return false;
  if (!(yield* usernsRestricted)) return false;
  const fs = yield* FileSystem.FileSystem;
  return !(yield* fs.exists(profile.path).pipe(Effect.orElseSucceed(() => false)));
}).pipe(Effect.withSpan("PreviewBrowserHost.sandboxBlocked"));
