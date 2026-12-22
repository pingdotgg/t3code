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
import { DATABASE_MIGRATION_PROGRESS_MESSAGE } from "@t3tools/shared/databaseMigrationLog";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { captureLauncher, captureLauncherFor, runLauncher } from "./launcherTestHarness.ts";
import * as SshAuth from "./auth.ts";
import { remoteStateKey } from "./command.ts";
import { SshCommandError, SshPasswordPromptError, SshReadinessError } from "./errors.ts";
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

function commandEnvString(command: ChildProcess.Command, key: string): string | undefined {
  if (command._tag !== "StandardCommand") {
    return undefined;
  }
  const value = command.options.env?.[key];
  return typeof value === "string" ? value : undefined;
}

const postLiveAskpass = (
  command: ChildProcess.Command,
  prompt: string,
  promptMode = "",
): Effect.Effect<{ readonly status: number; readonly secret: string | null }> =>
  Effect.callback((resume) => {
    const url = commandEnvString(command, "T3_SSH_ASKPASS_URL");
    const token = commandEnvString(command, "T3_SSH_ASKPASS_TOKEN");
    if (!url || !token) {
      resume(Effect.succeed({ status: 0, secret: null }));
      return;
    }
    const payload = JSON.stringify({ prompt, promptMode });
    const parsed = new URL(url);
    const req = NodeHttp.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let secret: string | null = null;
          if (res.statusCode === 200) {
            secret = (JSON.parse(raw) as { readonly secret: string }).secret;
          }
          resume(Effect.succeed({ status: res.statusCode ?? 0, secret }));
        });
      },
    );
    req.on("error", (error) => resume(Effect.die(error)));
    req.end(payload);
    return Effect.sync(() => {
      req.destroy();
    });
  });

const ARCHIVE = { archiveVersion: "1.2.3-preview.20260911.4" } as const;

// The launch's POSIX bootstrap without the account login shell around it, so the
// test machine's login profile cannot move HOME.
const launchStateKey = (command: ChildProcess.Command) =>
  /exec sh -s -- ([^"]+)"/u.exec(commandArgs(command).join(" "))?.[1];

describe("ssh tunnel scripts", () => {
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

  it("names a mirror without its credentials when its download fails", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
    try {
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(NodePath.join(root, "home"));
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        `#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(bin, "curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
      const runner = NodePath.join(root, "run-t3.sh");
      NodeFS.writeFileSync(
        runner,
        SshTunnel.buildRemoteT3RunnerScript({
          ...ARCHIVE,
          releaseBaseUrl: "https://mirror-user:mirror-secret@mirror.example/t3",
        }),
      );
      const result = NodeChildProcess.spawnSync("sh", [runner, "--version"], {
        encoding: "utf8",
        env: { HOME: NodePath.join(root, "home"), PATH: `${bin}:${process.env.PATH ?? ""}` },
      });
      assert.notEqual(result.status, 0);
      assert.include(result.stderr, "mirror.example/t3");
      assert.notInclude(result.stderr, "mirror-secret");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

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
      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE);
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
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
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

  it.live.each([
    {
      name: "does not ask for a password when the host key cannot be verified",
      stderr: "Host key verification failed.\r\n",
      askpassPrompt: "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
      askpassMode: "confirm",
      expectedPromptAttempts: [],
    },
    {
      name: "asks for a password via live askpass when the server rejects every key",
      stderr: "julius@devbox: Permission denied (publickey,password).\r\n",
      askpassPrompt: "julius@devbox's password: ",
      askpassMode: "",
      expectedPromptAttempts: [1],
    },
  ])("$name", ({ stderr, askpassPrompt, askpassMode, expectedPromptAttempts }) =>
    Effect.gen(function* () {
      const promptAttempts: Array<number> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (commandArgs(command).includes("-G")) {
          return Effect.succeed(makeSuccessfulProcess(""));
        }
        return postLiveAskpass(command, askpassPrompt, askpassMode).pipe(
          Effect.map(() => ({
            ...makeSuccessfulProcess(""),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
            stderr: Stream.make(new TextEncoder().encode(stderr)),
          })),
        );
      });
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
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    const timeout = path.join(process.env.HOME, "migration-timeouts");
    if (fs.existsSync(timeout)) {
      const log = path.join(process.env.HOME, ".t3/ssh-launch/test-state/server.log");
      fs.appendFileSync(log, "${DATABASE_MIGRATION_PROGRESS_MESSAGE} (4 of 14, long step)\\n");
      const remaining = Number(fs.readFileSync(timeout, "utf8")) - 1;
      if (remaining > 0) fs.writeFileSync(timeout, String(remaining));
      else fs.unlinkSync(timeout);
      process.exitCode = 2;
      return;
    }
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
      // Effect kills a detached command's process group on nonzero exit. A failed SSH
      // command cannot signal the server on the other machine.
      const child = yield* spawner.spawn(
        ChildProcess.make("sh", args, { env: { HOME: home }, detached: false }),
      );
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
            // The managed PID is usually also in launchedPids, and it can exit between checks.
            for (const pid of new Set(pids)) {
              try {
                process.kill(pid, "SIGKILL");
              } catch {}
            }
          }),
        ),
      );
      const tryConnect = (archiveVersion: string) =>
        Effect.gen(function* () {
          const launch = `${root}/launch-${archiveVersion}.sh`;
          yield* fs.writeFileString(launch, SshTunnel.buildRemoteLaunchScript({ archiveVersion }));
          return yield* runScript(home, [launch, "test-state"]);
        });
      const connect = (archiveVersion: string) =>
        Effect.gen(function* () {
          const result = yield* tryConnect(archiveVersion);
          assert.equal(result.exitCode, 0, result.stderr);
          const pid = yield* readManagedPid;
          launchedPids.add(pid);
          return pid;
        });
      const timeoutDuringMigration = (waits: number) =>
        fs.writeFileString(`${home}/migration-timeouts`, String(waits));
      return { tryConnect, connect, readManagedPid, readServerVersion, timeoutDuringMigration };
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

  it.live.skipIf(windowsHost)("a newer client waits for the replacement server to migrate", () =>
    Effect.gen(function* () {
      const launch = yield* prepareLaunch(["0.1.5", "0.1.6"]);
      const olderPid = yield* launch.connect("0.1.5");

      yield* launch.timeoutDuringMigration(1);
      const newerPid = yield* launch.connect("0.1.6");
      assert.notEqual(newerPid, olderPid);
      assert.isFalse(isAlive(olderPid));
      assert.equal(yield* launch.readServerVersion, "0.1.6");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(windowsHost)(
    "reconnects to the same server after migration outlasts both waits",
    () =>
      Effect.gen(function* () {
        const launch = yield* prepareLaunch(["0.1.6"]);
        yield* launch.timeoutDuringMigration(2);
        const result = yield* launch.tryConnect("0.1.6");
        assert.equal(result.exitCode, 1);
        assert.include(result.stderr, "still upgrading");

        const pid = yield* launch.readManagedPid;
        assert.isTrue(isAlive(pid));
        assert.equal(yield* launch.connect("0.1.6"), pid);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("SSH launch during desktop update", () => {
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

  it.effect.each([
    ["exited but unreaped", { stat: "Z" }],
    // Root can signal any account's process, so kill -0 alone proves nothing there.
    ["run by another account", { uid: 4_242_424 }],
  ] as const)(
    "starts a server instead of trusting a runtime record whose server is %s",
    ([, recordedServer]) =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          recordedKind: "external",
          initialPort: 5999,
          recordedServer,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.isTrue(result.events.some((event) => event.startsWith("start ")));
      }),
  );

  // Root passes kill -0 for any PID, so a recycled PID with a matching command line is not enough.
  // A setuid program another account started keeps that account as its real uid.
  it.effect.each([
    ["runs", { uid: 4_242_424 }],
    ["started through a setuid program", { ruid: 4_242_424 }],
  ] as const)(
    "starts a server instead of trusting a managed record whose PID another account %s",
    ([, recordedServer]) =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          recordedKind: "managed",
          recordedServer,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.isTrue(result.events.some((event) => event.startsWith("start ")));
      }),
  );

  it.effect.skipIf(!NodeFS.existsSync("/proc/self/status"))(
    "checks a runtime record's server through /proc where ps has no -p",
    () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          recordedKind: "external",
          initialPort: 5999,
          psWithoutPid: true,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "external" });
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
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("remote stop script", () => {
  // In a container whose PID 1 never reaps orphans (`sshd && exec sleep infinity`),
  // a stopped server stays a zombie, and kill -0 still accepts its PID.
  it.live("disconnecting stops a managed server whose exit is never reaped", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stop-zombie-" });
      const home = `${root}/home`;
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null } as const;
      const stateDir = `${home}/.t3/ssh-launch/${yield* remoteStateKey(target)}`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      // The shell starts the server, then becomes a sleep that never waits for it.
      const parent = yield* realSpawner.spawn(
        ChildProcess.make("/bin/sh", [
          "-c",
          `"$0" -e 'setInterval(() => {}, 1000)' serve --host 127.0.0.1 --port 5999 & echo $!; exec sleep 30`,
          process.execPath,
        ]),
      );
      const serverPid = Number(
        Option.getOrThrow(
          yield* parent.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
        ),
      );
      yield* fs.writeFileString(`${stateDir}/pid`, `${serverPid}\n`);
      yield* fs.writeFileString(`${stateDir}/port`, "5999\n");
      yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");
      const sshAsLocalShell = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== "ssh") {
          return realSpawner.spawn(command);
        }
        if (command.args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
        const [remote = "sh", ...remoteArgs] = command.args.slice(command.args.indexOf("--") + 2);
        return realSpawner.spawn(
          ChildProcess.make(remote as string, remoteArgs, {
            ...command.options,
            env: { PATH: process.env.PATH ?? "", HOME: home },
            extendEnv: false,
          }),
        );
      });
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
      assert.isFalse(yield* fs.exists(`${stateDir}/pid`), "the stopped server is still on record");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("live askpass tunnel integration", () => {
  it.live("caches passphrases strictly per (target, prompt) and never caches or replays PINs", () =>
    Effect.gen(function* () {
      const passphrasePrompt = "Enter passphrase for key '/home/julius/.ssh/id_ed25519_sk': ";
      const pinPrompt = "Enter PIN for ED25519-SK key /home/julius/.ssh/id_ed25519_sk: ";
      const receivedByStage: Array<{
        readonly stage: string;
        readonly pass: string | null;
        readonly pin: string | null;
      }> = [];
      const prompted: Array<{ readonly prompt: string; readonly cacheable: boolean | undefined }> =
        [];
      let pinCount = 0;

      const spawner = ChildProcessSpawner.make((command) => {
        const args = commandArgs(command);
        if (args.includes("-G")) {
          return Effect.succeed(makeSuccessfulProcess(""));
        }
        if (args.includes("-N")) {
          return Effect.gen(function* () {
            const passRes = yield* postLiveAskpass(command, passphrasePrompt);
            const pinRes = yield* postLiveAskpass(command, pinPrompt);
            receivedByStage.push({ stage: "tunnel", pass: passRes.secret, pin: pinRes.secret });
            return makeRunningProcess(() => undefined);
          });
        }
        if (args.includes("-c")) {
          return Effect.gen(function* () {
            const passRes = yield* postLiveAskpass(command, passphrasePrompt);
            const pinRes = yield* postLiveAskpass(command, pinPrompt);
            receivedByStage.push({ stage: "launch", pass: passRes.secret, pin: pinRes.secret });
            return makeSuccessfulProcess('{"remotePort":3773}\n');
          });
        }
        return Effect.succeed(makeSuccessfulProcess('{"stopped":true}\n'));
      });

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
                prompted.push({ prompt: request.prompt, cacheable: request.cacheable });
                if (request.prompt.includes("PIN")) {
                  pinCount += 1;
                  return `pin-${pinCount}`;
                }
                return "sk-passphrase";
              }),
          }),
        ),
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );

      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        yield* manager.ensureEnvironment({
          alias: "devbox",
          hostname: "devbox",
          username: "julius",
          port: null,
        });
      }).pipe(Effect.provide(layer), Effect.scoped);

      assert.deepEqual(receivedByStage, [
        { stage: "launch", pass: "sk-passphrase", pin: "pin-1" },
        { stage: "tunnel", pass: "sk-passphrase", pin: "pin-2" },
      ]);
      assert.deepEqual(prompted, [
        { prompt: passphrasePrompt, cacheable: true },
        { prompt: pinPrompt, cacheable: false },
        { prompt: pinPrompt, cacheable: false },
      ]);
    }),
  );

  it.live(
    "evicts a stale cached passphrase on SshAuthFailure and retries once without looping",
    () =>
      Effect.gen(function* () {
        const passphrasePrompt = "Enter passphrase for key '/home/julius/.ssh/id_ed25519': ";
        const prompted: Array<string> = [];
        let pairingSpawns = 0;
        let acceptedPassphrase = "old-pass";

        const spawner = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            return Effect.succeed(makeSuccessfulProcess(""));
          }
          if (args.includes("-N")) {
            return Effect.succeed(makeRunningProcess(() => undefined));
          }
          if (args.includes("-c") && args.join(" ").includes("exec sh -s --")) {
            return Effect.gen(function* () {
              const res = yield* postLiveAskpass(command, passphrasePrompt);
              assert.equal(res.secret, "old-pass");
              // Rotate password after initial launch so pairing encounters stale cache.
              acceptedPassphrase = "new-pass";
              return makeSuccessfulProcess('{"remotePort":3773}\n');
            });
          }
          if (args.includes("-c")) {
            pairingSpawns += 1;
            return Effect.gen(function* () {
              const res = yield* postLiveAskpass(command, passphrasePrompt);
              if (res.secret !== acceptedPassphrase) {
                return {
                  ...makeSuccessfulProcess(""),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                  stderr: Stream.make(
                    new TextEncoder().encode("Permission denied (publickey,password).\n"),
                  ),
                };
              }
              return makeSuccessfulProcess('{"credential":"pair-token"}\n');
            });
          }
          return Effect.succeed(makeSuccessfulProcess('{"stopped":true}\n'));
        });

        let promptIndex = 0;
        const answers = ["old-pass", "new-pass"];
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
                  prompted.push(request.prompt);
                  return answers[promptIndex++] ?? null;
                }),
            }),
          ),
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );

        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const bootstrap = yield* manager.ensureEnvironment(
            { alias: "devbox", hostname: "devbox", username: "julius", port: null },
            { issuePairingToken: true },
          );
          assert.equal(bootstrap.pairingToken, "pair-token");
        }).pipe(Effect.provide(layer), Effect.scoped);

        assert.equal(pairingSpawns, 2);
        assert.deepEqual(prompted, [passphrasePrompt, passphrasePrompt]);
      }),
  );

  it.live("does not auto-retry failed fresh PIN prompts or pubkey-only failures", () =>
    Effect.gen(function* () {
      for (const mode of ["fresh-pin", "pubkey-only"] as const) {
        let launchSpawns = 0;
        let promptCount = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            return Effect.succeed(makeSuccessfulProcess(""));
          }
          launchSpawns += 1;
          return Effect.gen(function* () {
            if (mode === "fresh-pin") {
              yield* postLiveAskpass(command, "Enter PIN for ED25519-SK key /id_sk: ");
            }
            return {
              ...makeSuccessfulProcess(""),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
              stderr: Stream.make(new TextEncoder().encode("Permission denied (publickey).\n")),
            };
          });
        });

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
              request: () =>
                Effect.sync(() => {
                  promptCount += 1;
                  return "wrong-pin";
                }),
            }),
          ),
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );

        const result = yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          return yield* Effect.result(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: "julius",
              port: null,
            }),
          );
        }).pipe(Effect.provide(layer), Effect.scoped);

        assert.isTrue(Result.isFailure(result), mode);
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshCommandError);
        }
        assert.equal(launchSpawns, 1, mode);
        assert.equal(promptCount, mode === "fresh-pin" ? 1 : 0, mode);
      }
    }),
  );

  it.live(
    "runs readRemoteServerLogTail non-interactively with BatchMode=yes on tunnel failure",
    () =>
      Effect.gen(function* () {
        const logTailSpawns: Array<{
          readonly args: ReadonlyArray<string>;
          readonly hasAskpassUrl: boolean;
        }> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            return Effect.succeed(makeSuccessfulProcess(""));
          }
          if (args.includes("-N")) {
            return Effect.succeed({
              ...makeSuccessfulProcess(""),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
              stderr: Stream.make(new TextEncoder().encode("Connection closed by remote host\n")),
            });
          }
          if (args.includes("-c")) {
            return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
          }
          // readRemoteServerLogTail runs `sh -s`
          logTailSpawns.push({
            args,
            hasAskpassUrl: Boolean(commandEnvString(command, "T3_SSH_ASKPASS_URL")),
          });
          return Effect.succeed(makeSuccessfulProcess("server log line\n"));
        });

        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          Layer.succeed(
            SshAuth.SshPasswordPrompt,
            SshAuth.SshPasswordPrompt.of({
              isAvailable: true,
              request: () => Effect.succeed("unused"),
            }),
          ),
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );

        const result = yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          return yield* Effect.result(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: "julius",
              port: null,
            }),
          );
        }).pipe(Effect.provide(layer), Effect.scoped);

        assert.isTrue(Result.isFailure(result));
        assert.equal(logTailSpawns.length, 1);
        assert.include(logTailSpawns[0]!.args, "BatchMode=yes");
        assert.equal(logTailSpawns[0]!.hasAskpassUrl, false);
      }),
  );

  it.live(
    "interrupting tunnel startup closes live askpass and interrupts active notice prompt",
    () =>
      Effect.gen(function* () {
        const noticeStarted = yield* Deferred.make<void>();
        const noticeInterrupted = yield* Deferred.make<void>();
        let askpassUrl: string | undefined;

        const spawner = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            return Effect.succeed(makeSuccessfulProcess(""));
          }
          if (args.includes("-c")) {
            return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
          }
          if (args.includes("-N")) {
            askpassUrl = commandEnvString(command, "T3_SSH_ASKPASS_URL");
            const token = commandEnvString(command, "T3_SSH_ASKPASS_TOKEN");
            // Simulate ssh holding an open touch-notice request while waiting for user presence.
            if (askpassUrl && token) {
              const payload = JSON.stringify({
                prompt: "Confirm user presence for key ED25519-SK SHA256:abc",
                promptMode: "none",
              });
              const parsed = new URL(askpassUrl);
              const req = NodeHttp.request({
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname,
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(payload),
                  authorization: `Bearer ${token}`,
                },
              });
              req.on("error", () => undefined);
              req.end(payload);
            }
            return Effect.succeed(makeRunningProcess(() => undefined));
          }
          return Effect.succeed(makeSuccessfulProcess('{"stopped":true}\n'));
        });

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
          Layer.succeed(
            SshAuth.SshPasswordPrompt,
            SshAuth.SshPasswordPrompt.of({
              isAvailable: true,
              request: () =>
                Deferred.succeed(noticeStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Deferred.succeed(noticeInterrupted, undefined).pipe(Effect.asVoid),
                  ),
                ),
            }),
          ),
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );

        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const fiber = yield* Effect.forkChild(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: "julius",
              port: null,
            }),
          );
          yield* Deferred.await(noticeStarted);
          yield* Fiber.interrupt(fiber);
          yield* Deferred.await(noticeInterrupted);
        }).pipe(Effect.provide(layer), Effect.scoped);

        assert.ok(askpassUrl);
      }),
  );

  it.live(
    "stopRemoteServer finalizer uses cache-only live askpass when cache is non-empty and BatchMode=yes when empty",
    () =>
      Effect.gen(function* () {
        const passphrasePrompt = "Enter passphrase for key '/home/julius/.ssh/id_ed25519': ";

        for (const withCachedSecret of [true, false] as const) {
          let stopArgs: ReadonlyArray<string> = [];
          let stopHasAskpassUrl = false;
          let stopCachedStatus = 0;
          let stopCachedSecret: string | null = null;
          let stopMissStatus = 0;
          let stopPinStatus = 0;
          let promptCalls = 0;

          const spawner = ChildProcessSpawner.make((command) => {
            const args = commandArgs(command);
            if (args.includes("-G")) {
              return Effect.succeed(makeSuccessfulProcess(""));
            }
            if (args.includes("-N")) {
              return Effect.succeed(makeRunningProcess(() => undefined));
            }
            if (args.includes("-c")) {
              return Effect.gen(function* () {
                if (withCachedSecret) {
                  yield* postLiveAskpass(command, passphrasePrompt);
                }
                return makeSuccessfulProcess('{"remotePort":3773}\n');
              });
            }
            // stopRemoteServer in tunnelEntry.scope finalizer
            stopArgs = args;
            stopHasAskpassUrl = Boolean(commandEnvString(command, "T3_SSH_ASKPASS_URL"));
            return Effect.gen(function* () {
              if (withCachedSecret) {
                const hit = yield* postLiveAskpass(command, passphrasePrompt);
                stopCachedStatus = hit.status;
                stopCachedSecret = hit.secret;
                const miss = yield* postLiveAskpass(command, "julius@devbox's password: ");
                stopMissStatus = miss.status;
                const pin = yield* postLiveAskpass(
                  command,
                  "Enter PIN for ED25519-SK key /id_sk: ",
                );
                stopPinStatus = pin.status;
              }
              return makeSuccessfulProcess('{"stopped":true}\n');
            });
          });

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
                request: () =>
                  Effect.sync(() => {
                    promptCalls += 1;
                    return "cached-passphrase";
                  }),
              }),
            ),
            SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
          );

          yield* Effect.gen(function* () {
            const manager = yield* SshTunnel.SshEnvironmentManager;
            yield* manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: "julius",
              port: null,
            });
            yield* manager.closeAllTunnels;
          }).pipe(Effect.provide(layer), Effect.scoped);

          if (withCachedSecret) {
            assert.include(stopArgs, "BatchMode=no");
            assert.equal(stopHasAskpassUrl, true);
            assert.equal(stopCachedStatus, 200);
            assert.equal(stopCachedSecret, "cached-passphrase");
            assert.equal(stopMissStatus, 403);
            assert.equal(stopPinStatus, 403);
            assert.equal(promptCalls, 1);
          } else {
            assert.include(stopArgs, "BatchMode=yes");
            assert.equal(stopHasAskpassUrl, false);
            assert.equal(promptCalls, 0);
          }
        }
      }),
  );
});
