import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentPreviewOpenUrl } from "@t3tools/contracts/environmentHttp";
import type { BrowserLinkTarget } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import {
  authLocationFlags,
  baseDirFlag,
  type CliAuthLocationFlags,
  resolveCliAuthConfig,
} from "./config.ts";
import { resolveRootCliCommand } from "./invocation.ts";
import { serverClient } from "./runningServer.ts";
import { ThreadServerNotRunningError } from "./thread.ts";

export class BrowserSetupStepError extends Schema.TaggedError<BrowserSetupStepError>()(
  "BrowserSetupStepError",
  { step: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `Could not ${this.step}: ${this.detail}`;
  }
}

const runStep = Effect.fn("browserSetup.runStep")(function* (
  step: string,
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(command, args, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }),
    )
    .pipe(Effect.mapError((cause) => new BrowserSetupStepError({ step, detail: String(cause) })));
  if (exitCode !== 0) {
    return yield* new BrowserSetupStepError({ step, detail: `${command} exited with ${exitCode}` });
  }
});

/** Under sudo, an unspecified home uses the invoking user's ~/.t3. */
const setupBaseDir = Effect.fn("browserSetup.baseDir")(function* (explicit: Option.Option<string>) {
  const env = yield* HostProcess.Environment;
  const raw = Option.getOrUndefined(explicit) ?? env.T3CODE_HOME;
  if (raw !== undefined || env.SUDO_USER === undefined) return yield* resolveBaseDir(raw);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const entry = yield* spawner
    .string(
      ChildProcess.make("getent", ["passwd", env.SUDO_USER], { stdin: "ignore", stderr: "ignore" }),
    )
    .pipe(Effect.orElseSucceed(() => ""));
  const home = entry.trim().split(":")[5];
  const path = yield* Path.Path;
  return home ? path.join(home, ".t3") : yield* resolveBaseDir(undefined);
});

// One `apt-cache policy` call for every name: each call loads the whole package cache, which takes about a second.
const aptOffered = Effect.fn("browserSetup.aptOffered")(function* (names: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const policy = yield* spawner
    .string(
      ChildProcess.make("apt-cache", ["policy", ...names], {
        stdin: "ignore",
        stderr: "ignore",
        env: { LC_ALL: "C" },
        extendEnv: true,
      }),
    )
    .pipe(Effect.orElseSucceed(() => ""));
  const offered = new Set<string>();
  let current: string | undefined;
  for (const line of policy.split("\n")) {
    const header = /^(\S+?)(?::\S+)?:$/.exec(line);
    if (header) {
      current = header[1];
      continue;
    }
    const candidate = /^\s+Candidate:\s*(\S+)/.exec(line)?.[1];
    if (current !== undefined && candidate !== undefined && candidate !== "(none)") {
      offered.add(current);
    }
  }
  return offered;
});

const installedBrowser = Effect.fn("browserSetup.installedBrowser")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(baseDir, "tools", "chrome-headless-shell");
  // Shared homes can retain an older release. Check the one the server launches first.
  const release = PreviewBrowser.previewBrowserRelease("linux", yield* HostProcess.Architecture);
  if (release) {
    const current = path.join(root, release.platform, release.version, "chrome-headless-shell");
    if (yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false)))
      return Option.some(current);
  }
  for (const platform of yield* fs.readDirectoryEntries(root).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed(() => []),
  )) {
    for (const version of yield* fs.readDirectoryEntries(path.join(root, platform)).pipe(
      Effect.map(directoryCandidateNames),
      Effect.orElseSucceed(() => []),
    )) {
      const executable = path.join(root, platform, version, "chrome-headless-shell");
      if (yield* fs.exists(executable).pipe(Effect.orElseSucceed(() => false))) {
        return Option.some(executable);
      }
    }
  }
  return Option.none<string>();
});

/**
 * Chrome starts without fonts, but pages then render no text. Without
 * fontconfig there is no `fc-match` at all, which counts as no font.
 */
const fontAvailable = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const font = yield* spawner
    .string(
      ChildProcess.make("fc-match", ["--format=%{file}", "sans-serif"], {
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ""),
    );
  return font.trim() !== "";
}).pipe(Effect.withSpan("browserSetup.fontAvailable"));

const FONT_PACKAGES = ["fontconfig", "fonts-liberation"];
const SANDBOX_UNVERIFIED =
  "Could not verify Chrome's sandbox. Try opening a browser tab as the T3 server user.";

// A profile on disk (even one loaded in a guest) doesn't prove the host permits Chrome's sandbox.
const checkSandbox = Effect.fn("browserSetup.checkSandbox")(function* (
  executable: string,
  sudoUser: string | undefined,
  profilePath: string | undefined,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const args = ["--headless", "--dump-dom", "about:blank"];
  const child = yield* spawner.spawn(
    ChildProcess.make(
      sudoUser ? "runuser" : executable,
      sudoUser ? ["-u", sudoUser, "--", executable, ...args] : args,
      { stdin: "ignore", forceKillAfter: "2 seconds" },
    ),
  );
  const output = yield* child.all.pipe(Stream.decodeText(), Stream.mkString);
  if (output.includes(PreviewBrowserHost.NO_SANDBOX_SIGNATURE)) {
    return new PreviewBrowserHost.PreviewBrowserSandboxError({ profilePath }).message;
  }
  const status = yield* child.exitStatus;
  return status._tag === "Exited" && status.code === 0
    ? "This host is ready for T3's browser."
    : SANDBOX_UNVERIFIED;
});

const browserSetupCommand = Command.make("setup", { baseDir: baseDirFlag }).pipe(
  Command.withDescription(
    "Set up this Linux host for T3's browser: allow Chrome's sandbox and install its libraries and fonts.",
  ),
  Command.withHandler(({ baseDir }) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") {
        return yield* Console.log("Nothing to set up: T3's browser runs as is on this system.");
      }
      const fs = yield* FileSystem.FileSystem;
      const isRoot = (yield* HostProcess.UserId) === 0;
      const env = yield* HostProcess.Environment;
      const sudoUser = isRoot && env.SUDO_USER !== "root" ? env.SUDO_USER : undefined;
      const sandboxDisabled = PreviewBrowserHost.sandboxDisabled(env);
      const { configured, profile } = PreviewBrowserHost.browserConfig(env);
      // Never run a user's configured executable through sudo.
      if (!profile && sudoUser) {
        return yield* Console.log(
          "Run `t3 browser setup` as the server user to check T3CODE_BROWSER_PATH.",
        );
      }
      const baseDirPath = yield* setupBaseDir(baseDir);
      const browser = configured
        ? Option.some(yield* PreviewBrowserHost.resolveExecutable(configured))
        : yield* installedBrowser(baseDirPath);
      const probe = yield* Effect.result(
        Option.isSome(browser) && (!configured || !isRoot || sandboxDisabled)
          ? PreviewBrowserHost.missingLibraries(browser.value)
          : Effect.succeed([]),
      );
      // Finish host setup before reporting a failed browser probe.
      const checkProbe = Effect.asVoid(Effect.fromResult(probe));
      const missing = Result.isSuccess(probe) ? probe.success : [];
      const needsFonts = !(yield* fontAvailable);
      if (!profile) {
        if (missing.length > 0) {
          return yield* new PreviewBrowserHost.PreviewBrowserLibrariesError({ libraries: missing });
        }
        if (needsFonts) {
          yield* Console.log(
            "Install fontconfig and system fonts on the host, then run this again.",
          );
          return yield* checkProbe;
        }
      }
      // The kernel can lack a profile that is on disk, as on a host restored from an image,
      // and only root can read the loaded list, so root reloads it on every run.
      const needsProfile =
        profile &&
        (yield* isRoot ? PreviewBrowserHost.usernsRestricted : PreviewBrowserHost.sandboxBlocked);
      const hasApt = yield* fs.exists("/usr/bin/apt-get").pipe(Effect.orElseSucceed(() => false));

      if (!isRoot && (needsProfile || missing.length > 0 || needsFonts)) {
        // sudo resets the environment, so a chosen home has to be on the command line.
        const setupCommand = yield* resolveRootCliCommand(
          PreviewBrowserHost.SETUP_SUBCOMMAND,
          Option.isSome(baseDir) || env.T3CODE_HOME !== undefined
            ? ["--base-dir", baseDirPath]
            : [],
        );
        if (profile && needsProfile) {
          yield* Console.log(
            `This host blocks the sandbox T3's browser runs in. Setup installs an AppArmor profile at ${profile.path} that allows it.`,
          );
        }
        if (missing.length > 0) {
          yield* Console.log(`T3's browser is missing ${missing.join(", ")}; setup installs them.`);
        }
        if (needsFonts) {
          yield* Console.log(
            "T3's browser needs fontconfig and system fonts; setup installs them.",
          );
        }
        return yield* Console.log(`\nThis needs root. Run:\n\n  ${setupCommand}\n`);
      }

      if (profile && needsProfile) {
        // An existing profile may carry an administrator's edits, so it is reloaded as is.
        const profileOnDisk = yield* fs
          .exists(profile.path)
          .pipe(Effect.orElseSucceed(() => false));
        if (!profileOnDisk) {
          yield* fs.writeFileString(profile.path, profile.content).pipe(
            Effect.mapError(
              (cause) =>
                new BrowserSetupStepError({
                  step: `write ${profile.path}`,
                  detail: cause.message,
                }),
            ),
          );
        }
        yield* runStep("load the AppArmor profile", "apparmor_parser", ["-r", profile.path]);
        yield* Console.log(
          `${profileOnDisk ? "Reloaded" : "Wrote and loaded"} the AppArmor profile at ${profile.path}.`,
        );
      }

      if ((missing.length > 0 || needsFonts) && !hasApt) {
        if (missing.length > 0) {
          yield* Console.log(
            `T3's browser is missing ${missing.join(", ")}. Install them with your package manager, then run this again.`,
          );
        }
        if (needsFonts) {
          yield* Console.log(
            "T3's browser needs fontconfig and system fonts. Install them with your package manager, then run this again.",
          );
        }
        return yield* checkProbe;
      }
      if (missing.length > 0 || needsFonts) {
        yield* runStep("refresh the package lists", "apt-get", ["update"]);
      }

      if (missing.length > 0) {
        const offered = yield* aptOffered(
          PreviewBrowserHost.DEBIAN_PACKAGES.filter((names) => names.length > 1).flat(),
        );
        const packages = PreviewBrowserHost.DEBIAN_PACKAGES.map(
          (names) => names.find((name) => offered.has(name)) ?? names[0]!,
        );
        yield* runStep("install the browser's libraries", "apt-get", [
          "install",
          "-y",
          "--no-install-recommends",
          ...packages,
        ]);
        yield* Console.log("Installed the browser's libraries.");
      }

      if (needsFonts) {
        yield* runStep("install the browser's fonts", "apt-get", [
          "install",
          "-y",
          "--no-install-recommends",
          ...FONT_PACKAGES,
        ]);
        if (!(yield* fontAvailable)) {
          yield* Console.log(
            "Font packages are installed, but Fontconfig still finds no system font. Check its configuration and run setup again.",
          );
          return yield* checkProbe;
        }
        yield* Console.log(
          "Installed the browser's fonts. Restart the T3 server if browser tabs were already open.",
        );
      }

      yield* checkProbe;
      if (isRoot && !sudoUser && !sandboxDisabled) {
        return yield* Console.log(new PreviewBrowserHost.PreviewBrowserRootError().message);
      }
      if (Option.isNone(browser)) {
        return yield* Console.log(
          "T3's browser installs on first use. If it then reports missing libraries, run this again.",
        );
      }
      if (sandboxDisabled) {
        return yield* Console.log("Chrome's sandbox is disabled in this environment.");
      }
      const result = yield* checkSandbox(browser.value, sudoUser, profile?.path).pipe(
        Effect.scoped,
        Effect.timeout("15 seconds"),
        Effect.orElseSucceed(() => SANDBOX_UNVERIFIED),
      );
      yield* Console.log(result);
    }),
  ),
);

const isPreviewOpenUrl = Schema.is(EnvironmentPreviewOpenUrl);
// Past this the server may still open the page, so the fallback can show it twice.
const OPEN_IN_THREAD_TIMEOUT = "30 seconds";

/**
 * Opens `url` in the browser of the thread whose terminal runs this command. A page T3's browser
 * can't take, a server that answers `"system"`, or a failure to reach it goes to this host's
 * browser. No path can confirm a page is shown, so it always prints the URL and succeeds.
 */
export const openBrowserUrl = Effect.fn("cli.browser.open")(function* <E1, R1, E2, R2>(input: {
  readonly url: string;
  readonly openInThread: (
    threadId: ThreadId,
    url: string,
  ) => Effect.Effect<BrowserLinkTarget, E1, R1>;
  readonly openOnHost: (url: string) => Effect.Effect<void, E2, R2>;
}) {
  const env = yield* HostProcess.Environment;
  const threadId = env[AGENT_THREAD_ENV]?.trim();
  if (threadId && isPreviewOpenUrl(input.url)) {
    const opened = yield* Effect.exit(input.openInThread(ThreadId.make(threadId), input.url));
    if (Exit.isSuccess(opened) && opened.value === "app") {
      return yield* Console.error(
        `Opened in T3 Code's browser. If the page does not load, use this URL: ${input.url}`,
      );
    }
  }
  // xdg-open hands URLs to $BROWSER, which is this command.
  const hostEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toUpperCase() !== "BROWSER"),
  );
  const launched = yield* Effect.exit(
    input.openOnHost(input.url).pipe(Effect.provideService(HostProcess.Environment, hostEnv)),
  );
  yield* Console.error(
    Exit.isSuccess(launched)
      ? `Opened in this host's default browser. If no page opens, use this URL: ${input.url}`
      : `No browser could open the page. Use this URL: ${input.url}`,
  );
});

const openInThread = Effect.fn("cli.browser.openInThread")(function* (
  flags: CliAuthLocationFlags,
  threadId: ThreadId,
  url: string,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  // Checked before the auth layer starts: that layer creates state, and no server means no state to use.
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
    Effect.provideService(References.MinimumLogLevel, "Error"),
  );
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
  }
  return yield* Effect.gen(function* () {
    const client = yield* serverClient(runtimeState.value.origin, [AuthPreviewOperateScope]);
    const { target } = yield* client.preview.open({ headers: {}, payload: { threadId, url } });
    return target;
  }).pipe(
    Effect.timeout(OPEN_IN_THREAD_TIMEOUT),
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, "Error"),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const browserOpenCommand = Command.make("open", {
  ...authLocationFlags,
  url: Argument.String("url").pipe(Argument.withDescription("The page to open.")),
}).pipe(
  Command.withDescription(
    "Open a URL in the browser of the thread whose terminal runs this, or else in this host's browser.",
  ),
  Command.withHandler(({ url, ...flags }) =>
    Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      yield* openBrowserUrl({
        url,
        openInThread: (threadId, target) => openInThread(flags, threadId, target),
        openOnHost: launcher.launchBrowser,
      });
    }).pipe(Effect.provide(ExternalLauncher.layer)),
  ),
);

export const browserCommand = Command.make("browser").pipe(
  Command.withDescription("Open pages in T3's browser and set it up on this host."),
  Command.withSubcommands([browserSetupCommand, browserOpenCommand]),
);
