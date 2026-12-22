// oxlint-disable effecttsgo/node-builtin-import -- Runs the generated runner in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DesktopSshInstallProgress } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { cliReleaseAssetUrl, cliReleaseDownloadBaseUrl } from "@t3tools/shared/cliRelease";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { captureLauncher, captureLauncherFor, runLauncher } from "./launcherTestHarness.ts";
import * as SshAuth from "./auth.ts";
import { remoteStateKey, targetConnectionKey } from "./command.ts";
import {
  SshCommandError,
  SshLaunchError,
  SshPasswordPromptError,
  SshReadinessError,
} from "./errors.ts";
import * as SshTunnel from "./tunnel.ts";

const isSshCommandError = Schema.is(SshCommandError);

const makeSuccessfulProcess = (stdout: string) => {
  const stdoutStream = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: Stream.empty,
    all: stdoutStream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeRunningProcess = (onKill: () => void) => {
  let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
  const exitCode = Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
    finish = (code) => resume(Effect.succeed(code));
    return Effect.sync(() => {
      finish = null;
    });
  });
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        onKill();
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const testHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
);

const hangingHttpClient = HttpClient.make(() => Effect.never);
const noDownloadHttpClient = HttpClient.make(() => Effect.die("Unexpected download"));

const testNetService = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(true),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
});

function commandArgs(command: ChildProcess.Command): ReadonlyArray<string> {
  return command._tag === "StandardCommand" ? command.args.map(String) : [];
}

const ARCHIVE = { archiveVersion: "1.2.3-preview.20260911.4" } as const;

const captureRemoteScript = Effect.fn("test.captureRemoteScript")(function* (
  runner: SshTunnel.RemoteT3RunnerOptions,
  pairing = false,
) {
  let script = "";
  const capture = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const stdin = command._tag === "StandardCommand" ? command.options.stdin : undefined;
      if (
        stdin &&
        typeof stdin === "object" &&
        "stream" in stdin &&
        Stream.isStream(stdin.stream)
      ) {
        const chunks = yield* Stream.runCollect(stdin.stream);
        script = Array.from(chunks, (chunk) => new TextDecoder().decode(chunk)).join("");
      }
      return makeSuccessfulProcess('{"remotePort":3773,"credential":"pair-token"}\n');
    }),
  );
  const target = { alias: "test", hostname: "test", username: null, port: null };
  if (pairing) {
    yield* SshTunnel.issueRemotePairingToken(target, undefined, runner).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capture),
    );
  } else {
    yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, runner).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capture),
    );
  }
  return script;
});

// The launch's POSIX bootstrap without the account login shell around it, so the
// test machine's login profile cannot move HOME.
const launchStateKey = (command: ChildProcess.Command) =>
  /exec sh -s -- ([^"]+)"/u.exec(commandArgs(command).join(" "))?.[1];

describe("ssh tunnel scripts", () => {
  it.live.each([
    { kind: "managed", downloadFails: false, renamed: false },
    { kind: "external", downloadFails: false, renamed: false },
    { kind: "managed", downloadFails: true, renamed: false },
    { kind: "external", downloadFails: true, renamed: false },
    { kind: "managed", downloadFails: false, renamed: true },
  ])(
    "updates managed servers and leaves external servers running ($kind, $downloadFails, renamed=$renamed)",
    ({ kind, downloadFails, renamed }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-update-test-" });
        const stateKey = yield* remoteStateKey({
          alias: "test",
          hostname: "test",
          username: null,
          port: null,
        });
        const state = `${home}/.t3/ssh-launch/${stateKey}`;
        const previousState = renamed ? `${state}-previous` : state;
        const runtime = `${home}/.t3/runtime/versions/1.2.4`;
        yield* fs.makeDirectory(previousState, { recursive: true });
        yield* fs.makeDirectory(runtime, { recursive: true });
        const previous = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [
            "-e",
            "setInterval(() => {}, 1000)",
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            "3773",
          ]),
        );
        yield* fs.writeFileString(
          `${previousState}/pid`,
          kind === "managed" ? String(previous.pid) : "",
        );
        yield* fs.writeFileString(`${previousState}/port`, "3773");
        yield* fs.writeFileString(`${previousState}/managed`, kind);
        yield* fs.writeFileString(`${previousState}/run-t3.sh`, "previous runner\n");
        yield* fs.writeFileString(`${previousState}/launcher`, "a".repeat(32));
        if (downloadFails) {
          yield* fs.writeFileString(`${state}/pinned-runner.sh`, "previous runner\n");
          yield* fs.chmod(`${state}/pinned-runner.sh`, 0o700);
        }
        yield* fs.writeFileString(`${runtime}/.install-complete`, "1.2.4");
        const runtimeScript = (version: string) => `#!/bin/sh
case "$1" in
  --version) ${downloadFails ? "exit 1" : `echo ${version}`} ;;
  __ssh-helper)
    case "$2" in
      home-owned) exit 1 ;;
      runtime-port)
        if [ -s '${state}/pid' ]; then
          echo "$(cat '${state}/pid') 3773"
        else
          echo '${previous.pid} 3773'
        fi ;;
      wait-ready) exit 0 ;;
      pick-port) echo 3773 ;;
    esac ;;
  serve) exec '${process.execPath}' -e 'setInterval(() => {}, 1000)' "$@" ;;
  auth) echo '{"credential":"pair-token"}' ;;
esac
`;
        yield* fs.writeFileString(`${runtime}/t3`, runtimeScript("1.2.4"));
        yield* fs.chmod(`${runtime}/t3`, 0o700);
        const launchScript = yield* captureRemoteScript({
          archiveVersion: "1.2.4",
          replaceExistingServer: true,
        });
        const child = yield* spawner.spawn(
          ChildProcess.make("sh", ["-s", "--", stateKey, "a".repeat(32)], {
            env: { HOME: home },
            stdin: { stream: Stream.make(new TextEncoder().encode(launchScript)) },
          }),
        );
        const exitCode = yield* child.exitCode;
        const spawnedPid = (yield* fs
          .readFileString(`${state}/pid`)
          .pipe(Effect.orElseSucceed(() => ""))).trim();
        if (spawnedPid && spawnedPid !== String(previous.pid)) {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              try {
                process.kill(Number(spawnedPid), "SIGTERM");
              } catch {
                /* The fixture may already have exited. */
              }
            }),
          );
        }
        const rejected = downloadFails || kind === "external";
        let currentState = state;
        assert.equal(exitCode, rejected ? 1 : 0);
        assert.equal(yield* previous.isRunning, rejected);
        if (kind === "external" && !downloadFails) {
          const chunks = yield* Stream.runCollect(child.stderr);
          assert.include(
            Array.from(chunks, (chunk) => new TextDecoder().decode(chunk)).join(""),
            "outside SSH management",
          );
          assert.equal(yield* fs.readFileString(`${state}/run-t3.sh`), "previous runner\n");
        }
        if (!rejected) {
          const installedPid = yield* fs.readFileString(`${state}/pid`);
          const olderRuntime = `${home}/.t3/runtime/versions/1.2.3`;
          yield* fs.makeDirectory(olderRuntime, { recursive: true });
          yield* fs.writeFileString(`${olderRuntime}/.install-complete`, "1.2.3");
          yield* fs.writeFileString(`${olderRuntime}/t3`, runtimeScript("1.2.3"));
          yield* fs.chmod(`${olderRuntime}/t3`, 0o700);
          const reconnect = yield* captureRemoteScript({ archiveVersion: "1.2.3" });
          const reconnectKey = renamed ? `${stateKey}-again` : stateKey;
          currentState = `${home}/.t3/ssh-launch/${reconnectKey}`;
          const reconnected = yield* spawner.spawn(
            ChildProcess.make("sh", ["-s", "--", reconnectKey, "a".repeat(32)], {
              env: { HOME: home },
              stdin: { stream: Stream.make(new TextEncoder().encode(reconnect)) },
            }),
          );
          assert.equal(yield* reconnected.exitCode, 0);
          assert.equal(yield* fs.readFileString(`${currentState}/pid`), installedPid);
          assert.equal(
            yield* fs.readFileString(`${currentState}/pinned-runner.sh`),
            yield* fs.readFileString(`${state}/pinned-runner.sh`),
          );
          const pairingScript = yield* captureRemoteScript({ archiveVersion: "1.2.3" }, true);
          const paired = yield* spawner.spawn(
            ChildProcess.make("sh", ["-s"], {
              env: { HOME: home },
              stdin: { stream: Stream.make(new TextEncoder().encode(pairingScript)) },
            }),
          );
          assert.equal(yield* paired.exitCode, 0);
          const runner = yield* spawner.spawn(
            ChildProcess.make(`${currentState}/run-t3.sh`, ["--version"], { env: { HOME: home } }),
          );
          const chunks = yield* Stream.runCollect(runner.stdout);
          assert.equal(
            Array.from(chunks, (chunk) => new TextDecoder().decode(chunk))
              .join("")
              .trim(),
            "1.2.4",
          );
          assert.equal(yield* runner.exitCode, 0);
        }
        const pid = (yield* fs.readFileString(`${currentState}/pid`)).trim();
        if (pid && pid !== String(previous.pid)) {
          yield* Effect.sync(() => process.kill(Number(pid), "SIGTERM"));
        }
        if (downloadFails) {
          assert.equal(yield* fs.readFileString(`${state}/run-t3.sh`), "previous runner\n");
          assert.equal(yield* fs.readFileString(`${state}/pinned-runner.sh`), "previous runner\n");
        } else if (kind === "managed") {
          assert.equal((yield* fs.readFileString(`${currentState}/managed`)).trim(), "managed");
          assert.notEqual(pid, String(previous.pid));
          if (renamed) {
            assert.equal((yield* fs.readFileString(`${previousState}/managed`)).trim(), "external");
            assert.isFalse(yield* fs.exists(`${previousState}/pid`));
          }
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(HttpClient.HttpClient, testHttpClient),
          ),
        ),
        Effect.scoped,
      ),
  );

  it.effect("replaces healthy tunnels only for explicit version updates", () => {
    let launches = 0;
    let closed = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const args = commandArgs(command);
        if (args.includes("-G")) return makeSuccessfulProcess("");
        if (args.includes("-N")) return makeRunningProcess(() => closed++);
        if (launchStateKey(command) !== undefined) {
          launches++;
          const stdin = command._tag === "StandardCommand" ? command.options.stdin : undefined;
          if (
            stdin &&
            typeof stdin === "object" &&
            "stream" in stdin &&
            Stream.isStream(stdin.stream)
          ) {
            const chunks = yield* Stream.runCollect(stdin.stream);
            assert.isAbove(chunks.length, 0);
          }
        }
        return makeSuccessfulProcess('{"remotePort":3773,"serverKind":"managed"}\n');
      }),
    );
    const layer = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(HttpClient.HttpClient, testHttpClient),
      Layer.succeed(NetService.NetService, testNetService),
      SshAuth.SshPasswordPrompt.disabledLayer,
      SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
    );
    return Effect.gen(function* () {
      const manager = yield* SshTunnel.SshEnvironmentManager;
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      yield* manager.ensureEnvironment(target);
      const invalid = yield* Effect.result(
        manager.ensureEnvironment(target, { targetVersion: "../outside" }),
      );
      assert.isTrue(Result.isFailure(invalid));
      assert.equal(closed, 0);
      yield* manager.ensureEnvironment(target, { targetVersion: "1.2.4" });
      assert.equal(launches, 2);
      assert.equal(closed, 1);
      yield* manager.ensureEnvironment(target);
      assert.equal(launches, 2);
      yield* manager.disconnectEnvironment(target);
      yield* manager.ensureEnvironment(target);
      assert.equal(launches, 3);
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect.each(["cloud-sandbox", "manual"] as const)(
    "uses %s password only for a pinned, verified SSH destination",
    (source) =>
      Effect.gen(function* () {
        const attempts: Array<ReadonlyArray<string>> = [];
        const progress: DesktopSshInstallProgress[] = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const args = commandArgs(command);
            if (args.includes("-G"))
              return makeSuccessfulProcess("hostname sandbox.example.test\nport 2222\n");
            attempts.push(args);
            return {
              ...makeSuccessfulProcess(""),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
              stderr: Stream.make(
                new TextEncoder().encode(
                  "T3_INSTALL_PROGRESS:downloading:1024\nPermission denied (password).\n",
                ),
              ),
            };
          }),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const failure = yield* manager
            .ensureEnvironment(
              { alias: "sandbox", hostname: "sandbox", username: "root", port: 2022 },
              {
                reportInstallProgress: (update) => progress.push(update),
                passwordForTarget: (target) =>
                  Effect.sync(() => {
                    assert.equal(target.hostname, "sandbox.example.test");
                    assert.equal(target.port, 2022);
                    return { value: Redacted.make("fixture-password"), source };
                  }),
              },
            )
            .pipe(Effect.flip);
          assert.instanceOf(failure, SshPasswordPromptError);
          assert.include(
            failure.message,
            source === "manual"
              ? "ssh_manual_password_rejected"
              : "ssh_cloud_sandbox_password_rejected",
          );
          assert.lengthOf(attempts, 1);
          assert.includeMembers(
            [...attempts[0]!],
            [
              "HostName=sandbox.example.test",
              "StrictHostKeyChecking=yes",
              "PreferredAuthentications=password",
              "ControlPath=none",
              "2022",
            ],
          );
          assert.notInclude(attempts[0]!, "fixture-password");
          assert.deepEqual(progress, [{ phase: "downloading", bytes: 1024 }]);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );

  it.effect.each([
    { version: ARCHIVE.archiveVersion, runner: ARCHIVE, source: undefined },
    { version: "1.2.4", runner: ARCHIVE, source: undefined },
    {
      version: "1.2.4",
      runner: {
        nodeScriptPath: "/opt/t3/server.mjs",
        releaseBaseUrl: "https://releases.example.test/download",
      },
      source: "https://releases.example.test/download",
    },
    {
      version: "1.2.4",
      runner: { ...ARCHIVE, releaseBaseUrl: "https://releases.example.test/download" },
      source: cliReleaseDownloadBaseUrl("").replace(/\/v$/u, ""),
    },
  ])(
    "preserves SSH authentication failures while relaying $version from $source",
    ({ version, runner, source }) => {
      let launches = 0;
      const downloads: string[] = [];
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          downloads.push(request.url);
          return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
        }),
      );
      const spawner = ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          const stderr =
            launches++ === 0
              ? `T3_DOWNLOAD_FAILED:t3-${version}-linux-x64.tar.gz\n${source ? `T3_DOWNLOAD_SOURCE:${source}\n` : ""}`
              : "Permission denied (publickey,password).";
          return {
            ...makeSuccessfulProcess(""),
            stderr: Stream.make(new TextEncoder().encode(stderr)),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
          };
        }),
      );
      return Effect.gen(function* () {
        const error = yield* Effect.flip(
          SshTunnel.launchOrReuseRemoteServer(
            { alias: "devbox", hostname: "devbox", username: null, port: null },
            undefined,
            runner,
          ),
        );
        assert.isTrue(SshAuth.isSshAuthFailure(error));
        assert.equal(launches, 3);
        assert.equal(downloads.length, 1);
        assert.isTrue(downloads[0]?.endsWith(`/v${version}/SHA256SUMS`));
        assert.equal(downloads[0], cliReleaseAssetUrl(version, "SHA256SUMS", source));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(HttpClient.HttpClient, httpClient),
          ),
        ),
      );
    },
  );

  it.effect.each([
    { stderr: "Permission denied (publickey).", explicit: false },
    { stderr: "Checksum mismatch for runtime.", explicit: false },
    { stderr: "T3_DOWNLOAD_FAILED:../../other.tar.gz", explicit: false },
    { stderr: "T3_DOWNLOAD_FAILED:t3-../../outside-linux-x64.tar.gz", explicit: false },
    { stderr: "T3_DOWNLOAD_FAILED:t3-1.2.4-linux-x64.tar.gz", explicit: true },
    {
      stderr:
        "T3_DOWNLOAD_FAILED:t3-1.2.4-linux-x64.tar.gz\nT3_DOWNLOAD_SOURCE:http://unconfigured.example\n",
      explicit: false,
      unconfigured: true,
    },
  ])(
    "does not relay invalid launch failures ($stderr, explicit=$explicit)",
    ({ stderr, explicit, unconfigured }) => {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed({
          ...makeSuccessfulProcess(""),
          stderr: Stream.make(new TextEncoder().encode(stderr)),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
        }),
      );
      return Effect.gen(function* () {
        const error = yield* Effect.flip(
          SshTunnel.launchOrReuseRemoteServer(
            { alias: "devbox", hostname: "devbox", username: null, port: null },
            undefined,
            { ...ARCHIVE, replaceExistingServer: explicit },
          ),
        );
        if (unconfigured) {
          assert.instanceOf(error, SshLaunchError);
          assert.include(error.message, "T3CODE_RELEASE_BASE_URL");
        } else {
          assert.instanceOf(error, SshCommandError);
          assert.equal(error.message, stderr);
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("Unexpected download")),
            ),
          ),
        ),
      );
    },
  );

  it.live("uses the saved runtime for launch and pairing when the preview is unavailable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-preview-test-" });
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      const stateKey = yield* remoteStateKey(target);
      const state = `${home}/.t3/ssh-launch/${stateKey}`;
      const runtime = `${home}/.t3/runtime/versions/1.2.2`;
      yield* fs.makeDirectory(state, { recursive: true });
      yield* fs.writeFileString(
        `${state}/run-t3.sh`,
        SshTunnel.buildRemoteT3RunnerScript({ archiveVersion: "1.2.2" }),
      );
      yield* fs.chmod(`${state}/run-t3.sh`, 0o700);
      yield* fs.makeDirectory(runtime, { recursive: true });
      yield* fs.writeFileString(`${runtime}/.install-complete`, "1.2.2\n");
      yield* fs.writeFileString(
        `${runtime}/t3`,
        `#!/bin/sh
case "$1 $2" in
  '--version ') echo 't3 v1.2.2' ;;
  '__ssh-helper runtime-port') echo '${process.pid} 3773' ;;
  '__ssh-helper wait-ready') [ "$#" -eq 5 ] || exit 1; exit 0 ;;
  'auth pairing') echo '{"credential":"fixture-token"}' ;;
  *) exit 1 ;;
esac
`,
      );
      yield* fs.chmod(`${runtime}/t3`, 0o700);
      const spawner = ChildProcessSpawner.make((command) => {
        const isLaunch = launchStateKey(command) !== undefined;
        if (command._tag !== "StandardCommand") return Effect.die("Expected a shell command");
        const args = isLaunch ? ["-s", "--", stateKey] : ["-s"];
        return typeof command.options.stdin === "object"
          ? nativeSpawner.spawn(
              ChildProcess.make("sh", args, {
                env: { HOME: home },
                stdin: command.options.stdin,
              }),
            )
          : Effect.succeed(makeSuccessfulProcess(""));
      });
      const runner = { ...ARCHIVE, releaseBaseUrl: "http://127.0.0.1:9" };
      const layer = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, noDownloadHttpClient),
      );
      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, runner).pipe(
        Effect.provide(layer),
      );
      assert.equal(result.remotePort, 3773);
      const pairing = yield* SshTunnel.issueRemotePairingToken(target, undefined, runner).pipe(
        Effect.provide(layer),
      );
      assert.equal(pairing.credential, "fixture-token");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("reinstalls a pinned runtime using its original version and mirror", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-pinned-test-" });
        const state = `${home}/.t3/ssh-launch/fixture`;
        yield* fs.makeDirectory(state, { recursive: true });
        yield* fs.makeDirectory(`${home}/bin`);
        yield* fs.writeFileString(
          `${state}/pinned-runner.sh`,
          "#!/bin/sh\nT3_ARCHIVE_VERSION='1.2.2'\nT3_RELEASE_BASE_URL='https://original.example/releases'\nexit 9\n",
        );
        yield* fs.chmod(`${state}/pinned-runner.sh`, 0o700);
        yield* fs.writeFileString(
          `${home}/bin/curl`,
          '#!/bin/sh\nprintf "%s\\n" "$@" >&2\nexit 1\n',
        );
        yield* fs.chmod(`${home}/bin/curl`, 0o700);
        yield* fs.writeFileString(`${home}/launch`, SshTunnel.buildRemoteLaunchScript(ARCHIVE));
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make(
            "sh",
            ["-c", 'export PATH="$HOME/bin:$PATH"; exec sh "$HOME/launch" fixture'],
            { env: { HOME: home } },
          ),
        );
        const stderr = yield* Stream.mkString(Stream.decodeText(child.stderr));
        assert.notEqual(Number(yield* child.exitCode), 0);
        assert.include(stderr, "T3_INSTALL_PROGRESS:downloading:0");
        assert.include(stderr, "https://original.example/releases/v1.2.2/SHA256SUMS");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("does not remove a successor's runtime install lock", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-install-lock-" });
        yield* fs.writeFileString(
          `${home}/runner.sh`,
          SshTunnel.buildRemoteT3RunnerScript(ARCHIVE),
        );
        yield* fs.makeDirectory(`${home}/bin`);
        yield* fs.makeDirectory(`${home}/.t3/runtime/versions`, { recursive: true });
        yield* fs.writeFileString(
          `${home}/bin/cat`,
          `#!/bin/sh
if [ "$1" = "$T3_TEST_LOCK" ] && [ ! -e "$HOME/lock-replaced" ]; then
  touch "$HOME/lock-replaced"
  printf '%s\\n' "$T3_TEST_OWNER" > "$T3_TEST_LOCK"
  printf 'not-a-pid\\n'
  exit
fi
exec /bin/cat "$@"
`,
        );
        yield* fs.writeFileString(`${home}/bin/sleep`, '#!/bin/sh\nkill -TERM "$PPID"\n');
        yield* fs.writeFileString(
          `${home}/bin/curl`,
          '#!/bin/sh\ntouch "$HOME/unexpected-download"\nexit 1\n',
        );
        yield* fs.chmod(`${home}/bin/cat`, 0o700);
        yield* fs.chmod(`${home}/bin/sleep`, 0o700);
        yield* fs.chmod(`${home}/bin/curl`, 0o700);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make(
            "sh",
            [
              "-c",
              `set -eu
export PATH="$HOME/bin:$PATH"
export T3_TEST_OWNER=$$
export T3_TEST_LOCK="$HOME/.t3/runtime/versions/.${ARCHIVE.archiveVersion}.install.lock"
printf 'not-a-pid\\n' > "$T3_TEST_LOCK"
if sh "$HOME/runner.sh" --version 2> "$HOME/stderr"; then exit 1; fi
test "$(cat "$T3_TEST_LOCK")" = "$$"
test ! -e "$HOME/unexpected-download"
`,
            ],
            { env: { HOME: home } },
          ),
        );
        assert.equal(Number(yield* child.exitCode), 0);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("stops the checksum download when the SSH stderr pipe closes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-cancel-test-" });
        yield* fs.writeFileString(
          `${home}/runner.sh`,
          SshTunnel.buildRemoteT3RunnerScript(ARCHIVE),
        );
        yield* fs.makeDirectory(`${home}/bin`);
        yield* fs.writeFileString(
          `${home}/bin/curl`,
          `#!/bin/sh
echo "$$" > "$HOME/downloader.pid"
echo checksum-started >&2
exec sleep 600
`,
        );
        yield* fs.writeFileString(
          `${home}/bin/uname`,
          '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n',
        );
        yield* fs.chmod(`${home}/bin/curl`, 0o700);
        yield* fs.chmod(`${home}/bin/uname`, 0o700);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make(
            "sh",
            [
              "-c",
              `set -eu
export PATH="$HOME/bin:$PATH"
sh "$HOME/runner.sh" --version 2>&1 | awk '/^checksum-started$/ { exit }'
PID="$(cat "$HOME/downloader.pid")"
if kill -0 "$PID" 2>/dev/null; then exit 1; fi
test ! -e "$HOME/.t3/runtime/versions/.${ARCHIVE.archiveVersion}.install.lock"
`,
            ],
            { env: { HOME: home } },
          ),
        );
        assert.equal(Number(yield* child.exitCode), 0);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("installs relayed archives only after checking their checksum", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-install-test-" });
        yield* fs.writeFileString(
          `${home}/runner.sh`,
          SshTunnel.buildRemoteT3RunnerScript(ARCHIVE),
        );
        yield* fs.makeDirectory(`${home}/bin`);
        yield* fs.writeFileString(
          `${home}/bin/curl`,
          `#!/bin/sh
if [ -f "$HOME/.t3/runtime/versions/.${ARCHIVE.archiveVersion}.install.lock" ] &&
   [ "$(cat "$HOME/.t3/runtime/versions/.${ARCHIVE.archiveVersion}.install.lock")" = "$PPID" ]; then
  touch "$HOME/published-lock"
fi
while [ "$#" -gt 0 ]; do
  case "$1" in
    -C) resume="$2"; shift;;
    -o) output="$2"; shift;;
    */SHA256SUMS) checksums=1;;
  esac
  shift
done
if [ "\${checksums:-}" ]; then printf 'checksums\\n' > "$output"; exit 0; fi
[ "\${resume:-}" = - ] || exit 28
printf 'partial\\n' >> "$output"
exit 28
`,
        );
        yield* fs.writeFileString(
          `${home}/bin/uname`,
          '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n',
        );
        yield* fs.chmod(`${home}/bin/curl`, 0o700);
        yield* fs.chmod(`${home}/bin/uname`, 0o700);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make(
            "sh",
            [
              "-c",
              `set -eu
export PATH="$HOME/bin:$PATH"
cd "$HOME"
if T3_DOWNLOAD_ID=../outside sh runner.sh --version >out 2>err; then exit 1; fi
grep -q 'Invalid t3 download ID' err
if sh runner.sh --version >out 2>err; then exit 1; fi
grep -q '^T3_DOWNLOAD_FAILED:' err
test -e "$HOME/published-lock"
PARTIAL="$HOME/.t3/runtime/versions/.t3-${ARCHIVE.archiveVersion}-linux-x64.tar.gz.partial"
test "$(cat "$PARTIAL")" = partial
if sh runner.sh --version >out 2>err; then exit 1; fi
test "$(wc -l < "$PARTIAL" | tr -d ' ')" = 2
echo 'Remote download failed; relay requested.'
CACHE="$HOME/.t3/runtime/downloads/${ARCHIVE.archiveVersion}/attempt"
export T3_DOWNLOAD_ID=attempt
mkdir -p "$HOME/.t3/runtime/downloads/${ARCHIVE.archiveVersion}/other-attempt"
ARCHIVE="t3-${ARCHIVE.archiveVersion}-linux-x64.tar.gz"
mkdir -p source "$CACHE"
printf '#!/bin/sh\\necho fixture-runtime\\n' > source/t3
chmod 700 source/t3
tar -czf archive.tar.gz source
cp archive.tar.gz "$CACHE/$ARCHIVE"
printf '%064d  %s\\n' 0 "$ARCHIVE" > "$CACHE/SHA256SUMS"
if sh runner.sh --version >out 2>err; then exit 1; fi
grep -q 'Checksum mismatch' err
test ! -e "$CACHE"
test -d "$HOME/.t3/runtime/downloads/${ARCHIVE.archiveVersion}/other-attempt"
echo 'Corrupt relay rejected; cache removed.'
mkdir -p "$CACHE"
cp archive.tar.gz "$CACHE/$ARCHIVE"
(cd "$CACHE"; shasum -a 256 "$ARCHIVE" > SHA256SUMS)
sh runner.sh --version >out
grep -q '^fixture-runtime$' out
test ! -e "$CACHE"
test -d "$HOME/.t3/runtime/downloads/${ARCHIVE.archiveVersion}/other-attempt"
echo 'Verified relay installed and executed.'
test ! -e "$PARTIAL"
`,
            ],
            { env: { HOME: home } },
          ),
        );
        const [code, stdout, stderr] = yield* Effect.all(
          [
            child.exitCode,
            Stream.mkString(Stream.decodeText(child.stdout)),
            Stream.mkString(Stream.decodeText(child.stderr)),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(Number(code), 0, stderr);
        assert.include(stdout, "Verified relay installed and executed.");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(["success", "launch failure", "stale cache"] as const)(
    "relays downloads and cleans its cache (%s)",
    (scenario) =>
      Effect.scoped(
        Effect.gen(function* () {
          const commands: Array<ReadonlyArray<string>> = [];
          const archiveRequests: Array<string | undefined> = [];
          const retryFails = scenario === "launch failure";
          const downloads: string[] = [];
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-relay-test-" });
          const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
          const relayCacheDirectory = `${home}/client-downloads`;
          const archive = `t3-${ARCHIVE.archiveVersion}-linux-x64.tar.gz`;
          const cacheKey = Hex.encode(
            yield* Effect.service(Digest.Digest).pipe(
              Effect.flatMap((digest) =>
                digest.digest(
                  Digest.sha256,
                  new TextEncoder().encode(
                    `${targetConnectionKey(target)}\0${cliReleaseAssetUrl(ARCHIVE.archiveVersion, archive)}`,
                  ),
                ),
              ),
              Effect.provide(NodeCrypto.layer),
            ),
          );
          const partial = `${relayCacheDirectory}/${cacheKey}.partial`;
          yield* fs.makeDirectory(relayCacheDirectory);
          yield* fs.writeFile(
            partial,
            scenario === "stale cache" ? new Uint8Array(5) : new Uint8Array([0, 255]),
          );
          const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              commands.push(commandArgs(command));
              if (commands.length === 1) {
                return {
                  ...makeSuccessfulProcess(""),
                  stderr: Stream.make(
                    new TextEncoder().encode(
                      "T3_DOWNLOAD_FAILED:t3-1.2.3-preview.20260911.4-linux-x64.tar.gz\n",
                    ),
                  ),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                };
              }
              const root = `${home}/.t3/runtime/downloads/${ARCHIVE.archiveVersion}`;
              const attempts = yield* fs.readDirectory(root);
              assert.lengthOf(attempts, 1);
              assert.deepEqual(
                Array.from(yield* fs.readFile(`${root}/${attempts[0]}/${archive}`)),
                [0, 255, 10, 13, 128],
              );
              return retryFails
                ? {
                    ...makeSuccessfulProcess(""),
                    stderr: Stream.make(new TextEncoder().encode("Retry failed.")),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                  }
                : makeSuccessfulProcess('{"remotePort":3774}\n');
            }),
          );
          const relaySpawner = ChildProcessSpawner.make((command) => {
            if (commandArgs(command).at(-2) === "-c" && launchStateKey(command) === undefined) {
              commands.push(commandArgs(command));
              return nativeSpawner.spawn(
                ChildProcess.make("sh", ["-c", commandArgs(command).slice(-3).join(" ")], {
                  env: { HOME: home },
                  stdin: command._tag === "StandardCommand" ? command.options.stdin : "pipe",
                }),
              );
            }
            return spawner.spawn(command);
          });
          const archiveBytes = new Uint8Array([0, 255, 10, 13, 128]);
          const checksum = yield* Effect.flatMap(Digest.Digest, (digest) =>
            digest.digestHex(Digest.sha256, archiveBytes),
          ).pipe(Effect.provide(NodeCrypto.layer));
          const client = HttpClient.make((request) => {
            if (request.url.startsWith("https://github.com/")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(null, {
                    status: 302,
                    headers: {
                      location: `https://assets.example/${request.url.split("/").at(-1)}`,
                    },
                  }),
                ),
              );
            }
            downloads.push(request.url);
            if (request.url.endsWith(archive)) {
              archiveRequests.push(request.headers.range);
              if (scenario === "stale cache") {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    request.headers.range === undefined
                      ? new Response(archiveBytes)
                      : new Response(null, {
                          status: 416,
                          headers: { "content-range": "bytes */5" },
                        }),
                  ),
                );
              }
              assert.equal(request.headers.range, "bytes=2-");
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(new Uint8Array([10, 13, 128]), {
                    status: 206,
                    headers: { "content-range": "bytes 2-4/5" },
                  }),
                ),
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(`${checksum}  ${archive}\n`)),
            );
          });
          return yield* Effect.gen(function* () {
            const launch = SshTunnel.launchOrReuseRemoteServer(target, undefined, {
              ...ARCHIVE,
              relayCacheDirectory,
            });
            if (retryFails) {
              const error = yield* Effect.flip(launch);
              assert.instanceOf(error, SshCommandError);
              assert.equal(error.message, "Retry failed.");
            } else {
              assert.equal((yield* launch).remotePort, 3774);
            }
            assert.equal(commands.length, 5);
            assert.equal(yield* fs.exists(partial), retryFails);
            assert.equal(downloads[0]?.split("/").at(-1), "SHA256SUMS");
            assert.deepEqual(
              archiveRequests,
              scenario === "stale cache" ? ["bytes=5-", undefined] : ["bytes=2-"],
            );
            assert.deepEqual(
              yield* fs.readDirectory(`${home}/.t3/runtime/downloads/${ARCHIVE.archiveVersion}`),
              [],
            );
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, relaySpawner),
                Layer.succeed(HttpClient.HttpClient, client),
              ),
            ),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("resumes relay archive downloads after mid-stream interruptions", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const archiveRequests: Array<string | undefined> = [];
        let launchCalls = 0;
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-relay-resume-" });
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const relayCacheDirectory = `${home}/client-downloads`;
        const archive = `t3-${ARCHIVE.archiveVersion}-linux-x64.tar.gz`;
        const archiveBytes = new Uint8Array([0, 255, 10, 13, 128]);
        const checksum = yield* Effect.flatMap(Digest.Digest, (digest) =>
          digest.digestHex(Digest.sha256, archiveBytes),
        ).pipe(Effect.provide(NodeCrypto.layer));
        const nativeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const relaySpawner = ChildProcessSpawner.make((command) => {
          if (commandArgs(command).at(-2) === "-c" && launchStateKey(command) === undefined) {
            return nativeSpawner.spawn(
              ChildProcess.make("sh", ["-c", commandArgs(command).slice(-3).join(" ")], {
                env: { HOME: home },
                stdin: command._tag === "StandardCommand" ? command.options.stdin : "pipe",
              }),
            );
          }
          return Effect.gen(function* () {
            launchCalls += 1;
            if (launchCalls === 1) {
              return {
                ...makeSuccessfulProcess(""),
                stderr: Stream.make(new TextEncoder().encode(`T3_DOWNLOAD_FAILED:${archive}\n`)),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              };
            }
            const root = `${home}/.t3/runtime/downloads/${ARCHIVE.archiveVersion}`;
            const attempts = yield* fs.readDirectory(root);
            assert.lengthOf(attempts, 1);
            assert.deepEqual(
              Array.from(yield* fs.readFile(`${root}/${attempts[0]}/${archive}`)),
              Array.from(archiveBytes),
            );
            return makeSuccessfulProcess('{"remotePort":3774}\n');
          });
        });
        const interruptedBody = (bytes: Uint8Array) => {
          let emitted = false;
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!emitted) {
                emitted = true;
                controller.enqueue(bytes);
                return;
              }
              controller.error(
                new Error("Response body length does not match content-length header"),
              );
            },
          });
        };
        const client = HttpClient.make((request) => {
          if (request.url.endsWith("SHA256SUMS")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(`${checksum}  ${archive}\n`)),
            );
          }
          archiveRequests.push(request.headers.range);
          if (archiveRequests.length === 1) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(interruptedBody(archiveBytes.subarray(0, 2)), {
                  status: 200,
                  headers: { "content-length": String(archiveBytes.byteLength) },
                }),
              ),
            );
          }
          if (archiveRequests.length === 2) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(interruptedBody(archiveBytes.subarray(2, 4)), {
                  status: 206,
                  headers: { "content-range": "bytes 2-4/5", "content-length": "3" },
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(archiveBytes.subarray(4), {
                status: 206,
                headers: { "content-range": "bytes 4-4/5", "content-length": "1" },
              }),
            ),
          );
        });
        const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, {
          ...ARCHIVE,
          relayCacheDirectory,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, relaySpawner),
              Layer.succeed(HttpClient.HttpClient, client),
            ),
          ),
        );
        assert.equal(result.remotePort, 3774);
        assert.deepEqual(archiveRequests, [undefined, "bytes=2-", "bytes=4-"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("fails fast on non-transient relay HTTP errors with status detail", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let requests = 0;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const archive = `t3-${ARCHIVE.archiveVersion}-linux-x64.tar.gz`;
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed({
            ...makeSuccessfulProcess(""),
            stderr: Stream.make(new TextEncoder().encode(`T3_DOWNLOAD_FAILED:${archive}\n`)),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
          }),
        );
        const client = HttpClient.make((request) => {
          requests += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
          );
        });
        const error = yield* Effect.flip(
          SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Layer.succeed(HttpClient.HttpClient, client),
              ),
            ),
          ),
        );
        assert.instanceOf(error, SshLaunchError);
        assert.equal(requests, 1);
        assert.include(error.message, "HTTP 404");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "retries transient relay failures up to the retry cap and keeps partial progress on truncated responses",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-relay-retry-" });
          const relayCacheDirectory = `${home}/client-downloads`;
          const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
          const archive = `t3-${ARCHIVE.archiveVersion}-linux-x64.tar.gz`;
          const checksum = yield* Effect.flatMap(Digest.Digest, (digest) =>
            digest.digestHex(Digest.sha256, new Uint8Array([0, 255, 10, 13, 128])),
          ).pipe(Effect.provide(NodeCrypto.layer));
          const cacheKey = Hex.encode(
            yield* Effect.flatMap(Digest.Digest, (digest) =>
              digest.digest(
                Digest.sha256,
                new TextEncoder().encode(
                  `${targetConnectionKey(target)}\0${cliReleaseAssetUrl(ARCHIVE.archiveVersion, archive)}`,
                ),
              ),
            ).pipe(Effect.provide(NodeCrypto.layer)),
          );
          const partial = `${relayCacheDirectory}/${cacheKey}.partial`;
          yield* fs.makeDirectory(relayCacheDirectory);
          yield* fs.writeFile(partial, new Uint8Array([0, 255]));

          const spawner = ChildProcessSpawner.make((command) =>
            commandArgs(command).at(-2) === "-c" && launchStateKey(command) === undefined
              ? Effect.succeed(makeSuccessfulProcess(""))
              : Effect.succeed({
                  ...makeSuccessfulProcess(""),
                  stderr: Stream.make(new TextEncoder().encode(`T3_DOWNLOAD_FAILED:${archive}\n`)),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                }),
          );

          let retryRequests = 0;
          const unavailableClient = HttpClient.make((request) => {
            retryRequests += 1;
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("Unavailable", { status: 503 })),
            );
          });
          let truncatedArchiveRequests = 0;
          const truncatedClient = HttpClient.make((request) => {
            if (request.url.endsWith("SHA256SUMS")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(`${checksum}  ${archive}\n`)),
              );
            }
            truncatedArchiveRequests += 1;
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(new Uint8Array(), {
                  status: 206,
                  headers: { "content-range": "bytes 2-4/5", "content-length": "3" },
                }),
              ),
            );
          });

          const [unavailableError, truncatedError] = yield* Effect.all(
            [
              Effect.flip(
                SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE).pipe(
                  Effect.provide(
                    Layer.mergeAll(
                      NodeServices.layer,
                      NodeCrypto.layer,
                      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      Layer.succeed(HttpClient.HttpClient, unavailableClient),
                    ),
                  ),
                ),
              ),
              Effect.flip(
                SshTunnel.launchOrReuseRemoteServer(target, undefined, {
                  ...ARCHIVE,
                  relayCacheDirectory,
                }).pipe(
                  Effect.provide(
                    Layer.mergeAll(
                      NodeServices.layer,
                      NodeCrypto.layer,
                      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      Layer.succeed(HttpClient.HttpClient, truncatedClient),
                    ),
                  ),
                ),
              ),
            ],
            { concurrency: "unbounded" },
          );
          assert.instanceOf(unavailableError, SshLaunchError);
          assert.equal(retryRequests, 4);
          assert.include(unavailableError.message, "HTTP 503");

          assert.instanceOf(truncatedError, SshLaunchError);
          assert.equal(truncatedArchiveRequests, 4);
          assert.include(truncatedError.message, "download stream interrupted");
          assert.isTrue(yield* fs.exists(partial));
          assert.deepEqual(Array.from(yield* fs.readFile(partial)), [0, 255]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("distinguishes an incompatible remote Node from a missing executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-node-" });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      for (const missing of [false, true]) {
        const nodeFixture = missing
          ? "command() { return 1; }; "
          : 'node() { cat >/dev/null; printf "Remote node 18.20.8 does not satisfy required range >=999.0.0.\\n" >&2; return 1; }; ';
        const remoteShell = ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") return spawner.spawn(command);
          return spawner.spawn(
            ChildProcess.make(
              "sh",
              ["-c", `${nodeFixture}eval "$(cat)"`, "sh", ...commandArgs(command).slice(-1)],
              {
                ...command.options,
                env: {
                  ...command.options.env,
                  HOME: home,
                  NVM_DIR: NodePath.join(home, ".nvm"),
                  FNM_DIR: NodePath.join(home, ".fnm"),
                  VOLTA_HOME: NodePath.join(home, ".volta"),
                },
              },
            ),
          );
        });
        const result = yield* SshTunnel.launchOrReuseRemoteServer(
          { alias: "devbox", hostname: "devbox", username: null, port: null },
          undefined,
          { nodeScriptPath: "/unused/server.ts", nodeEngineRange: ">=999.0.0" },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, remoteShell),
          Effect.result,
        );
        assert.isTrue(Result.isFailure(result));
        if (!Result.isFailure(result)) return;
        assert.isTrue(isSshCommandError(result.failure));
        if (!isSshCommandError(result.failure)) return;
        assert.equal(result.failure.exitCode, 1);
        assert.equal(result.failure.stderr.includes("missing node on PATH"), missing);
        assert.equal(
          result.failure.stderr.includes("does not satisfy required range >=999.0.0"),
          !missing,
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provideService(HttpClient.HttpClient, noDownloadHttpClient),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

  it.live("reports only the failed launch's own output, not an earlier launch's log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-launch-log-" });
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      const stateDir = NodePath.join(home, ".t3", "ssh-launch", yield* remoteStateKey(target));
      const bin = NodePath.join(home, "bin");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(NodePath.join(stateDir, "server.log"), "EARLIER_LAUNCH\n");
      // The new server exits without output. Readiness then fails after a process from the
      // earlier launch writes through the log descriptor it still holds (fd 3).
      yield* fs.writeFileString(
        NodePath.join(bin, "node"),
        '#!/bin/sh\n[ "$1" = - ] || exit 0\ncat >/dev/null\ncase "$2" in\n  */port) echo 37731 ;;\n  37731) { printf "EARLIER_PROCESS\\n" >&3; } 2>/dev/null; exit 1 ;;\n  *) exit 1 ;;\nesac\n',
        { mode: 0o755 },
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const remoteShell = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return spawner.spawn(command);
        return spawner.spawn(
          ChildProcess.make(
            "sh",
            [
              "-c",
              'exec 3>>"$1/server.log"; exec sh -s -- "$2"',
              "sh",
              stateDir,
              launchStateKey(command) ?? "",
            ],
            {
              ...command.options,
              env: { HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` },
              extendEnv: false,
            },
          ),
        );
      });
      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: "/unused/server.ts",
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, remoteShell),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result));
      if (!Result.isFailure(result)) return;
      assert.isTrue(isSshCommandError(result.failure));
      if (!isSshCommandError(result.failure)) return;
      assert.include(result.failure.stderr, "It wrote nothing to");
      assert.notInclude(result.failure.stderr, "EARLIER_LAUNCH");
      assert.notInclude(result.failure.stderr, "EARLIER_PROCESS");
      for (const [path, mode] of [
        [stateDir, 0o700],
        [NodePath.join(stateDir, "server.log"), 0o600],
      ] as const) {
        assert.equal((yield* fs.stat(path)).mode & 0o777, mode, path);
      }
    }).pipe(
      Effect.scoped,
      Effect.provideService(HttpClient.HttpClient, noDownloadHttpClient),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );

  it("rejects archive versions that are not a single exact version segment", () => {
    for (const archiveVersion of [
      "../other",
      "1.2.3/evil",
      "1.2.3\\evil",
      "1.2.3-preview.1 x",
      "1.2.3-preview.1\nrm -rf /",
      "v1.2.3",
    ]) {
      assert.throws(
        () => SshTunnel.buildRemoteT3RunnerScript({ archiveVersion }),
        SshTunnel.SshInvalidArchiveVersionError,
        undefined,
        archiveVersion,
      );
    }
    assert.include(
      SshTunnel.buildRemoteT3RunnerScript(ARCHIVE),
      "T3_ARCHIVE_VERSION='1.2.3-preview.20260911.4'",
    );
  });

  it.each([
    { host: "Darwin x86_64", system: "Darwin", machine: "x86_64", downloads: false },
    { host: "Darwin arm64", system: "Darwin", machine: "arm64", downloads: true },
  ])(
    "only downloads a release archive the host can run: $host",
    ({ system, machine, downloads }) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
      try {
        const bin = NodePath.join(root, "bin");
        NodeFS.mkdirSync(bin);
        NodeFS.mkdirSync(NodePath.join(root, "home"));
        NodeFS.writeFileSync(
          NodePath.join(bin, "uname"),
          `#!/bin/sh\ncase "$1" in -s) echo ${system} ;; -m) echo ${machine} ;; esac\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(
          NodePath.join(bin, "curl"),
          "#!/bin/sh\necho 'download attempt' >&2\necho 'curl: (6) Could not resolve host: github.com' >&2\nexit 6\n",
          { mode: 0o755 },
        );
        const runner = NodePath.join(root, "run-t3.sh");
        NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
        const result = NodeChildProcess.spawnSync("sh", [runner, "--version"], {
          encoding: "utf8",
          env: { HOME: NodePath.join(root, "home"), PATH: `${bin}:${process.env.PATH ?? ""}` },
        });
        assert.notEqual(result.status, 0);
        if (downloads) {
          assert.include(result.stderr, "download attempt");
          // A bare curl error does not tell the user that t3 itself could not be downloaded.
          assert.include(result.stderr, ARCHIVE.archiveVersion);
          assert.include(result.stderr, "https://github.com/uiliugang/t3code/releases/download");
        } else {
          assert.notInclude(result.stderr, "download attempt");
          assert.include(result.stderr, "has no t3 release archive.");
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { installed: ARCHIVE.archiveVersion, status: 0, reuses: true },
    { installed: "9.9.9", status: 0, reuses: false },
  ])(
    "reuses a host t3 only at exactly the requested version: installed $installed, status $status",
    ({ installed, status, reuses }) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
      try {
        const bin = NodePath.join(root, "bin");
        NodeFS.mkdirSync(bin);
        NodeFS.mkdirSync(NodePath.join(root, "home"));
        // A host the release archive cannot run on, so only reuse can succeed.
        NodeFS.writeFileSync(
          NodePath.join(bin, "uname"),
          `#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(
          NodePath.join(bin, "t3"),
          `#!/bin/sh\ncase "$1" in --version) echo "t3 v${installed}"; exit ${status} ;; *) echo "host t3 $*" ;; esac\n`,
          { mode: 0o755 },
        );
        const runner = NodePath.join(root, "run-t3.sh");
        NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
        const result = NodeChildProcess.spawnSync("sh", [runner, "serve"], {
          encoding: "utf8",
          env: { HOME: NodePath.join(root, "home"), PATH: `${bin}:${process.env.PATH ?? ""}` },
        });
        if (reuses) {
          assert.equal(result.status, 0);
          assert.equal(result.stdout, "host t3 serve\n");
        } else {
          assert.notEqual(result.status, 0);
          assert.include(result.stderr, "has no t3 release archive.");
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // sha256sum and shasum escape a newline in a file name they print, so the home path has one.
  const checksumTools =
    NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", "shasum"]).status === 0
      ? ["sha256sum", "shasum"]
      : ["sha256sum"];
  it.each(checksumTools)("names missing gzip after verifying with %s", (checksum) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
    try {
      const bin = NodePath.join(root, "bin");
      const release = NodePath.join(root, "release");
      const home = NodePath.join(root, "home\ncache");
      const archive = `t3-${ARCHIVE.archiveVersion}-linux-x64.tar.gz`;
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(home);
      NodeFS.mkdirSync(NodePath.join(release, "t3"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(release, "t3", "t3"), "#!/bin/sh\necho ok\n", {
        mode: 0o755,
      });
      NodeChildProcess.execFileSync("tar", ["-czf", archive, "t3"], { cwd: release });
      NodeChildProcess.execFileSync("sh", ["-c", `sha256sum ${archive} > SHA256SUMS`], {
        cwd: release,
      });
      for (const tool of [
        "sh",
        "mkdir",
        "mktemp",
        "cat",
        "rm",
        "grep",
        "cut",
        checksum,
        "mv",
        "ln",
        "sleep",
      ]) {
        NodeFS.symlinkSync(
          NodeChildProcess.execFileSync("sh", ["-c", `command -v ${tool}`], {
            encoding: "utf8",
          }).trim(),
          NodePath.join(bin, tool),
        );
      }
      NodeFS.writeFileSync(
        NodePath.join(bin, "tar"),
        '#!/bin/sh\nprintf "%s\\n" "gzip: not found" >&2\nexit 2\n',
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n',
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(bin, "curl"),
        `#!/bin/sh\nfor last; do :; done\nfor a; do case "$a" in http*) src="${release}/\${a##*/}" ;; esac; done\nexec cat "$src" > "$last"\n`,
        { mode: 0o755 },
      );
      const runner = NodePath.join(root, "run-t3.sh");
      NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
      const result = NodeChildProcess.spawnSync(NodePath.join(bin, "sh"), [runner, "--version"], {
        encoding: "utf8",
        env: { HOME: home, PATH: bin },
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /(missing|needs) gzip/);
      assert.notInclude(result.stderr, "Cannot exec");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("names missing tar before downloading the release archive", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
    try {
      const bin = NodePath.join(root, "bin");
      const home = NodePath.join(root, "home");
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(home);
      for (const tool of ["sh", "mkdir", "mktemp", "cat", "rm", "ln"]) {
        NodeFS.symlinkSync(
          NodeChildProcess.execFileSync("sh", ["-c", `command -v ${tool}`], {
            encoding: "utf8",
          }).trim(),
          NodePath.join(bin, tool),
        );
      }
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n',
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(bin, "curl"),
        '#!/bin/sh\necho "download attempt" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      const runner = NodePath.join(root, "run-t3.sh");
      NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
      const result = NodeChildProcess.spawnSync(NodePath.join(bin, "sh"), [runner, "--version"], {
        encoding: "utf8",
        env: { HOME: home, PATH: bin },
      });
      assert.notEqual(result.status, 0);
      assert.include(result.stderr, "needs tar");
      assert.notInclude(result.stderr, "download attempt");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retries when a readiness reply is cut off mid-body", async () => {
    const launch = SshTunnel.buildRemoteLaunchScript({ nodeScriptPath: "/fake/server.ts" });
    const waitReady = /node - "\$REMOTE_PORT"[^\n]*<<'NODE'\n([\s\S]*?)\nNODE\n/.exec(launch)?.[1];
    assert.isDefined(waitReady);
    let requests = 0;
    const server = NodeHttp.createServer((_request, response) => {
      requests += 1;
      if (requests === 1) {
        response.writeHead(200);
        response.write("partial", () => response.socket?.destroy());
        return;
      }
      response.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as NodeNet.AddressInfo;
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          ["-", String(port), "5000", "500", "127.0.0.1"],
          { stdio: ["pipe", "ignore", "ignore"] },
        );
        child.once("error", reject);
        child.once("exit", resolve);
        child.stdin.end(waitReady);
      });
      // Ready only after a second probe gets a complete reply.
      assert.strictEqual(exitCode, 0);
      assert.strictEqual(requests, 2);
    } finally {
      server.close();
    }
  });

  it.effect("accepts launch JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeSuccessfulProcess('loaded nvm default\n{"remotePort":3774}\n')),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      layerSpawner,
    );

    return Effect.gen(function* () {
      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE).pipe(
        Effect.provideService(HttpClient.HttpClient, testHttpClient),
      );
      assert.equal(result.remotePort, 3774);
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "loads login settings without changing the POSIX bootstrap or its state key",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-login-" });
        const startupFile = `${directory}/bash-env`;
        const bash = `${directory}/bash`;
        // System profiles can reset HOME. Suppress profile reads while BASH_ENV
        // checks that the launcher still requests Bash login mode.
        yield* fs.writeFileString(bash, '#!/bin/sh\nexec /bin/bash --noprofile "$@"\n');
        yield* fs.chmod(bash, 0o755);
        yield* fs.writeFileString(
          startupFile,
          "if shopt -q login_shell; then export T3_SSH_LOGIN_ENV=loaded; fi\n",
        );
        const target = { alias: "login-test", hostname: "login-test", username: null, port: null };
        const remoteCommands: string[] = [];
        const capture = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const args = commandArgs(command);
            remoteCommands.push(args.slice(args.indexOf(target.alias) + 1).join(" "));
            return makeSuccessfulProcess('{"remotePort":3774,"credential":"test"}\n');
          }),
        );
        yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capture),
        );
        yield* SshTunnel.issueRemotePairingToken(target, undefined, ARCHIVE).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capture),
        );
        yield* fs.writeFileString(
          `${directory}/.zprofile`,
          "if [[ -o login ]]; then export T3_SSH_LOGIN_ENV=loaded; fi\n",
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const cases = [
          { shell: bash, outerShell: "/bin/sh", expected: "loaded" },
          { shell: "/bin/sh", outerShell: "/bin/sh", expected: "missing" },
          { shell: "", outerShell: "/bin/sh", expected: "missing" },
          { shell: "/unavailable/csh", outerShell: "/bin/sh", expected: "missing" },
          { shell: "/unavailable/tcsh", outerShell: "/bin/sh", expected: "missing" },
          { shell: "/unavailable/pwsh", outerShell: "/bin/sh", expected: "missing" },
        ];
        if (yield* fs.exists("/bin/zsh")) {
          cases.push({ shell: "/bin/zsh", outerShell: "/bin/zsh", expected: "loaded" });
        }
        if (yield* fs.exists("/bin/tcsh")) {
          cases.push({ shell: "/bin/tcsh", outerShell: "/bin/tcsh", expected: "missing" });
        }
        const environment = yield* HostProcess.Environment;
        for (const folder of (environment.PATH ?? "").split(":")) {
          const nu = `${folder}/nu`;
          if (folder && (yield* fs.exists(nu))) {
            cases.push({ shell: nu, outerShell: nu, expected: "missing" });
            break;
          }
        }
        for (const { shell, outerShell, expected, index, remoteCommand } of cases.flatMap((entry) =>
          remoteCommands.map((remoteCommand, index) => ({ ...entry, remoteCommand, index })),
        )) {
          const child = yield* spawner.spawn(
            ChildProcess.make(outerShell, ["-c", remoteCommand], {
              env: {
                PATH: environment.PATH ?? "/usr/bin:/bin",
                HOME: directory,
                XDG_CONFIG_HOME: directory,
                SHELL: shell,
                BASH_ENV: startupFile,
                ZDOTDIR: directory,
                T3_SSH_LOGIN_ENV: "",
              },
              stdin: {
                stream: Stream.make(
                  new TextEncoder().encode('printf "%s:%s" "${T3_SSH_LOGIN_ENV:-missing}" "$1"'),
                ),
                endOnDone: true,
              },
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              child.stdout.pipe(
                Stream.decodeText(),
                Stream.runFold(
                  () => "",
                  (a, b) => a + b,
                ),
              ),
              child.stderr.pipe(
                Stream.decodeText(),
                Stream.runFold(
                  () => "",
                  (a, b) => a + b,
                ),
              ),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(Number(exitCode), 0, stderr);
          // First-run shell messages can precede the bootstrap response.
          const response = stdout.trim().split(/\r?\n/u).at(-1) ?? "";
          assert.match(
            response,
            new RegExp(index === 0 ? `^${expected}:[a-f0-9]{16}$` : `^${expected}:$`),
            shell || "unset SHELL",
          );
        }
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, noDownloadHttpClient),
        Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
  );

  it.effect("accepts pretty-printed pairing JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess(`loaded nvm default
{
  "id": "88941235-6ed5-4184-a2ff-5339e2075958",
  "credential": "LCL4R2TPHDKQ",
  "scopes": ["orchestration:read"],
  "expiresAt": "2026-04-29T01:01:20.994Z"
}

`),
      ),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      layerSpawner,
    );
    return Effect.gen(function* () {
      const result = yield* SshTunnel.issueRemotePairingToken(target, undefined, ARCHIVE);
      assert.equal(result.credential, "LCL4R2TPHDKQ");
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("retains a bounded diagnostic tail when the tunnel exits before readiness", () =>
    Effect.gen(function* () {
      const diagnostic = "Connection refused: café";
      const output = new TextEncoder().encode(
        "old diagnostics\n" + "x".repeat(32_768) + "\n" + diagnostic,
      );
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-N")
            ? {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                stderr: Stream.make(output.subarray(0, output.length - 1), output.subarray(-1)),
              }
            : makeSuccessfulProcess('{"remotePort":3773}\n'),
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshCommandError);
          if (isSshCommandError(result.failure)) {
            assert.equal(result.failure.exitCode, 1);
            assert.equal(result.failure.stderr.length, 16_384);
            assert.isTrue(result.failure.stderr.endsWith(diagnostic));
            assert.equal(result.failure.message, result.failure.stderr.trim());
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("reports the real exit when reading tunnel diagnostics fails", () =>
    Effect.gen(function* () {
      const diagnostic = "Permission denied (publickey)";
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-N")
            ? {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                stderr: Stream.make(new TextEncoder().encode(diagnostic)).pipe(
                  Stream.concat(
                    Stream.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "Stream",
                        method: "read",
                        description: "stderr read failed",
                      }),
                    ),
                  ),
                ),
              }
            : makeSuccessfulProcess('{"remotePort":3773}\n'),
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshCommandError);
          if (isSshCommandError(result.failure)) {
            assert.equal(result.failure.exitCode, 255);
            assert.equal(result.failure.stderr, diagnostic);
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it("classifies only clear transport failures as an unreachable host", () => {
    const failure = (input: {
      readonly exitCode: number | null;
      readonly stderr: string;
      readonly stdout?: string;
      readonly message: string;
    }) =>
      new SshCommandError({
        command: ["ssh", "devbox"],
        exitCode: input.exitCode,
        ...(input.stdout === undefined ? {} : { stdout: input.stdout }),
        stderr: input.stderr,
        message: input.message,
      });

    // OpenSSH transport failures.
    assert.isTrue(
      SshTunnel.isSshHostUnreachableError(
        failure({
          exitCode: 255,
          stderr: "ssh: connect to host devbox port 22: Connection refused",
          message: "SSH command failed",
        }),
      ),
    );
    // A silent local timeout can mean the transport never came up.
    assert.isTrue(
      SshTunnel.isSshHostUnreachableError(
        failure({
          exitCode: null,
          stderr: "",
          message: "SSH command timed out after 90000ms.",
        }),
      ),
    );
    // A remote command that already answered (install progress) proves the host is reachable.
    assert.isFalse(
      SshTunnel.isSshHostUnreachableError(
        failure({
          exitCode: null,
          stderr: "T3_INSTALL_PROGRESS:installing\n",
          message: "SSH command timed out after 960000ms.",
        }),
      ),
    );
    // A remote command's own exit code is not a transport failure.
    assert.isFalse(
      SshTunnel.isSshHostUnreachableError(
        failure({
          exitCode: 7,
          stderr: "curl: (7) Failed to connect to example.test port 443: Connection refused",
          message: "SSH command failed (exit 7).",
        }),
      ),
    );
  });

  it.effect.each([
    {
      name: "a refused connection",
      diagnostic: "ssh: connect to host devbox port 22: Connection refused",
    },
    {
      name: "an unresolvable host",
      diagnostic:
        "ssh: Could not resolve hostname devbox: nodename nor servname provided, or not known",
    },
  ] as const)("fails fast while a target stays unreachable ($name)", (scenario) => {
    let reachable = false;
    let tunnelSpawns = 0;
    const spawner = ChildProcessSpawner.make((command) => {
      const args = commandArgs(command);
      if (args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
      if (args.includes("-N")) {
        tunnelSpawns += 1;
        if (!reachable) {
          return Effect.succeed({
            ...makeSuccessfulProcess(""),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
            stderr: Stream.make(new TextEncoder().encode(scenario.diagnostic)),
          });
        }
        return Effect.succeed(makeRunningProcess(() => undefined));
      }
      return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
    });
    // Never answer readiness while the host is unreachable, so the ssh exit is what decides.
    const httpClient = HttpClient.make((request) =>
      reachable ? testHttpClient.execute(request) : Effect.never,
    );
    const layer = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(HttpClient.HttpClient, httpClient),
      Layer.succeed(NetService.NetService, testNetService),
      SshAuth.SshPasswordPrompt.disabledLayer,
      SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
    );
    return Effect.gen(function* () {
      const manager = yield* SshTunnel.SshEnvironmentManager;
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      const first = yield* Effect.result(manager.ensureEnvironment(target));
      assert.isTrue(Result.isFailure(first));
      assert.equal(tunnelSpawns, 1);

      const blocked = yield* Effect.result(manager.ensureEnvironment(target));
      assert.isTrue(Result.isFailure(blocked));
      assert.equal(tunnelSpawns, 1, "the breaker skips the second dial");
      if (Result.isFailure(first) && Result.isFailure(blocked)) {
        assert.strictEqual(blocked.failure, first.failure);
      }

      yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 3_600_000);
      yield* TestClock.adjust(Duration.seconds(6));
      reachable = true;
      const recovered = yield* manager.ensureEnvironment(target);
      assert.equal(recovered.remotePort, 3773);
      assert.equal(tunnelSpawns, 2, "the breaker probes again after its backoff");
      yield* manager.disconnectEnvironment(target);
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("drops old unreachable hosts while retaining recent failures", () => {
    let launches = 0;
    const spawner = ChildProcessSpawner.make((command) => {
      if (commandArgs(command).includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
      launches += 1;
      return Effect.succeed({
        ...makeSuccessfulProcess(""),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
        stderr: Stream.make(new TextEncoder().encode("ssh: Connection refused")),
      });
    });
    const layer = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
      Layer.succeed(NetService.NetService, testNetService),
      SshAuth.SshPasswordPrompt.disabledLayer,
      SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
    );
    return Effect.gen(function* () {
      const manager = yield* SshTunnel.SshEnvironmentManager;
      const dial = (hostname: string) =>
        Effect.flip(
          manager.ensureEnvironment({
            alias: hostname,
            hostname,
            username: null,
            port: null,
          }),
        );
      for (let i = 0; i <= 128; i++) yield* dial(`host-${i}`);
      const before = launches;
      yield* dial("host-128");
      assert.equal(launches, before);
      yield* dial("host-0");
      assert.isAbove(launches, before);
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("fails a queued reconnect without dialing the unreachable host again", () =>
    Effect.gen(function* () {
      const firstTunnelStarted = yield* Deferred.make<void>();
      const secondResolved = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      let tunnelSpawns = 0;
      let resolutions = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            resolutions += 1;
            if (resolutions === 2) yield* Deferred.succeed(secondResolved, undefined);
            return makeSuccessfulProcess("");
          }
          if (args.includes("-N")) {
            tunnelSpawns += 1;
            yield* Deferred.succeed(firstTunnelStarted, undefined);
            yield* Deferred.await(releaseFirst);
            return {
              ...makeSuccessfulProcess(""),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
              stderr: Stream.make(
                new TextEncoder().encode("ssh: connect to host devbox port 22: Connection refused"),
              ),
            };
          }
          return makeSuccessfulProcess('{"remotePort":3773}\n');
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      return yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const first = yield* Effect.forkChild(Effect.result(manager.ensureEnvironment(target)));
        yield* Deferred.await(firstTunnelStarted);
        const second = yield* Effect.forkChild(Effect.result(manager.ensureEnvironment(target)));
        yield* Deferred.await(secondResolved);
        yield* Deferred.succeed(releaseFirst, undefined);
        const firstResult = yield* Fiber.join(first);
        const secondResult = yield* Fiber.join(second);
        assert.isTrue(Result.isFailure(firstResult));
        assert.isTrue(Result.isFailure(secondResult));
        assert.equal(tunnelSpawns, 1, "the queued caller does not dial");
        if (Result.isFailure(firstResult) && Result.isFailure(secondResult)) {
          assert.strictEqual(secondResult.failure, firstResult.failure);
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    {
      name: "no password",
      password: undefined,
      retryRequested: false,
      redials: false,
    },
    {
      name: "a cloud-sandbox password",
      password: { value: Redacted.make("secret"), source: "cloud-sandbox" as const },
      retryRequested: false,
      redials: false,
    },
    {
      name: "an explicit retry with a manual password",
      password: { value: Redacted.make("secret"), source: "manual" as const },
      retryRequested: true,
      redials: true,
    },
  ] as const)(
    "keys the unreachable breaker off an explicit retry ($name)",
    // A resolved password alone must not disable the breaker; only a caller declaring an explicit
    // retry (a user-typed password) asks for a fresh attempt.
    (scenario) =>
      Effect.gen(function* () {
        let tunnelSpawns = 0;
        let passwordResolutions = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
          if (args.includes("-N")) {
            tunnelSpawns += 1;
            return Effect.succeed({
              ...makeSuccessfulProcess(""),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
              stderr: Stream.make(
                new TextEncoder().encode("ssh: connect to host devbox port 22: Connection refused"),
              ),
            });
          }
          return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
        });
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.never),
          ),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        return yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
          const options = {
            passwordForTarget: () =>
              Effect.sync(() => {
                passwordResolutions += 1;
                return scenario.password;
              }),
            ...(scenario.retryRequested ? { bypassUnreachableBackoff: true } : {}),
          };
          const first = yield* Effect.result(manager.ensureEnvironment(target, options));
          assert.isTrue(Result.isFailure(first));
          assert.equal(tunnelSpawns, 1);
          assert.equal(passwordResolutions, 1);

          const second = yield* Effect.result(manager.ensureEnvironment(target, options));
          assert.isTrue(Result.isFailure(second));
          assert.equal(
            tunnelSpawns,
            scenario.redials ? 2 : 1,
            scenario.redials
              ? "an explicit retry dials immediately"
              : "the breaker skips the second dial",
          );
          assert.equal(
            passwordResolutions,
            scenario.redials ? 2 : 1,
            "a blocked attempt never resolves the password callback",
          );
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );

  it.effect("clears a stale unreachable breaker once a retry reaches the host", () =>
    Effect.gen(function* () {
      let launches = 0;
      let outcome: "unreachable" | "rejected" | "reachable" = "unreachable";
      const spawner = ChildProcessSpawner.make((command) => {
        const args = commandArgs(command);
        if (args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
        if (args.includes("-N")) return Effect.succeed(makeRunningProcess(() => undefined));
        launches += 1;
        if (outcome === "unreachable") {
          return Effect.succeed({
            ...makeSuccessfulProcess(""),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
            stderr: Stream.make(
              new TextEncoder().encode("ssh: connect to host devbox port 22: Connection refused"),
            ),
          });
        }
        if (outcome === "rejected") {
          return Effect.succeed({
            ...makeSuccessfulProcess(""),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
            stderr: Stream.make(
              new TextEncoder().encode("Permission denied (publickey,password)."),
            ),
          });
        }
        return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
      });
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      return yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const first = yield* Effect.result(manager.ensureEnvironment(target));
        assert.isTrue(Result.isFailure(first));
        assert.equal(launches, 1);

        const blocked = yield* Effect.result(manager.ensureEnvironment(target));
        assert.isTrue(Result.isFailure(blocked));
        assert.equal(launches, 1, "the breaker skips the dial while the backoff holds");

        // A user retry reaches the host and is rejected for authentication. That rejection proves
        // the host answers, so the stale "connection refused" breaker must not survive it.
        outcome = "rejected";
        const rejected = yield* Effect.result(
          manager.ensureEnvironment(target, {
            bypassUnreachableBackoff: true,
            passwordForTarget: () =>
              Effect.succeed({ value: Redacted.make("secret"), source: "manual" as const }),
          }),
        );
        assert.isTrue(Result.isFailure(rejected));
        if (Result.isFailure(rejected)) {
          assert.instanceOf(rejected.failure, SshPasswordPromptError);
          assert.include(rejected.failure.message, "ssh_manual_password_rejected");
        }
        assert.equal(launches, 2);

        outcome = "reachable";
        const recovered = yield* manager.ensureEnvironment(target);
        assert.equal(recovered.remotePort, 3773);
        assert.equal(launches, 3, "the stale breaker no longer blocks the next attempt");
        yield* manager.disconnectEnvironment(target);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("waits for a tunnel whose ssh connection outlasts the readiness timeout", () =>
    Effect.gen(function* () {
      const LOCAL_PORT = 41_773;
      // ssh spends ConnectTimeout on each unreachable address before the forward listens.
      const SSH_CONNECT_MS = 25_000;
      let forwardListensAt = Number.POSITIVE_INFINITY;
      const tunnelSpawned = yield* Deferred.make<void>();
      const forwardListening = (port: number) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => port === LOCAL_PORT && now >= forwardListensAt),
        );
      const spawner = ChildProcessSpawner.make((command) =>
        commandArgs(command).includes("-N")
          ? Effect.gen(function* () {
              forwardListensAt = (yield* Clock.currentTimeMillis) + SSH_CONNECT_MS;
              yield* Deferred.succeed(tunnelSpawned, undefined);
              return makeRunningProcess(() => undefined);
            })
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const httpClient = HttpClient.make((request) =>
        forwardListening(LOCAL_PORT).pipe(
          Effect.flatMap((listening) =>
            listening
              ? Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
                )
              : Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      description: `connect ECONNREFUSED 127.0.0.1:${LOCAL_PORT}`,
                    }),
                  }),
                ),
          ),
        ),
      );
      const net = NetService.NetService.of({
        ...testNetService,
        reserveLoopbackPort: () => Effect.succeed(LOCAL_PORT),
        canListenOnHost: (port) =>
          forwardListening(port).pipe(Effect.map((listening) => !listening)),
        isPortAvailableOnLoopback: (port) =>
          forwardListening(port).pipe(Effect.map((listening) => !listening)),
        hasListenerOnHost: (port) => forwardListening(port),
      });
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, net),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.seconds(60));
        const environment = yield* Fiber.join(ensure);
        assert.equal(environment.httpBaseUrl, `http://127.0.0.1:${LOCAL_PORT}/`);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    // Over a ~1s RTT link each request through the forward takes a few round trips.
    { condition: "responses take over a second", reconnectResponseMs: 2_500 },
    // ssh closes the forwarded connection when nothing listens on the remote port.
    { condition: "server is gone", reconnectResponseMs: 0, serverGone: true },
    {
      condition: "server is gone and the former port is occupied",
      reconnectResponseMs: 0,
      serverGone: true,
      portTaken: true,
    },
    // A live ssh whose forward gets no answer is a server that is only slow...
    { condition: "server outlasts the probe", reconnectResponseMs: 60_000 },
    // ...unless the system slept, when ssh can hold a connection it has not found dead yet.
    { condition: "ssh connection died in sleep", reconnectResponseMs: 60_000, resumed: true },
  ])("reconnects to a tunnel whose $condition", (scenario) =>
    Effect.gen(function* () {
      const { reconnectResponseMs, serverGone, portTaken, resumed } = scenario;
      const RESPONSE_MS = 2_500;
      const tunnelSpawned = yield* Deferred.make<void>();
      const reconnectProbed = yield* Deferred.make<void>();
      const forwardReplaced = yield* Deferred.make<void>();
      let forwards = 0;
      let connected = false;
      let reservations = 0;
      const forwardPorts: string[] = [];
      const spawner = ChildProcessSpawner.make((command) =>
        commandArgs(command).includes("-N")
          ? Effect.sync(() => {
              const args = commandArgs(command);
              forwardPorts.push(args[args.indexOf("-L") + 1]!);
              return ++forwards;
            }).pipe(
              Effect.flatMap((count) =>
                Deferred.succeed(count === 1 ? tunnelSpawned : forwardReplaced, undefined),
              ),
              Effect.as(makeRunningProcess(() => undefined)),
            )
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const httpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (connected) yield* Deferred.succeed(reconnectProbed, undefined);
          yield* Effect.sleep(Duration.millis(connected ? reconnectResponseMs : RESPONSE_MS));
          if (connected && serverGone && forwards === 1) {
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: "socket hang up",
              }),
            });
          }
          return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(
          NetService.NetService,
          NetService.NetService.of({
            ...testNetService,
            reserveLoopbackPort: () => Effect.sync(() => 41_773 + reservations++),
            canListenOnHost: () => Effect.succeed(!portTaken),
          }),
        ),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          Effect.result(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: null,
              port: null,
            }),
          ),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.seconds(60));
        const result = yield* Fiber.join(ensure);
        assert.isTrue(
          Result.isSuccess(result),
          Result.isFailure(result) ? result.failure.message : undefined,
        );
        if (Result.isFailure(result)) return;

        connected = true;
        if (resumed) yield* manager.markTunnelsUnverified;
        const reconnect = yield* Effect.forkChild(manager.ensureEnvironment(result.success.target));
        yield* Deferred.await(reconnectProbed);
        yield* TestClock.adjust(Duration.seconds(60));
        const outcome = yield* Effect.raceFirst(
          Fiber.join(reconnect).pipe(Effect.map((environment) => environment.httpBaseUrl)),
          Deferred.await(forwardReplaced).pipe(Effect.as("replaced the forward")),
        );
        const replaced = serverGone || resumed;
        assert.equal(outcome, replaced ? "replaced the forward" : result.success.httpBaseUrl);
        if (serverGone) {
          assert.deepEqual(forwardPorts, [
            "41773:127.0.0.1:3773",
            `${portTaken ? 41774 : 41773}:127.0.0.1:3773`,
          ]);
          yield* TestClock.adjust(Duration.seconds(60));
          const restored = yield* Fiber.join(reconnect);
          assert.equal(restored.httpBaseUrl, `http://127.0.0.1:${portTaken ? 41774 : 41773}/`);
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("replaces a forward whose ssh exited without probing its old port", () =>
    Effect.gen(function* () {
      let forwards = 0;
      let firstForwardAlive = true;
      // After ssh exits, its port is free; another OS account's listener answers there.
      let staleRequests = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!commandArgs(command).includes("-N"))
            return makeSuccessfulProcess('{"remotePort":3773}\n');
          const first = ++forwards === 1;
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.sync(() => !first || firstForwardAlive),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          if (!firstForwardAlive && forwards === 1) staleRequests++;
          return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const added = yield* manager.ensureEnvironment({
          alias: "devbox",
          hostname: "devbox",
          username: null,
          port: null,
        });
        firstForwardAlive = false;
        yield* manager.ensureEnvironment(added.target);
        assert.equal(forwards, 2);
        assert.equal(staleRequests, 0);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    {
      name: "a different explicit port",
      secondPort: 2222,
      retainSecond: false,
      killed: [2222],
      resolves: 2,
    },
  ])(
    "releases the failed add's tunnel with $name",
    ({ secondPort, retainSecond, killed, resolves }) =>
      Effect.gen(function* () {
        let configPort = 22;
        let resolutions = 0;
        const killedPorts: number[] = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            resolutions++;
            return Effect.succeed(
              makeSuccessfulProcess(`hostname 127.0.0.1\nuser developer\nport ${configPort}\n`),
            );
          }
          if (args.includes("-N")) {
            const port = Number(args[args.indexOf("-p") + 1]);
            return Effect.succeed(makeRunningProcess(() => killedPorts.push(port)));
          }
          return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
        });
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
          const first = yield* manager.ensureEnvironment(target, { claimTunnel: true });
          assert(first.tunnelClaim !== undefined);
          if (secondPort === undefined) {
            configPort = 2222;
            yield* manager.finishTunnelClaim(first.tunnelClaim, false);
          } else {
            if (!retainSecond) yield* manager.finishTunnelClaim(first.tunnelClaim, true);
            const second = yield* manager.ensureEnvironment(
              { ...target, port: secondPort },
              { claimTunnel: true },
            );
            assert(second.tunnelClaim !== undefined);
            if (retainSecond) {
              assert.strictEqual(second.httpBaseUrl, first.httpBaseUrl);
              yield* manager.finishTunnelClaim(first.tunnelClaim, false);
              assert.deepStrictEqual(killedPorts, []);
            }
            yield* manager.finishTunnelClaim(second.tunnelClaim, retainSecond);
          }
          assert.deepStrictEqual(killedPorts, killed);
          assert.strictEqual(resolutions, resolves);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );

  it.effect("reuses the local port when an idle tunnel is rebuilt", () =>
    Effect.gen(function* () {
      let reservations = 0;
      const spawner = ChildProcessSpawner.make((command) => {
        const args = commandArgs(command);
        if (args.includes("-G")) {
          return Effect.succeed(
            makeSuccessfulProcess(`hostname 127.0.0.1\nuser developer\nport 22\n`),
          );
        }
        if (args.includes("-N")) {
          return Effect.succeed(makeRunningProcess(() => undefined));
        }
        return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
      });
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(
          NetService.NetService,
          NetService.NetService.of({
            ...testNetService,
            reserveLoopbackPort: () => Effect.sync(() => 41_773 + reservations++),
          }),
        ),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const first = yield* manager.ensureEnvironment(target, { claimTunnel: true });
        assert(first.tunnelClaim !== undefined);
        yield* manager.finishTunnelClaim(first.tunnelClaim, false);
        const second = yield* manager.ensureEnvironment(target, { claimTunnel: true });
        assert(second.tunnelClaim !== undefined);
        assert.strictEqual(second.httpBaseUrl, "http://127.0.0.1:41773/");
        assert.strictEqual(reservations, 1);
        yield* manager.finishTunnelClaim(second.tunnelClaim, false);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("fails with a readiness error when ssh never connects", () =>
    Effect.gen(function* () {
      const tunnelSpawned = yield* Deferred.make<void>();
      let tunnelKilled = false;
      const spawner = ChildProcessSpawner.make((command) =>
        commandArgs(command).includes("-N")
          ? Deferred.succeed(tunnelSpawned, undefined).pipe(
              Effect.as(
                makeRunningProcess(() => {
                  tunnelKilled = true;
                }),
              ),
            )
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(
          NetService.NetService,
          NetService.NetService.of({
            ...testNetService,
            hasListenerOnHost: () => Effect.succeed(false),
          }),
        ),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          Effect.result(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: null,
              port: null,
            }),
          ),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.minutes(2));
        const result = yield* Fiber.join(ensure);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshReadinessError);
          assert.include(result.failure.message, "SSH connection to devbox did not come up");
        }
        assert.isTrue(tunnelKilled);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    {
      name: "does not ask for a password when the host key cannot be verified",
      stderr: "Host key verification failed.\r\n",
      expectedPromptAttempts: [],
    },
    {
      name: "asks for a password when the server rejects every key",
      stderr: "julius@devbox: Permission denied (publickey,password).\r\n",
      expectedPromptAttempts: [1],
    },
  ])("$name", ({ stderr, expectedPromptAttempts }) =>
    Effect.gen(function* () {
      const promptAttempts: Array<number> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-G")
            ? makeSuccessfulProcess("")
            : {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                stderr: Stream.make(new TextEncoder().encode(stderr)),
              },
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        Layer.succeed(
          SshAuth.SshPasswordPrompt,
          SshAuth.SshPasswordPrompt.of({
            isAvailable: true,
            request: (request) =>
              Effect.sync(() => {
                promptAttempts.push(request.attempt);
                return null;
              }),
          }),
        ),
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        assert.deepEqual(promptAttempts, expectedPromptAttempts);
        if (Result.isFailure(result)) {
          if (expectedPromptAttempts.length === 0) {
            assert.instanceOf(result.failure, SshCommandError);
            if (isSshCommandError(result.failure)) {
              assert.equal(result.failure.stderr, stderr);
            }
          } else {
            assert.instanceOf(result.failure, SshPasswordPromptError);
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each(["local tunnel", "remote server"] as const)(
    "waits for %s shutdown before reconnecting the same target",
    (stalledStep) =>
      Effect.gen(function* () {
        const shutdownStarted = yield* Deferred.make<void>();
        const finishShutdown = yield* Deferred.make<void>();
        const reconnectsStarted = yield* Deferred.make<void>();
        const pauseShutdown = Deferred.succeed(shutdownStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishShutdown)),
        );
        let resolutions = 0;
        let launches = 0;
        let tunnels = 0;
        let stops = 0;
        let remoteRunning = false;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = commandArgs(command);
            const isTarget = args.includes(target.alias);
            if (args.includes("-G")) {
              if (isTarget && ++resolutions === 4) {
                yield* Deferred.succeed(reconnectsStarted, undefined);
              }
              return makeSuccessfulProcess("");
            }
            if (args.includes("-N")) {
              const tunnel = makeRunningProcess(() => undefined);
              if (isTarget && ++tunnels === 1 && stalledStep === "local tunnel") {
                return {
                  ...tunnel,
                  kill: (options?: ChildProcess.KillOptions) =>
                    pauseShutdown.pipe(Effect.andThen(tunnel.kill(options))),
                };
              }
              return tunnel;
            }
            if (args.includes("-c")) {
              if (isTarget) {
                launches += 1;
                remoteRunning = true;
              }
              return makeSuccessfulProcess('{"remotePort":3773}\n');
            }
            const stop = makeSuccessfulProcess('{"stopped":true}\n');
            if (!isTarget) return stop;
            const pause = ++stops === 1 && stalledStep === "remote server";
            return {
              ...stop,
              exitCode: (pause ? pauseShutdown : Effect.void).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    remoteRunning = false;
                    return ChildProcessSpawner.ExitCode(0);
                  }),
                ),
              ),
            };
          }),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          yield* manager.ensureEnvironment(target);
          const disconnect = yield* Effect.forkChild(manager.disconnectEnvironment(target));
          yield* Deferred.await(shutdownStarted);
          const firstReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          const secondReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          yield* Deferred.await(reconnectsStarted);

          yield* manager.ensureEnvironment({
            alias: "other",
            hostname: "other",
            username: null,
            port: null,
          });
          yield* TestClock.adjust(Duration.zero);
          const launchesBeforeShutdown = launches;
          yield* Deferred.succeed(finishShutdown, undefined);
          yield* Fiber.join(disconnect);
          const first = yield* Fiber.join(firstReconnect);
          const second = yield* Fiber.join(secondReconnect);

          assert.equal(launchesBeforeShutdown, 1);
          assert.equal(launches, 2);
          assert.equal(tunnels, 2);
          assert.isTrue(remoteRunning);
          assert.equal(first.httpBaseUrl, second.httpBaseUrl);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishShutdown, undefined)),
          Effect.provide(layer),
          Effect.scoped,
        );
      }),
  );

  it.effect.each([{ name: "rides a live ControlMaster", masterLive: true }])(
    "when the tunnel cannot sign in again, $name",
    ({ masterLive }) =>
      Effect.gen(function* () {
        const denied = "julius@devbox: Permission denied (publickey,keyboard-interactive).\n";
        const openedForwards: Array<string | undefined> = [];
        const cancelledForwards: Array<string | undefined> = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const args = commandArgs(command);
            const forward = args.includes("-L") ? args[args.indexOf("-L") + 1] : undefined;
            const muxCommand = args.includes("-O") ? args[args.indexOf("-O") + 1] : undefined;
            const failed = (stderr: string) => ({
              ...makeSuccessfulProcess(""),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
              stderr: Stream.make(new TextEncoder().encode(stderr)),
            });
            if (args.includes("-G")) {
              return makeSuccessfulProcess("hostname devbox\ncontrolpath /tmp/t3-cm\n");
            }
            if (muxCommand === "check") {
              return masterLive
                ? makeSuccessfulProcess("")
                : failed("Control socket connect: ENOENT\n");
            }
            if (muxCommand === "cancel") {
              cancelledForwards.push(forward);
              return makeSuccessfulProcess("");
            }
            if (forward !== undefined) {
              // Only the signed-in master can pass the host's one-time-code prompt.
              if (!masterLive || args.includes("ControlPath=none")) return failed(denied);
              openedForwards.push(forward);
              return muxCommand === "forward"
                ? makeSuccessfulProcess("")
                : makeRunningProcess(() => undefined);
            }
            return makeSuccessfulProcess('{"remotePort":3773}\n');
          }),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              openedForwards.length > 0 ? testHttpClient.execute(request) : Effect.never,
            ),
          ),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const result = yield* Effect.result(manager.ensureEnvironment(target));
          if (!masterLive) {
            assert.isTrue(Result.isFailure(result));
            if (Result.isFailure(result)) {
              assert.instanceOf(result.failure, SshCommandError);
              assert.include(result.failure.message, "Permission denied");
            }
            assert.deepEqual(openedForwards, []);
            return;
          }
          assert.equal(
            Result.isFailure(result) ? result.failure.message : "connected",
            "connected",
          );
          assert.lengthOf(openedForwards, 1);
          yield* manager.disconnectEnvironment(target);
          // The master keeps a forward after the client that asked for it exits.
          assert.deepEqual(cancelledForwards, openedForwards);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );
});

// On Linux kill -0 accepts a thread ID and kill <tid> signals its whole process,
// but ps lists only thread-group leaders. After a reboot the managed pid file can
// name a thread or a whole process that is not our server.
describe.runIf(HostProcess.Platform.defaultValue() === "linux")("stale managed pid file", () => {
  const FAKE_SERVER = `const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const server = http.createServer((request, response) => {
  // Closes the listener but stays up, like a server stuck in its teardown.
  if (request.url === "/stop") {
    server.close();
    // A server in its teardown has already acted on SIGTERM; another one changes nothing.
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1 << 30);
    response.setHeader("connection", "close");
  }
  response.end("ok");
});
const host = args.includes("--host") ? flag("--host") : "127.0.0.1";
server.listen(Number(flag("--port") ?? 0), host, () => {
  const port = server.address().port;
  const base = flag("--base-dir");
  if (base) {
    const origin = "http://" + (host.includes(":") ? "[" + host + "]" : host) + ":" + port;
    fs.mkdirSync(path.join(base, "userdata"), { recursive: true });
    fs.writeFileSync(
      path.join(base, "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid, port, origin }),
    );
  }
  console.log(port);
});
`;
  const target = { alias: "devbox", hostname: "devbox", username: null, port: null } as const;
  const staleIds = ["a thread of an unrelated process", "an unrelated process"] as const;

  const isRunning = (pid: number) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`/proc/${pid}/stat`)).pipe(
      Effect.map((stat) => !/^\d+ \(.*\) Z/u.test(stat)),
      Effect.orElseSucceed(() => false),
    );

  const prepare = (staleId: (typeof staleIds)[number]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stale-pid-" });
      const home = `${root}/home`;
      const fakeServer = `${root}/fake-t3.cjs`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.writeFileString(fakeServer, FAKE_SERVER);
      // Runs the remote command locally under the temp HOME. setsid keeps a launched server alive
      // when the command's process group goes away, as sshd would.
      const sshAsLocalShell = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== "ssh") {
          return realSpawner.spawn(command);
        }
        if (command.args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
        const stateKey = launchStateKey(command);
        const remoteArgs =
          stateKey === undefined
            ? command.args.slice(command.args.indexOf("--") + 2)
            : ["sh", "-s", "--", ...stateKey.split(" ")];
        return realSpawner.spawn(
          ChildProcess.make("setsid", ["-w", ...remoteArgs], {
            ...command.options,
            env: { PATH: process.env.PATH ?? "", HOME: home },
            extendEnv: false,
          }),
        );
      });
      const holder = yield* realSpawner.spawn(ChildProcess.make("node", [fakeServer]));
      const holderPort = Number(
        Option.getOrThrow(
          yield* holder.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
        ),
      );
      const tid = Number(
        (yield* fs.readDirectory(`/proc/${holder.pid}/task`)).find(
          (task) => task !== `${holder.pid}`,
        ),
      );
      assert.isTrue(Number.isInteger(tid));
      return {
        fs,
        home,
        fakeServer,
        holder,
        holderPort,
        sshAsLocalShell,
        staleId: staleId === "an unrelated process" ? holder.pid : tid,
        stateDir: `${home}/.t3/ssh-launch/${yield* remoteStateKey(target)}`,
      };
    });

  it.live.each(staleIds)("launches a fresh server when the managed pid file names %s", (kind) =>
    Effect.gen(function* () {
      const { fs, home, fakeServer, holderPort, sshAsLocalShell, staleId, stateDir } =
        yield* prepare(kind);
      const launch = SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: fakeServer,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));
      const readPid = fs
        .readFileString(`${stateDir}/pid`)
        .pipe(Effect.map((pid) => Number(pid.trim())));
      const launchedPids: Array<number> = [];
      yield* Effect.addFinalizer(() =>
        Effect.forEach(launchedPids, (pid) =>
          Effect.sync(() => {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }),
        ),
      );

      const first = yield* launch;
      const firstPid = yield* readPid;
      launchedPids.push(firstPid);
      assert.deepEqual(yield* launch, first);
      assert.equal(yield* readPid, firstPid);

      // Reboot: our server is gone and its recorded PID now names something that
      // answers on the recorded port.
      process.kill(firstPid, "SIGKILL");
      yield* fs.remove(`${home}/.t3/userdata/server-runtime.json`);
      yield* fs.writeFileString(`${stateDir}/pid`, `${staleId}\n`);
      yield* fs.writeFileString(`${stateDir}/port`, `${holderPort}\n`);

      const relaunched = yield* launch;
      const pid = yield* readPid;
      if (pid !== staleId) launchedPids.push(pid);
      assert.notEqual(
        relaunched.remotePort,
        holderPort,
        `the launcher kept ${kind} as its running server`,
      );
      assert.isTrue(yield* isRunning(pid));
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
  );

  it.live("a reconnect replaces a previous server stuck shutting down", () =>
    Effect.gen(function* () {
      const { fs, fakeServer, sshAsLocalShell, stateDir } = yield* prepare("an unrelated process");
      const launch = SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: fakeServer,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));

      const first = yield* launch;
      const stuckPid = Number((yield* fs.readFileString(`${stateDir}/pid`)).trim());
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(stuckPid, "SIGKILL");
          } catch {}
        }),
      );
      yield* HttpClient.get(`http://127.0.0.1:${first.remotePort}/stop`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );

      const second = yield* launch;
      const newPid = Number((yield* fs.readFileString(`${stateDir}/pid`)).trim());
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(newPid, "SIGKILL");
          } catch {}
        }),
      );
      assert.equal(second.remoteServerKind, "managed");
      assert.notEqual(newPid, stuckPid);
      assert.isFalse(yield* isRunning(stuckPid), "the stuck server was left running");
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
  );

  it.live("an update replaces the managed server after its connection is renamed", () =>
    Effect.gen(function* () {
      const { fs, home, fakeServer, sshAsLocalShell, stateDir } =
        yield* prepare("an unrelated process");
      const updatedServer = `${home}/fake-t3-next.cjs`;
      yield* fs.writeFileString(updatedServer, FAKE_SERVER);
      const renamed = { ...target, alias: "devbox-renamed" };
      const launch = (
        launchTarget: typeof renamed,
        nodeScriptPath: string,
        launcherId: string | null = "a".repeat(32),
      ) =>
        SshTunnel.launchOrReuseRemoteServer(
          launchTarget,
          undefined,
          { nodeScriptPath },
          launcherId,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));
      const runtimePid = fs
        .readFileString(`${home}/.t3/userdata/server-runtime.json`)
        .pipe(Effect.map((runtime) => Number(JSON.parse(runtime).pid)));
      const launchedPids: Array<number> = [];
      yield* Effect.addFinalizer(() =>
        Effect.forEach(launchedPids, (pid) =>
          Effect.sync(() => {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }),
        ),
      );

      assert.equal((yield* launch(target, fakeServer)).remoteServerKind, "managed");
      const originalPid = yield* runtimePid;
      launchedPids.push(originalPid);

      // Another desktop on another version shares the server; it must not take it over.
      const otherDesktop = yield* launch(
        { ...target, alias: "devbox-other" },
        updatedServer,
        "b".repeat(32),
      );
      assert.equal(otherDesktop.remoteServerKind, "external");
      assert.isTrue(yield* isRunning(originalPid), "another desktop replaced the server");

      const afterRename = yield* launch(renamed, fakeServer);
      assert.equal(yield* runtimePid, originalPid, "renaming alone restarted the server");
      assert.equal(
        yield* fs.readFileString(`${stateDir}/managed`),
        "external\n",
        "the old alias still owns the server, so its disconnect would stop it",
      );
      const afterUpdate = yield* launch(renamed, updatedServer);
      launchedPids.push(yield* runtimePid);
      assert.deepEqual(
        [afterRename.remoteServerKind, afterUpdate.remoteServerKind],
        ["managed", "managed"],
      );
      assert.isFalse(
        yield* isRunning(originalPid),
        "the update left the server launched under the old alias running",
      );

      // A rename and an update in one reconnect still replace the server.
      const updatedPid = yield* runtimePid;
      const renamedAndUpdated = yield* launch({ ...target, alias: "devbox-again" }, fakeServer);
      launchedPids.push(yield* runtimePid);
      assert.equal(renamedAndUpdated.remoteServerKind, "managed");
      assert.isFalse(yield* isRunning(updatedPid), "a rename with an update kept the old server");

      // A server that a launch without an ID started under a reused key is not this desktop's.
      const again = { ...target, alias: "devbox-again" };
      process.kill(yield* runtimePid, "SIGKILL");
      assert.equal((yield* launch(again, fakeServer, null)).remoteServerKind, "managed");
      const unownedPid = yield* runtimePid;
      launchedPids.push(unownedPid);
      const final = yield* launch({ ...target, alias: "devbox-final" }, updatedServer);
      assert.equal(final.remoteServerKind, "external");
      assert.isTrue(yield* isRunning(unownedPid), "a stale launcher ID claimed another's server");
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
  );

  it.live("adopts a running server bound to IPv6 loopback", () =>
    Effect.gen(function* () {
      const { home, fakeServer, sshAsLocalShell } = yield* prepare("an unrelated process");
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const external = yield* realSpawner.spawn(
        ChildProcess.make("node", [
          fakeServer,
          "--host",
          "::1",
          "--port",
          "0",
          "--base-dir",
          `${home}/.t3`,
        ]),
      );
      const externalPort = Number(
        Option.getOrThrow(
          yield* external.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
        ),
      );

      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: fakeServer,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));
      if (result.remoteServerKind === "managed") {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(
                Number(
                  JSON.parse(
                    NodeFS.readFileSync(`${home}/.t3/userdata/server-runtime.json`, "utf8"),
                  ).pid,
                ),
                "SIGKILL",
              );
            } catch {}
          }),
        );
      }

      assert.equal(result.remoteServerKind, "external");
      assert.equal(result.remotePort, externalPort);
      assert.equal(result.remoteHost, "::1");
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
    ),
  );

  it.live(
    "another desktop with the same connection details neither owns nor stops the server",
    () =>
      Effect.gen(function* () {
        const { fs, home, fakeServer, sshAsLocalShell, stateDir } =
          yield* prepare("an unrelated process");
        const launch = (launcherId: string) =>
          SshTunnel.launchOrReuseRemoteServer(
            target,
            undefined,
            { nodeScriptPath: fakeServer },
            launcherId,
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));
        const runtimePid = fs
          .readFileString(`${home}/.t3/userdata/server-runtime.json`)
          .pipe(Effect.map((runtime) => Number(JSON.parse(runtime).pid)));

        assert.equal((yield* launch("a".repeat(32))).remoteServerKind, "managed");
        const serverPid = yield* runtimePid;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(serverPid, "SIGKILL");
            } catch {}
          }),
        );

        const otherDesktop = yield* launch("b".repeat(32));
        assert.equal(
          yield* fs.readFileString(`${stateDir}/launcher`),
          `${"a".repeat(32)}\n`,
          "the second desktop recorded itself as the server's launcher",
        );
        assert.equal(otherDesktop.remoteServerKind, "external");

        const layer = Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({
            resolveCliRunner: Effect.succeed(ARCHIVE),
            resolveLauncherId: Effect.succeed("b".repeat(32)),
          }),
        );
        yield* Effect.flatMap(SshTunnel.SshEnvironmentManager, (manager) =>
          manager.disconnectEnvironment(target),
        ).pipe(Effect.provide(layer));
        assert.isTrue(
          yield* isRunning(serverPid),
          "the second desktop's disconnect stopped the server the first desktop launched",
        );
      }).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
      ),
  );

  it.live.each(staleIds)("disconnecting does not signal %s named by the managed pid file", (kind) =>
    Effect.gen(function* () {
      const { fs, holder, sshAsLocalShell, staleId, stateDir } = yield* prepare(kind);
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/pid`, `${staleId}\n`);
      yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );

      yield* Effect.flatMap(SshTunnel.SshEnvironmentManager, (manager) =>
        manager.disconnectEnvironment(target),
      ).pipe(Effect.provide(layer));
      assert.isTrue(yield* isRunning(holder.pid), `disconnecting signalled ${kind}`);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

// On macOS, Node can bind 127.0.0.1:<port> while another process (such as the
// desktop app with network access on) listens on *:<port>. Linux refuses that
// bind unless both sockets set SO_REUSEPORT, so on Linux the preload adds it to
// the picker's probe and the holder sets it too.

// Reuse decisions live in generated shell, so drive the real launch script in
// a temporary HOME. Each archive version gets a pre-installed fake runtime
// whose server writes the default runtime file the way `t3 serve` does.
describe("archive launch script", () => {
  const windowsHost = HostProcess.Platform.defaultValue() === "win32";
  const FAKE_T3 = `const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const [version, ...args] = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const probe = (port) =>
  new Promise((resolve) => {
    http
      .get({ hostname: "127.0.0.1", port, path: "/", timeout: 1000 }, (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      })
      .once("error", () => resolve(false));
  });
const canBind = (port) =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
(async () => {
  if (args[0] === "--version") return console.log(version);
  if (args[0] === "serve") {
    const server = http.createServer((_request, response) => response.end("ok"));
    server.listen(Number(flag("--port")), "127.0.0.1", () => {
      const port = server.address().port;
      const userdata = path.join(flag("--base-dir"), "userdata");
      fs.mkdirSync(userdata, { recursive: true });
      fs.writeFileSync(
        path.join(userdata, "server-runtime.json"),
        JSON.stringify({
          version: 1,
          pid: process.pid,
          port,
          origin: "http://127.0.0.1:" + port,
          startedAt: new Date().toISOString(),
          serverVersion: version,
        }),
      );
    });
    return;
  }
  const [helper, a, b, c] = args.slice(1);
  if (helper === "pick-port") {
    const start = Number(fs.existsSync(a) ? fs.readFileSync(a, "utf8") : b);
    for (let port = start; port < start + Number(c); port += 1) {
      if (await canBind(port)) return process.stdout.write(String(port));
    }
  } else if (helper === "wait-ready") {
    const deadline = Date.now() + Number(b);
    while (Date.now() < deadline) {
      if (await probe(Number(a))) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } else if (helper === "runtime-port") {
    try {
      const runtime = JSON.parse(fs.readFileSync(a, "utf8"));
      process.kill(runtime.pid, 0);
      return process.stdout.write(runtime.pid + " " + runtime.port);
    } catch {}
  } else if (helper === "keep-server") {
    try {
      const runtime = JSON.parse(fs.readFileSync(a, "utf8"));
      const order = runtime.serverVersion.localeCompare(version, "en", { numeric: true });
      if (String(runtime.pid) === b && order >= 0) return;
    } catch {}
  }
  process.exitCode = 1;
})();
`;

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const freeLoopbackPort = Effect.callback<number>((resume) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        resume(Effect.succeed(typeof address === "object" && address ? address.port : 0)),
      );
    });
  });

  const runScript = (home: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(ChildProcess.make("sh", args, { env: { HOME: home } }));
      const collect = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
        stream.pipe(Stream.decodeText(), Stream.mkString);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode };
    });

  // Installs a fake runtime per version so the runner never downloads. The
  // seeded remembered port keeps the test off the default 3773, which a live
  // T3 on this machine may own.
  const prepareLaunch = (versions: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-launch-" });
      const home = `${root}/home`;
      const stateDir = `${home}/.t3/ssh-launch/test-state`;
      const fakeT3 = `${root}/fake-t3.cjs`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/port`, `${yield* freeLoopbackPort}\n`);
      yield* fs.writeFileString(fakeT3, FAKE_T3);
      for (const version of versions) {
        const runtimeDir = `${home}/.t3/runtime/versions/${version}`;
        yield* fs.makeDirectory(runtimeDir, { recursive: true });
        // The runner gets only HOME, so `node` would resolve on sh's default PATH, which may not have it.
        yield* fs.writeFileString(
          `${runtimeDir}/t3`,
          `#!/bin/sh\nexec '${process.execPath}' '${fakeT3}' '${version}' "$@"\n`,
        );
        yield* fs.chmod(`${runtimeDir}/t3`, 0o755);
        yield* fs.writeFileString(`${runtimeDir}/.install-complete`, `${version}\n`);
      }
      const readManagedPid = fs
        .readFileString(`${stateDir}/pid`)
        .pipe(Effect.map((pid) => Number(pid.trim())));
      const readServerVersion = fs
        .readFileString(`${home}/.t3/userdata/server-runtime.json`)
        .pipe(Effect.map((raw) => (JSON.parse(raw) as { serverVersion: string }).serverVersion));
      // Launched servers outlive the script, so stop each PID it recorded.
      const launchedPids = new Set<number>();
      yield* Effect.addFinalizer(() =>
        readManagedPid.pipe(
          Effect.map((pid) => [...launchedPids, pid]),
          Effect.orElseSucceed(() => [...launchedPids]),
          Effect.map((pids) => {
            for (const pid of pids) {
              if (isAlive(pid)) process.kill(pid, "SIGKILL");
            }
          }),
        ),
      );
      const connect = (
        archiveVersion: string,
        replaceExistingServer = false,
        stateKey = "test-state",
      ) =>
        Effect.gen(function* () {
          const launch = `${root}/launch-${archiveVersion}.sh`;
          yield* fs.writeFileString(
            launch,
            SshTunnel.buildRemoteLaunchScript({ archiveVersion, replaceExistingServer }),
          );
          const result = yield* runScript(home, [launch, stateKey, "a".repeat(32)]);
          assert.equal(result.exitCode, 0, result.stderr);
          const pid = Number(
            (yield* fs.readFileString(`${home}/.t3/ssh-launch/${stateKey}/pid`)).trim(),
          );
          launchedPids.add(pid);
          return pid;
        });
      return { connect, home, fs, readManagedPid, readServerVersion };
    });

  it.live.skipIf(windowsHost)(
    "a reconnect from an older client keeps a newer managed server running",
    () =>
      Effect.gen(function* () {
        const { connect, readServerVersion } = yield* prepareLaunch(["0.1.5", "0.1.6"]);
        const newerPid = yield* connect("0.1.6");
        assert.equal(yield* readServerVersion, "0.1.6");

        const pidAfterOlderClient = yield* connect("0.1.5");
        assert.isTrue(
          isAlive(newerPid),
          "the 0.1.6 managed server was killed by a 0.1.5 reconnect",
        );
        assert.equal(pidAfterOlderClient, newerPid);
        assert.equal(yield* readServerVersion, "0.1.6");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // An NFS home can carry a ~/.t3 symlink whose target exists only on another host.
  it.live.skipIf(windowsHost)("launches through a ~/.t3 symlink whose target is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dangling-home-" });
      const home = `${root}/home`;
      const target = `${root}/shared/t3`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.symlink(target, `${home}/.t3`);
      const launch = `${root}/launch.sh`;
      yield* fs.writeFileString(
        launch,
        SshTunnel.buildRemoteLaunchScript({
          archiveVersion: "0.1.6",
          releaseBaseUrl: "http://127.0.0.1:9",
        }),
      );
      const result = yield* runScript(home, [launch, "test-state"]);
      assert.notInclude(result.stderr, "File exists");
      assert.isTrue(yield* fs.exists(`${target}/ssh-launch/test-state`), result.stderr);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(windowsHost)("changes a managed archive version only on explicit update", () =>
    Effect.gen(function* () {
      const { connect, home, fs, readServerVersion } = yield* prepareLaunch(["0.1.5", "0.1.6"]);
      const olderPid = yield* connect("0.1.5");

      assert.equal(yield* connect("0.1.6"), olderPid);
      assert.equal(yield* connect("0.1.7"), olderPid);
      assert.equal(yield* connect("0.1.7", false, "renamed-state"), olderPid);
      assert.equal(yield* readServerVersion, "0.1.5");

      const newerPid = yield* connect("0.1.6", true, "renamed-state");
      assert.notEqual(newerPid, olderPid);
      assert.isFalse(isAlive(olderPid));
      assert.equal(yield* readServerVersion, "0.1.6");

      const oldRunner = SshTunnel.buildRemoteT3RunnerScript({
        archiveVersion: "0.1.5",
        releaseBaseUrl: "http://127.0.0.1:9",
      });
      yield* fs.writeFileString(`${home}/.t3/ssh-launch/test-state/run-t3.sh`, oldRunner);
      yield* fs.remove(`${home}/.t3/runtime/versions/0.1.5`, { recursive: true });
      assert.equal(yield* connect("0.1.7"), newerPid);
      assert.equal(yield* readServerVersion, "0.1.6");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.layer(Layer.succeed(HttpClient.HttpClient, noDownloadHttpClient))(
  "SSH launch during desktop update",
  (it) => {
    it.effect("archive launcher reuses the replacement without host Node", () =>
      Effect.gen(function* () {
        const script = yield* captureLauncherFor({ archiveVersion: "1.2.3" });
        const result = runLauncher(script, {
          archive: true,
          marker: { startedAt: 0, expiresAt: 60_000 },
          readyAt: 2_000,
        });
        assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
        assert.equal(result.now, 2_000);
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      }),
    );

    it.effect("reuses a recorded managed server without runtime metadata or an update wait", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          marker: { startedAt: 0, expiresAt: 60_000 },
          recordedKind: "managed",
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.equal(result.now, 0);
        assert.isFalse(result.events.some((event) => event.startsWith("kill ")));
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      }),
    );

    it.effect("probes a managed server its runtime record names only once on reconnect", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          recordedKind: "managed",
          initialPort: 5999,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.lengthOf(
          result.events.filter((event) => event.startsWith("probe ")),
          1,
        );
      }),
    );

    it.effect(
      "starts a server instead of adopting a recorded external port nothing vouches for",
      () =>
        Effect.gen(function* () {
          // No runtime record names the port, so whatever answers there may be another account's.
          const result = runLauncher(yield* captureLauncher, { recordedKind: "external" });
          assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
          assert.isTrue(result.events.some((event) => event.startsWith("start ")));
        }),
    );

    // The claim names a boot and PID namespace, which only Linux exposes.
    const noMachineId = !NodeFS.existsSync("/proc/self/ns/pid");
    const bothLaunchers = Effect.gen(function* () {
      return [
        { archive: false, script: yield* captureLauncher },
        { archive: true, script: yield* captureLauncherFor({ archiveVersion: "1.2.3" }) },
      ];
    });

    it.effect.skipIf(noMachineId)(
      "names the other machine whose server holds a shared home instead of waiting",
      () =>
        Effect.gen(function* () {
          for (const { archive, script } of yield* bothLaunchers) {
            const result = runLauncher(script, {
              archive,
              serverOwner: { machine: "another-boot-pid1@host-a.sqlite", held: true },
              allowFailure: true,
            });
            assert.equal(result.status, 1);
            assert.include(result.stderr, "runs on host-a, which shares this home directory");
            assert.equal(result.now, 0);
            assert.isFalse(result.events.some((event) => event.startsWith("start ")));
          }
        }),
    );

    it.effect.skipIf(noMachineId)(
      "waits for a local server beside the claim a crashed machine left in a shared home",
      () =>
        Effect.gen(function* () {
          for (const { archive, script } of yield* bothLaunchers) {
            const result = runLauncher(script, {
              archive,
              serverOwner: { machine: "another-boot-pid1@host-a.sqlite", held: false },
              readyAt: 3_000,
            });
            assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
            assert.equal(result.now, 3_000);
          }
        }),
    );

    it.effect.skipIf(noMachineId)(
      "waits for this machine's server when it claimed the home under an earlier hostname",
      () =>
        Effect.gen(function* () {
          const machine =
            `${NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}-${NodeFS.readlinkSync("/proc/self/ns/pid")}`.replace(
              /[^a-z0-9-]/gi,
              "",
            );
          for (const { archive, script } of yield* bothLaunchers) {
            const result = runLauncher(script, {
              archive,
              serverOwner: { machine: `${machine}@earlier-name.sqlite`, held: true },
              readyAt: 3_000,
            });
            assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
            assert.equal(result.now, 3_000);
          }
        }),
    );

    it.effect.each([
      ["malformed", "broken"],
      ["future", { startedAt: 1_000, expiresAt: 61_000 }],
      ["expired", { startedAt: -60_000, expiresAt: 0 }],
    ] as const)("preserves %s markers without waiting", ([, marker]) =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, { marker });
        assert.equal(result.now, 0);
        assert.isTrue(result.markerExists);
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      }),
    );

    it.effect("bounds the wait when the host clock jumps back", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          marker: { startedAt: 0, expiresAt: 60_000 },
          clockJump: -30_000,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.isBelow(result.events.filter((event) => event.startsWith("runtime ")).length, 62);
      }),
    );

    it.effect("refreshes runtime after readiness removes the marker between polls", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          marker: { startedAt: 0, expiresAt: 60_000 },
          readyAt: 8_000,
          clearMarkerOnReady: true,
        });
        assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
        assert.equal(result.now, 8_000);
        assert.isFalse(result.markerExists);
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
        assert.isFalse(result.events.some((event) => event.startsWith("kill ")));
      }),
    );

    it.effect("reuses a runtime published before the first marker read", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          marker: { startedAt: 0, expiresAt: 60_000 },
          publishAfterFirstRuntimeRead: true,
        });
        assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
        assert.equal(result.now, 0);
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      }),
    );

    it.effect("keeps a recorded external port while the runtime record names it", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          recordedKind: "external",
          initialPort: 5999,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "external" });
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      }),
    );

    it.effect("waits across the eight-second installer gap and reuses the replacement server", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          marker: { startedAt: 0, expiresAt: 60_000 },
          readyAt: 8_000,
        });
        assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
        assert.equal(result.now, 8_000);
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
        assert.isAtLeast(result.events.filter((event) => event.startsWith("runtime ")).length, 2);
      }),
    );

    it.effect("keeps waiting while a stale runtime record points at a dead port", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          marker: { startedAt: 0, expiresAt: 60_000 },
          initialPort: 3773,
          readyAt: 3_000,
        });
        assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
        assert.equal(result.now, 3_000);
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      }),
    );

    it.effect("starts a server when the marker expires without a replacement becoming ready", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          marker: { startedAt: 0, expiresAt: 60_000 },
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.isAtLeast(result.now, 60_000);
        assert.isAtMost(result.now, 61_000);
        assert.isTrue(result.markerExists, "an expired marker is ignored, not deleted");
        assert.equal(result.events.filter((event) => event.startsWith("start ")).length, 1);
      }),
    );

    it.effect.each([false, true])(
      "waits for a boot service between two servers (archive: %s)",
      (archive) =>
        Effect.gen(function* () {
          const script = yield* archive
            ? captureLauncherFor({ archiveVersion: "1.2.3" })
            : captureLauncher;
          const result = runLauncher(script, { archive, serviceServing: true, readyAt: 5_000 });
          assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
          assert.equal(result.now, 5_000);
          assert.isFalse(result.events.some((event) => event.startsWith("start ")));
        }),
    );

    it.effect("fails without starting a second server when the home's owner never answers", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          serviceServing: true,
          allowFailure: true,
        });
        assert.equal(result.status, 1);
        assert.include(result.stderr, "no second server was started");
        assert.equal(result.now, 60_000);
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      }),
    );

    it.effect("does not contend for the launch lock while the SSH script is incomplete", () =>
      Effect.gen(function* () {
        const script = yield* captureLauncher;
        // Stop inside the last conditional so even an incremental shell reports a syntax error.
        const end = script.lastIndexOf("\nfi\n");
        assert.isAbove(end, 0);
        const result = runLauncher(script.slice(0, end), {
          launchLocks: { lock: `${process.pid}\n`, releaseAt: 1_000 },
          allowFailure: true,
        });
        assert.equal(result.now, 0);
        assert.notEqual(result.status, 0);
      }),
    );

    it.effect("exits after reporting readiness without reading another command from SSH", () =>
      Effect.gen(function* () {
        // A sentinel after the script makes an extra read fail without a wall-clock timeout.
        const result = runLauncher(`${yield* captureLauncher}\nexit 86\n`, { allowFailure: true });
        assert.equal(result.status, 0);
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      }),
    );

    it.effect("recovers once a full disk that broke the launch lock's owner writes frees up", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          lockWritesFailUntil: 5_000,
          allowFailure: true,
        });
        assert.equal(result.stderr, "");
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      }),
    );

    it.effect.each([
      ["dead owner", "99999999\n", 0],
      ["empty file", "", 4_000],
    ] as const)(
      "launches without deleting an abandoned recovery lock (%s)",
      ([, breakLock, expectedNow]) =>
        Effect.gen(function* () {
          const result = runLauncher(yield* captureLauncher, {
            launchLocks: { lock: "99999999\n", breakLock },
          });
          assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
          assert.equal(result.now, expectedNow);
          assert.isTrue(result.breakLockExists);
        }),
    );

    it.effect("waits for a live recovery lock instead of failing fast", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          launchLocks: { lock: "99999999\n", breakLock: `${process.pid}\n`, releaseAt: 2_000 },
        });
        assert.equal(result.now, 2_000);
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      }),
    );

    it.effect("starts immediately without a marker", () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {});
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.equal(result.now, 0);
        assert.equal(result.events.filter((event) => event.startsWith("start ")).length, 1);
        assert.equal(result.events.filter((event) => event.startsWith("marker ")).length, 1);
        assert.equal(result.events.filter((event) => event.startsWith("runtime ")).length, 1);
      }),
    );
  },
);
