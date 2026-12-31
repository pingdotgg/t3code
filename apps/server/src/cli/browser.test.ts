import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import { browserCommand, openBrowserUrl } from "./browser.ts";

const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const BROWSER_ROOT = "/home/me/.t3/tools/chrome-headless-shell";
const BROWSER = `${BROWSER_ROOT}/linux64/154/chrome-headless-shell`;
const HOST_BROWSER = process.execPath.replaceAll("\\", "/");
const MISSING_AUDIO_LIBRARY =
  "error while loading shared libraries: libasound.so.2: cannot open shared object file\n";

const notFound = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
  });

/** A French-locale Ubuntu host with the browser installed. */
const runSetup = (input: {
  readonly profile: string | undefined;
  readonly missingFonts?: boolean;
  readonly versionError?: string;
  readonly nonroot?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly launchError?: string;
}) => {
  const environment = {
    SUDO_USER: input.nonroot ? undefined : "me",
    LC_ALL: "fr_FR.UTF-8",
    ...input.env,
  };
  const files = new Map([
    [USERNS_RESTRICTION, input.versionError ? "0\n" : "1\n"],
    [BROWSER, ""],
    ["/usr/bin/apt-get", ""],
  ]);
  if (input.profile !== undefined) {
    files.set(PreviewBrowserHost.DEFAULT_PROFILE.path, input.profile);
  }
  const directories = new Map([
    [BROWSER_ROOT, ["linux64"]],
    [`${BROWSER_ROOT}/linux64`, ["154"]],
  ]);
  const commands: Array<string> = [];
  const fileSystem = FileSystem.makeNoop({
    exists: (path) => Effect.succeed(files.has(path)),
    readFileString: (path) => {
      const content = files.get(path);
      return content === undefined
        ? Effect.fail(notFound("readFileString", path))
        : Effect.succeed(content);
    },
    readDirectoryEntries: (path) => {
      const entries = directories.get(path);
      return entries === undefined
        ? Effect.fail(notFound("readDirectoryEntries", path))
        : Effect.succeed(entries.map((name) => ({ name, type: "Directory" as const })));
    },
    writeFileString: (path, content) => Effect.sync(() => void files.set(path, content)),
  });
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (command._tag !== "StandardCommand") throw new Error("Expected a standard command");
      const { command: name, args, options } = command;
      commands.push([name, ...args].join(" "));
      let output = "";
      if (name === "fc-match" && !input.missingFonts) output = "/usr/share/fonts/sans.ttf";
      const isBrowser = name === BROWSER || name === input.env?.T3CODE_BROWSER_PATH;
      if (isBrowser) output = input.versionError ?? "Chrome 154\n";
      if (name === "apt-cache") {
        const locale = options.env?.LC_ALL ?? environment.LC_ALL;
        const field = locale === "C" ? "Candidate:" : "Candidat :";
        output = args
          .slice(1)
          .map((pkg) => `${pkg}:\n  ${field} ${pkg === "libasound2" ? "1.2.8-1" : "(none)"}\n`)
          .join("");
      }
      const launching = args.includes("about:blank");
      const stderr = launching ? (input.launchError ?? "") : "";
      if (launching) output = stderr ? "" : "<html><head></head><body></body></html>";
      const code = ChildProcessSpawner.ExitCode(
        isBrowser && !launching && input.versionError ? 127 : stderr ? 1 : 0,
      );
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(output)),
        stderr: Stream.make(new TextEncoder().encode(stderr)),
        all: Stream.make(new TextEncoder().encode(output + stderr)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return Effect.gen(function* () {
    yield* Command.runWith(browserCommand, { version: packageJson.version })([
      "setup",
      "--base-dir",
      "/home/me/.t3",
    ]);
    return {
      output: (yield* TestConsole.logLines).join("\n"),
      commands,
      profile: files.get(PreviewBrowserHost.DEFAULT_PROFILE.path),
      launches: commands.filter((command) => command.includes("about:blank")),
      loads: commands.filter((command) => command.startsWith("apparmor_parser")),
      aptCacheCalls: commands.filter((command) => command.startsWith("apt-cache ")),
      audioPackages: commands
        .find((command) => command.startsWith("apt-get install "))
        ?.split(" ")
        .filter((arg) => arg.startsWith("libasound")),
    };
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.UserId, input.nonroot ? 1000 : 0),
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provide(input.env?.T3CODE_BROWSER_PATH ? NodePath.layer : NodePath.layerPosix),
    Effect.updateService(FileSystem.FileSystem, (fs) => ({ ...fileSystem, stat: fs.stat })),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        Layer.fresh(TestConsole.layer),
      ),
    ),
  );
};

const LOAD = `apparmor_parser -r ${PreviewBrowserHost.DEFAULT_PROFILE.path}`;
const PROBE = `${BROWSER} --headless --dump-dom about:blank`;

it.effect("checks a configured browser as root but never through sudo", () =>
  Effect.gen(function* () {
    const env = { T3CODE_BROWSER_PATH: HOST_BROWSER, T3CODE_SERVER_BROWSER_SANDBOX: "0" };
    const sudo = yield* runSetup({ profile: undefined, env });
    expect(sudo.commands).toEqual([]);
    expect(sudo.profile).toBeUndefined();

    const error = yield* Effect.flip(
      runSetup({
        profile: undefined,
        env: { ...env, SUDO_USER: undefined },
        versionError: MISSING_AUDIO_LIBRARY,
      }),
    );
    expect(error).toMatchObject({
      _tag: "PreviewBrowserLibrariesError",
      libraries: ["libasound.so.2"],
    });
  }),
);

it.effect("leaves sandbox policy to the host for a configured browser", () =>
  Effect.gen(function* () {
    const result = yield* runSetup({
      profile: undefined,
      nonroot: true,
      env: { T3CODE_BROWSER_PATH: HOST_BROWSER },
      launchError: "No usable sandbox!",
    });
    expect(result.launches).toEqual([`${HOST_BROWSER} --headless --dump-dom about:blank`]);
    expect(result.output).toContain("configured browser");
    expect(result.output).not.toMatch(/sudo|apparmor_parser/);
  }),
);

it.effect.each([
  { label: "configured", nonroot: true, env: { T3CODE_BROWSER_PATH: HOST_BROWSER } },
  { label: "managed", nonroot: false, env: {} },
])("reports a failed $label browser probe even when fonts are missing", ({ nonroot, env }) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      runSetup({
        profile: undefined,
        nonroot,
        env,
        missingFonts: true,
        versionError: "Cannot start Chrome",
      }),
    );
    expect(error).toMatchObject({ _tag: "PreviewBrowserUnusableError" });
  }),
);

it.effect.each([true, false])(
  "reports a blocked sandbox despite an installed profile (nonroot: %s)",
  (nonroot) =>
    Effect.gen(function* () {
      const result = yield* runSetup({
        profile: PreviewBrowserHost.DEFAULT_PROFILE.content,
        nonroot,
        launchError: "[FATAL] No usable sandbox!",
      });
      expect(result.output).not.toContain("ready");
      expect(result.output).not.toContain("browser setup");
      expect(result.output).toContain("container's host");
      expect(result.output).toContain(PreviewBrowserHost.DEFAULT_PROFILE.path);
      expect(result.loads).toEqual(nonroot ? [] : [LOAD]);
      expect(result.launches).toEqual([nonroot ? PROBE : `runuser -u me -- ${PROBE}`]);
    }),
);

it.effect("reports ready when the same nonroot browser starts with its sandbox", () =>
  Effect.gen(function* () {
    const result = yield* runSetup({
      profile: PreviewBrowserHost.DEFAULT_PROFILE.content,
      nonroot: true,
    });
    expect(result.output).toContain("This host is ready for T3's browser.");
    expect(result.launches).toEqual([PROBE]);
    expect(result.loads).toEqual([]);
  }),
);

it.effect("does not mistake an unrelated Chrome failure for readiness or a sandbox denial", () =>
  Effect.gen(function* () {
    const result = yield* runSetup({
      profile: PreviewBrowserHost.DEFAULT_PROFILE.content,
      nonroot: true,
      launchError: "Failed to create a temporary directory",
    });
    expect(result.output).toContain("Could not verify");
    expect(result.output).not.toMatch(/ready|container|browser setup/);
  }),
);

it.effect.each([
  {
    label: "writes and loads a missing profile",
    profile: undefined,
    written: PreviewBrowserHost.DEFAULT_PROFILE.content,
    said: "Wrote and loaded",
  },
])("t3 browser setup as root $label", (input) =>
  Effect.gen(function* () {
    const result = yield* runSetup({ profile: input.profile });
    expect(result.loads).toEqual([LOAD]);
    expect(result.profile).toBe(input.written);
    expect(result.output).toContain(input.said);
    expect(result.output).toContain("This host is ready for T3's browser.");
  }),
);

it.effect("t3 browser setup asks apt once, only about libraries with a t64 alternative", () =>
  Effect.gen(function* () {
    const result = yield* runSetup({
      profile: PreviewBrowserHost.DEFAULT_PROFILE.content,
      versionError: MISSING_AUDIO_LIBRARY,
    });
    expect(result.aptCacheCalls).toEqual([
      `apt-cache policy ${PreviewBrowserHost.DEBIAN_PACKAGES.filter((names) => names.length > 1)
        .flat()
        .join(" ")}`,
    ]);
    expect(result.audioPackages).toEqual(["libasound2"]);
  }),
);

const OAUTH_URL = "https://github.com/login/device?code=AB&next=/";
const inThread = (url: string) =>
  `Opened in T3 Code's browser. If the page does not load, use this URL: ${url}`;
const onHost = (url: string) =>
  `Opened in this host's default browser. If no page opens, use this URL: ${url}`;
const nowhere = (url: string) => `No browser could open the page. Use this URL: ${url}`;

it.effect.each([
  {
    label: "opens a web page in the terminal's thread",
    env: { T3CODE_THREAD_ID: "thread-1", BROWSER: "/t3/bin/t3-browser" },
    url: OAUTH_URL,
    thread: "app" as const,
    hostFails: false,
    expected: { thread: [OAUTH_URL], host: [], printed: [inThread(OAUTH_URL)] },
  },
  {
    label: "opens on this host when the server says links open there",
    env: { T3CODE_THREAD_ID: "thread-1", BROWSER: "/t3/bin/t3-browser" },
    url: OAUTH_URL,
    thread: "system" as const,
    hostFails: false,
    expected: { thread: [OAUTH_URL], host: [OAUTH_URL], printed: [onHost(OAUTH_URL)] },
  },
  {
    label: "opens on this host when T3 cannot",
    env: { T3CODE_THREAD_ID: "thread-1", BROWSER: "/t3/bin/t3-browser", Browser: "x" },
    url: OAUTH_URL,
    thread: "fails" as const,
    hostFails: false,
    expected: { thread: [OAUTH_URL], host: [OAUTH_URL], printed: [onHost(OAUTH_URL)] },
  },
  {
    label: "opens on this host outside a thread's terminal",
    env: { BROWSER: "/t3/bin/t3-browser" },
    url: OAUTH_URL,
    thread: "app" as const,
    hostFails: false,
    expected: { thread: [], host: [OAUTH_URL], printed: [onHost(OAUTH_URL)] },
  },
  ...["file:///tmp/report.html", "javascript:alert(1)", "example.com"].map((url) => ({
    label: `leaves ${url} to this host`,
    env: { T3CODE_THREAD_ID: "thread-1" },
    url,
    thread: "app" as const,
    hostFails: false,
    expected: { thread: [], host: [url], printed: [onHost(url)] },
  })),
  {
    label: "prints the URL when no browser can open it",
    env: { T3CODE_THREAD_ID: "thread-1" },
    url: OAUTH_URL,
    thread: "fails" as const,
    hostFails: true,
    expected: { thread: [OAUTH_URL], host: [OAUTH_URL], printed: [nowhere(OAUTH_URL)] },
  },
])("t3 browser open $label", (input) =>
  Effect.gen(function* () {
    const thread: Array<string> = [];
    const host: Array<string> = [];
    yield* openBrowserUrl({
      url: input.url,
      openInThread: (threadId: ThreadId, url) =>
        Effect.gen(function* () {
          expect(threadId).toBe("thread-1");
          thread.push(url);
          if (input.thread === "fails") return yield* Effect.fail("unreachable");
          return input.thread;
        }),
      openOnHost: (url) =>
        Effect.gen(function* () {
          // The host opener must not hand the URL back to this command through $BROWSER.
          const env = yield* HostProcess.Environment;
          expect(Object.keys(env).filter((key) => key.toUpperCase() === "BROWSER")).toEqual([]);
          host.push(url);
          if (input.hostFails) return yield* Effect.fail("no opener");
        }),
    }).pipe(Effect.provideService(HostProcess.Environment, input.env));
    expect({ thread, host, printed: yield* TestConsole.errorLines }).toEqual(input.expected);
  }).pipe(Effect.provide(Layer.fresh(TestConsole.layer))),
);
