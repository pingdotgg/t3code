import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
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
import { Command } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import { browserCommand, openBrowserUrl } from "./browser.ts";

const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const BROWSER_ROOT = "/home/me/.t3/tools/chrome-headless-shell";
const BROWSER = `${BROWSER_ROOT}/linux64/154/chrome-headless-shell`;

const notFound = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
  });

/**
 * A French-locale Ubuntu host with the browser installed and a system font: either the userns
 * restriction on, or the restriction off and the browser missing libasound.
 */
const runSetupAsRoot = (input: {
  readonly profile: string | undefined;
  readonly missingAudioLibrary?: boolean;
  readonly offerT64?: boolean;
}) => {
  const environment = { SUDO_USER: "me", LC_ALL: "fr_FR.UTF-8" };
  const files = new Map([
    [USERNS_RESTRICTION, input.missingAudioLibrary ? "0\n" : "1\n"],
    [BROWSER, ""],
    ["/usr/bin/apt-get", ""],
  ]);
  if (input.profile !== undefined) {
    files.set(PreviewBrowserHost.APPARMOR_PROFILE_PATH, input.profile);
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
      if (name === "fc-match") output = "/usr/share/fonts/sans.ttf";
      if (name === BROWSER) {
        output = input.missingAudioLibrary
          ? "error while loading shared libraries: libasound.so.2: cannot open shared object file\n"
          : "Chrome 154\n";
      }
      if (name === "apt-cache" && args[1] === "libasound2") {
        const locale = options.env?.LC_ALL ?? environment.LC_ALL;
        output = locale === "C" ? "Candidate: 1.2.8-1\n" : "Candidat : 1.2.8-1\n";
      }
      if (
        input.offerT64 &&
        name === "apt-cache" &&
        typeof args[1] === "string" &&
        args[1].endsWith("t64")
      ) {
        output = "Candidate: 1.0\n";
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(output)),
        stderr: Stream.empty,
        all: Stream.make(new TextEncoder().encode(output)),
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
      profile: files.get(PreviewBrowserHost.APPARMOR_PROFILE_PATH),
      loads: commands.filter((command) => command.startsWith("apparmor_parser")),
      aptCachePackages: commands
        .filter((command) => command.startsWith("apt-cache policy "))
        .map((command) => command.slice("apt-cache policy ".length)),
      installPackages: commands
        .find((command) => command.startsWith("apt-get install "))
        ?.split(" ")
        .slice(4),
      audioPackages: commands
        .find((command) => command.startsWith("apt-get install "))
        ?.split(" ")
        .filter((arg) => arg.startsWith("libasound")),
    };
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.UserId, 0),
    Effect.provideService(HostProcess.Environment, environment),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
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

const LOAD = `apparmor_parser -r ${PreviewBrowserHost.APPARMOR_PROFILE_PATH}`;

it.effect.each([
  {
    label: "writes and loads a missing profile",
    profile: undefined,
    written: PreviewBrowserHost.APPARMOR_PROFILE,
    said: "Wrote and loaded",
  },
])("t3 browser setup as root $label", (input) =>
  Effect.gen(function* () {
    const result = yield* runSetupAsRoot({ profile: input.profile });
    expect(result.loads).toEqual([LOAD]);
    expect(result.profile).toBe(input.written);
    expect(result.output).toContain(input.said);
    expect(result.output).toContain("This host is ready for T3's browser.");
  }),
);

it.effect.each([
  {
    label: "skips singleton apt-cache probes when t64 packages are offered",
    offerT64: true,
    expectedProbes: PreviewBrowserHost.DEBIAN_PACKAGES.filter((names) => names.length > 1).map(
      (names) => names[0]!,
    ),
    expectedPackages: PreviewBrowserHost.DEBIAN_PACKAGES.map((names) => names[0]!),
  },
  {
    label: "skips singleton apt-cache probes when t64 packages are not offered",
    offerT64: false,
    expectedProbes: PreviewBrowserHost.DEBIAN_PACKAGES.filter((names) => names.length > 1).flat(),
    expectedPackages: PreviewBrowserHost.DEBIAN_PACKAGES.map((names) =>
      names[0] === "libasound2t64" ? "libasound2" : names[0]!,
    ),
  },
])("t3 browser setup $label", (input) =>
  Effect.gen(function* () {
    const result = yield* runSetupAsRoot({
      profile: PreviewBrowserHost.APPARMOR_PROFILE,
      missingAudioLibrary: true,
      offerT64: input.offerT64,
    });
    expect(result.installPackages).toEqual(input.expectedPackages);
    expect(result.aptCachePackages).toEqual(input.expectedProbes);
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
