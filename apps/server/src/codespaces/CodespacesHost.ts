import serverPackage from "../../package.json" with { type: "json" };
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  CodespacesError,
  CodespacesPairResult,
  EnvironmentId,
  CodespacesProjectTransfer,
  type Codespace,
  type CodespacesConfiguration,
  type CodespacesManagedEnvironment,
} from "@t3tools/contracts";
import * as Net from "@t3tools/shared/Net";
import * as Hex from "effect/encoding/Hex";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";
import * as Schedule from "effect/Schedule";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import * as GitHubCredentials from "@t3tools/source-control-github/server/GitHubCredentials";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ServerConfig from "../config.ts";
import * as CodespacesWorkspace from "./CodespacesWorkspace.ts";
import { projectHostScript } from "./projectHostScript.ts";
import { workspaceWorkerSource } from "./workerSource.ts";

export class CodespacesHost extends Context.Service<
  CodespacesHost,
  {
    readonly prepareProject: (input: {
      name: string;
      projectId: string;
      localRoot: string;
      folder: string;
      ref: string;
      devcontainerPath?: string;
    }) => Effect.Effect<{ remoteRoot: string; setupWarning: string | null }, CodespacesError>;
    readonly connect: (
      space: Codespace,
      account: string,
      configuration: CodespacesConfiguration,
      previous?: CodespacesManagedEnvironment,
    ) => Effect.Effect<CodespacesManagedEnvironment, CodespacesError>;
    readonly startProjectHost: (
      environment: CodespacesManagedEnvironment,
      configuration: CodespacesConfiguration,
    ) => Effect.Effect<CodespacesManagedEnvironment, CodespacesError>;
    readonly pair: (
      environment: CodespacesManagedEnvironment,
      configuration: CodespacesConfiguration,
      remote: boolean,
    ) => Effect.Effect<CodespacesPairResult, CodespacesError>;
    readonly prepareStop: (
      environment: CodespacesManagedEnvironment,
      configuration: CodespacesConfiguration,
      force: boolean,
    ) => Effect.Effect<void, CodespacesError>;
    readonly rebuild: (name: string) => Effect.Effect<void, CodespacesError>;
    readonly disconnect: (name: string) => Effect.Effect<void>;
    readonly disconnected: Stream.Stream<string>;
  }
>()("t3/codespaces/CodespacesHost") {}

declare const __T3CODE_CODESPACE_RUNTIME_REVISION__: string | undefined;

const decodeHostDescriptor = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      environmentId: EnvironmentId,
    }),
  ),
);
const isCodespacesError = Schema.is(CodespacesError);
const decodePairResult = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Union([
      CodespacesPairResult,
      Schema.Struct({ status: Schema.Literal("tailscale-settings-required") }),
    ]),
  ),
);
const launchResult = Schema.Struct({
  workerPort: Schema.Int,
  execPort: Schema.Int,
  workspacePath: Schema.String,
});
const decodeLaunch = Schema.decodeEffect(Schema.fromJsonString(launchResult));
const encodeProject = Schema.encodeSync(Schema.fromJsonString(CodespacesProjectTransfer));
const decodeProject = Schema.decodeUnknownEffect(
  Schema.Struct({
    remoteRoot: Schema.String,
    setupWarning: Schema.NullOr(Schema.String),
  }),
);
const decodeAttach = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ launch: launchResult, token: Schema.String })),
);
interface Forward {
  readonly local: number;
  readonly remote: number;
}
interface Transport {
  /** Runs a remote shell script and returns the last line it printed. */
  readonly exec: (
    script: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, CodespacesError>;
  /** Opens the worker forwards and returns the process whose exit ends the connection. */
  readonly open: (
    forwards: ReadonlyArray<Forward>,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, CodespacesError>;
  /** Adds a preview forward within the scope and returns the process that carries it. */
  readonly forward: (
    forward: Forward,
    scope: Scope.Scope,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, CodespacesError>;
}
const bootstrapError = (message: string) => new CodespacesError({ code: "bootstrap", message });
const dedicatedHostError = () => bootstrapError("This Codespace is a dedicated T3 project host.");
const setupFailed =
  "Codespace worker setup failed. Check its GitHub creation log and SSH server, then reconnect.";
const keepAlive = ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];
const forwardArgs = (forwards: ReadonlyArray<Forward>) =>
  forwards.flatMap(({ local, remote }) => ["-L", `127.0.0.1:${local}:127.0.0.1:${remote}`]);
const lastLine = (output: string) => output.trim().split(/\r?\n/).at(-1) ?? "";
// Prints the running worker's launch details only when this exact launcher started both processes.
const attachScript = `set -u
[ ! -f /workspaces/.t3-codespace-host/binding ] || { echo project-host; exit 0; }
state="/workspaces/.t3-executors/$1"
stale() { echo stale; exit 0; }
[ "$(cat "$state/fingerprint" 2>/dev/null)" = "$2" ] || stale
[ -s "$state/launch.json" ] && [ -s "$state/token" ] || stale
for service in worker executor; do
  pid=$(cat "$state/$service.pid" 2>/dev/null) || stale
  case "$pid" in ''|*[!0-9]*) stale ;; esac
  [ -r "/proc/$pid/cmdline" ] && tr '\\0' ' ' < "/proc/$pid/cmdline" | grep -F "$state/" >/dev/null || stale
done
printf '{"launch":%s,"token":"%s"}\\n' "$(cat "$state/launch.json")" "$(cat "$state/token")"
`;
const launcherScript = (token: string, worker: string) => `set -eu
exec 8>>/workspaces/.t3-host-kind.lock
flock -w 30 8
[ ! -f /workspaces/.t3-codespace-host/binding ] || { echo project-host; exit 0; }
state="/workspaces/.t3-executors/$1"
mkdir -p "$state"
[ ! -f /workspaces/.t3-codespace-host/binding ] || { echo project-host; exit 0; }
exec 8>&-
chmod 700 "$state"
rm -f "$state/fingerprint" "$state/launch.json"
workspace=$(realpath /workspaces)
command -v node >/dev/null || { echo 'node-required' >&2; exit 1; }
# Only stop PIDs recorded by this launcher, after verifying their executor directory.
for service in worker executor; do
  if [ -f "$state/$service.pid" ]; then
    pid=$(cat "$state/$service.pid")
    case "$pid" in ''|*[!0-9]*) continue ;; esac
    if [ -r "/proc/$pid/cmdline" ] && tr '\\0' ' ' < "/proc/$pid/cmdline" | grep -F "$state/" >/dev/null; then kill "$pid" 2>/dev/null || true; fi
  fi
done
printf '%s' '${token}' > "$state/token"
chmod 600 "$state/token"
base64 -d > "$state/worker.mjs" <<'WORKER'
${Buffer.from(worker).toString("base64")}
WORKER
binary="$state/codex-0.160.1"
if [ ! -x "$binary" ]; then
  case "$(uname -m)" in
    x86_64) target=x86_64-unknown-linux-musl; sha=9226581be592d18f7e7f740a352fdb63aa61e45e39f7eb9b09d3888c84bba33f ;;
    aarch64|arm64) target=aarch64-unknown-linux-musl; sha=f54dc5852042445bf41da3aa31156f3cb02f52c5a1a04074de73dc5598f7e1f7 ;;
    *) exit 1 ;;
  esac
  curl -fsSL --retry 2 "https://github.com/openai/codex/releases/download/rust-v0.160.1/codex-$target.tar.gz" -o "$state/codex.tar.gz"
  printf '%s  %s\\n' "$sha" "$state/codex.tar.gz" | sha256sum -c - >/dev/null || { echo 'codex-checksum-mismatch' >&2; exit 1; }
  tar -xzf "$state/codex.tar.gz" -C "$state"
  mv "$state/codex-$target" "$binary"
  chmod 700 "$binary"
  rm -f "$state/codex.tar.gz"
fi
# Match the host's pinned native search engine. Reuse this private installation on reconnect.
search_package="$state/node_modules/@ff-labs/fff-node/package.json"
if ! node - "$search_package" <<'NODE'
const fs = require('node:fs');
try { process.exit(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).version === '${serverPackage.dependencies["@ff-labs/fff-node"]}' ? 0 : 1); }
catch { process.exit(1); }
NODE
then
  command -v npm >/dev/null || { echo 'npm-required-for-search' >&2; exit 1; }
  npm install --prefix "$state" --no-audit --no-fund --ignore-scripts --save-exact @ff-labs/fff-node@${serverPackage.dependencies["@ff-labs/fff-node"]} > "$state/search-install.log" 2>&1
fi
# Apply the host package's require export patch; its ASAR path patch is desktop-only.
node - "$search_package" <<'NODE'
const fs = require('node:fs');
const file = process.argv[2];
const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
metadata.exports['.'].require = metadata.exports['.'].import;
fs.writeFileSync(file, JSON.stringify(metadata));
NODE
exec_port=$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
cd "$workspace"
nohup "$binary" exec-server --listen "ws://127.0.0.1:$exec_port" --ws-auth capability-token --ws-token-file "$state/token" > "$state/executor.log" 2>&1 < /dev/null &
printf '%s' "$!" > "$state/executor.pid"
rm -f "$state/worker.log"
nohup node "$state/worker.mjs" "$workspace" "$state/token" > "$state/worker.log" 2>&1 < /dev/null &
printf '%s' "$!" > "$state/worker.pid"
launch=$(node - "$state/worker.log" "$exec_port" "$workspace" <<'NODE'
const fs=require('fs'); const [log,execPort,workspacePath]=process.argv.slice(2);
const deadline=Date.now()+30000;
const timer=setInterval(()=>{
 try { const value=JSON.parse(fs.readFileSync(log,'utf8').trim().split('\\n').at(-1)); clearInterval(timer);console.log(JSON.stringify({workerPort:value.port,execPort:Number(execPort),workspacePath})); }
 catch { if(Date.now()>deadline){clearInterval(timer);process.exit(1)} }
},100);
NODE
)
printf '%s' "$launch" > "$state/launch.json"
printf '%s' "$3" > "$state/fingerprint"
printf '%s\n' "$launch"
`;

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const getWorkerSource = workspaceWorkerSource.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const processRunner = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* Net.NetService;
  const config = yield* ServerConfig.ServerConfig;
  const client = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const webSocket = yield* Socket.WebSocketConstructor;
  // A live PID can hide a stalled exec-server, so a reattached executor must finish a handshake.
  const executorReady = (port: number, token: string) =>
    Socket.makeWebSocket(`ws://127.0.0.1:${port}`, {
      openTimeout: "5 seconds",
      headers: { authorization: `Bearer ${token}` },
    }).pipe(
      Effect.flatMap((socket) => socket.reader),
      Effect.scoped,
      Effect.provideService(Socket.WebSocketConstructor, webSocket),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const workspaces = yield* CodespacesWorkspace.CodespacesWorkspace;
  const lifetime = yield* Effect.scope;
  const exits = yield* SubscriptionRef.make({ name: "", generation: 0 });
  const forwards = new Map<
    string,
    { scope: Scope.Closeable; process: ChildProcessSpawner.ChildProcessHandle }
  >();
  const workers = new Map<string, { url: string; token: string }>();
  const ghEnvironment = Effect.gen(function* () {
    const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
    const token = pinned?.token ?? (yield* credentials.get("github.com")).token;
    return {
      GH_TOKEN: Redacted.value(token),
      GH_HOST: "github.com",
      GH_DEBUG: "",
      GH_PROMPT_DISABLED: "1",
    };
  }).pipe(
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- Keep GitHub CLI output and SSH or authentication details out of the public error.
        new CodespacesError({
          code: "authentication",
          message: "Sign in to GitHub on this machine with the codespace scope.",
        }),
    ),
  );
  const run = Effect.fn("CodespacesHost.run")(function* (
    operation: string,
    command: string,
    args: ReadonlyArray<string>,
    stdin?: string,
    allowNonZeroExit = false,
  ) {
    return yield* processRunner.run({
      operation,
      command,
      args,
      cwd: config.cwd,
      ...(stdin === undefined ? {} : { stdin }),
      allowNonZeroExit,
      env: yield* ghEnvironment,
      timeoutMs: 900_000,
      maxOutputBytes: 100_000,
    });
  });
  const projectHostCall = Effect.fn("CodespacesHost.projectHostCall")(function* (
    action: "start" | "pair-json",
    environment: CodespacesManagedEnvironment,
    configuration: CodespacesConfiguration,
  ) {
    if (!environment.hostRepository || !environment.hostNumber) return yield* dedicatedHostError();
    // SSH concatenates remote arguments into a shell command.
    const args = [
      action,
      environment.name,
      environment.hostRepository.toLowerCase(),
      String(environment.hostNumber),
      configuration.remoteScriptPath,
      typeof __T3CODE_CODESPACE_RUNTIME_REVISION__ === "string"
        ? __T3CODE_CODESPACE_RUNTIME_REVISION__
        : "",
    ].map((value) => "'" + value.replaceAll("'", "'\\''") + "'");
    const failureMessage =
      action === "start"
        ? "Could not start T3 in the Codespace. Retry with the compatible fork runtime."
        : "Could not pair privately. Check Tailscale device approval, MagicDNS and HTTPS certificates.";
    return yield* run(
      "Codespaces.projectHost",
      "gh",
      [
        "codespace",
        "ssh",
        "--codespace",
        environment.name,
        "--",
        "-T",
        "sh",
        "-l",
        "-s",
        "--",
        ...args,
      ],
      projectHostScript,
      true,
    ).pipe(
      Effect.mapError((cause) =>
        isCodespacesError(cause) ? cause : bootstrapError(failureMessage),
      ),
      Effect.flatMap((output) =>
        output.exitCode === 0
          ? Effect.succeed(lastLine(output.stdout))
          : Effect.fail(
              /(?:kex_exchange_identification|connection (?:reset|refused|timed out)|tunnel closed|failed to open streaming channel)/i.test(
                output.stderr,
              )
                ? new CodespacesError({ code: "busy", message: "Waiting for Codespace SSH." })
                : bootstrapError(failureMessage),
            ),
      ),
      Effect.retry({
        times: action === "start" ? 18 : 0,
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => cause.code === "busy",
      }),
    );
  });
  const verifyHostId = (environment: CodespacesManagedEnvironment, environmentId: EnvironmentId) =>
    environment.environmentId === null || environment.environmentId === environmentId
      ? Effect.void
      : Effect.fail(
          bootstrapError(
            "The Codespace returned a different T3 environment. Check its saved state.",
          ),
        );
  const spawnSsh = Effect.fn("CodespacesHost.spawnSsh")(function* (
    command: string,
    args: ReadonlyArray<string>,
    scope: Scope.Scope,
    message: string,
  ) {
    const child = yield* spawner
      .spawn(
        ChildProcess.make(command, args, {
          env: yield* ghEnvironment,
          extendEnv: true,
          stdin: { stream: Stream.empty, endOnDone: true },
        }),
      )
      .pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(() => bootstrapError(message)),
      );
    yield* Stream.runDrain(child.stdout).pipe(Effect.ignore, Effect.forkIn(scope));
    yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkIn(scope));
    return child;
  });
  const ghSsh = (name: string, args: ReadonlyArray<string>) => [
    "codespace",
    "ssh",
    "--codespace",
    name,
    "--",
    ...args,
  ];
  // Every channel builds its own GitHub tunnel.
  const legacyTransport = (name: string, scope: Scope.Scope): Transport => ({
    exec: (script, args) =>
      run(
        "Codespaces.ssh",
        "gh",
        ghSsh(name, ["-T", "sh", "-l", "-s", "--", ...args]),
        script,
      ).pipe(
        Effect.map((output) => lastLine(output.stdout)),
        Effect.mapError(() => bootstrapError(setupFailed)),
      ),
    open: (forwards) =>
      spawnSsh(
        "gh",
        ghSsh(name, [
          "-N",
          "-T",
          "-o",
          "ExitOnForwardFailure=yes",
          ...keepAlive,
          ...forwardArgs(forwards),
        ]),
        scope,
        "Could not open the Codespace SSH connection.",
      ),
    forward: (forward, previewScope) =>
      spawnSsh(
        "gh",
        ghSsh(name, [
          "-N",
          "-T",
          "-o",
          "ExitOnForwardFailure=yes",
          ...keepAlive,
          ...forwardArgs([forward]),
        ]),
        previewScope,
        "Could not forward Codespace preview.",
      ),
  });
  const sshConfigs = new Map<string, { readonly file: string; readonly host: string }>();
  let muxDirectory: string | undefined;
  let muxFiles = 0;
  // One GitHub tunnel per connection: an OpenSSH control master behind `gh cs ssh --stdio`
  // carries setup, worker forwards and preview forwards.
  const muxTransport = Effect.fn("CodespacesHost.muxTransport")(function* (
    name: string,
    scope: Scope.Scope,
  ) {
    // Short fixed root: macOS limits control socket paths to 104 bytes.
    if (!muxDirectory)
      muxDirectory = yield* fs
        .makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3cs-" })
        .pipe(Effect.provideService(Scope.Scope, lifetime));
    const directory = muxDirectory;
    let sshConfig = sshConfigs.get(name);
    if (!sshConfig) {
      const output = yield* run("Codespaces.sshConfig", "gh", [
        "codespace",
        "ssh",
        "--config",
        "--codespace",
        name,
      ]);
      const host = /^Host\s+(\S+)/m.exec(output.stdout)?.[1];
      if (!host)
        return yield* bootstrapError("GitHub returned no SSH configuration for this Codespace.");
      const file = path.join(directory, `${++muxFiles}.config`);
      yield* fs.writeFileString(file, output.stdout, { mode: 0o600 });
      sshConfig = { file, host };
      sshConfigs.set(name, sshConfig);
    }
    const { host } = sshConfig;
    const base = [
      "-F",
      sshConfig.file,
      "-o",
      `ControlPath=${path.join(directory, `${++muxFiles}.sock`)}`,
    ];
    const master = yield* spawnSsh(
      "ssh",
      [
        ...base,
        "-o",
        "ControlMaster=yes",
        "-o",
        "ControlPersist=no",
        "-N",
        "-T",
        ...keepAlive,
        host,
      ],
      scope,
      "Could not open the Codespace SSH connection.",
    );
    yield* master.isRunning.pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap((running) =>
        running
          ? run("Codespaces.sshCheck", "ssh", [...base, "-O", "check", host]).pipe(
              Effect.mapError(() => "pending" as const),
            )
          : Effect.fail("closed" as const),
      ),
      Effect.retry({
        schedule: Schedule.spaced("200 millis"),
        while: (reason) => reason === "pending",
      }),
      Effect.timeout("1 minute"),
      Effect.mapError(() => bootstrapError("Could not open the Codespace SSH connection.")),
    );
    const addForwards = (forwards: ReadonlyArray<Forward>, message: string) =>
      run("Codespaces.sshForward", "ssh", [
        ...base,
        "-O",
        "forward",
        ...forwardArgs(forwards),
        host,
      ]).pipe(
        Effect.as(master),
        Effect.mapError(() => bootstrapError(message)),
      );
    return {
      exec: (script, args) =>
        run(
          "Codespaces.ssh",
          "ssh",
          [...base, "-o", "ControlMaster=no", "-T", host, "sh", "-l", "-s", "--", ...args],
          script,
        ).pipe(
          Effect.map((output) => lastLine(output.stdout)),
          Effect.mapError(() => bootstrapError(setupFailed)),
        ),
      open: (forwards) => addForwards(forwards, "Could not open the Codespace SSH connection."),
      forward: (forward, previewScope) =>
        addForwards([forward], "Could not forward Codespace preview.").pipe(
          Effect.tap(() =>
            Scope.addFinalizer(
              previewScope,
              run("Codespaces.sshCancel", "ssh", [
                ...base,
                "-O",
                "cancel",
                ...forwardArgs([forward]),
                host,
              ]).pipe(Effect.ignore),
            ),
          ),
        ),
    } satisfies Transport;
  });
  const openTransport = (name: string, scope: Scope.Scope) => {
    // Windows OpenSSH has no control master support.
    if (platform === "win32") return Effect.succeed(legacyTransport(name, scope));
    return Effect.gen(function* () {
      const muxScope = yield* Scope.fork(scope);
      return yield* muxTransport(name, muxScope).pipe(
        Effect.onError(() => Scope.close(muxScope, Exit.void)),
      );
    }).pipe(
      Effect.catch(() =>
        Effect.sync(() => {
          // Retry sharing on the next connect; a cached configuration may be stale after a rebuild.
          sshConfigs.delete(name);
          return legacyTransport(name, scope);
        }),
      ),
    );
  };
  const disconnect = Effect.fn("CodespacesHost.disconnect")(function* (name: string) {
    workers.delete(name);
    yield* workspaces.disconnect(name);
    const entry = forwards.get(name);
    if (!entry) return;
    forwards.delete(name);
    yield* Scope.close(entry.scope, Exit.void);
  });
  const connectOnce = Effect.fn("CodespacesHost.connectOnce")(function* (
    space: Codespace,
    account: string,
    reuse: boolean,
  ) {
    const worker = yield* getWorkerSource;
    const fingerprint = Hex.encode(
      yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(launcherScript("", worker)))
        .pipe(Effect.orDie),
    );
    const executorId = `${account}-${space.id}`;
    // Relaunch can stop the remote processes even when SSH never returns their replacements.
    yield* disconnect(space.name);
    const scope = yield* Scope.make();
    return yield* Effect.gen(function* () {
      const transport = yield* openTransport(space.name, scope);
      const attachOutput = reuse
        ? yield* transport.exec(attachScript, [executorId, fingerprint]).pipe(Effect.option)
        : Option.none();
      const output = Option.getOrUndefined(attachOutput);
      if (output !== undefined && lastLine(output) === "project-host") {
        return yield* dedicatedHostError();
      }
      const attached =
        output === undefined ? Option.none() : yield* decodeAttach(output).pipe(Effect.option);
      const token = Option.isSome(attached)
        ? attached.value.token
        : (yield* random.uuidV4()) + (yield* random.uuidV4());
      const result = Option.isSome(attached)
        ? attached.value.launch
        : yield* transport
            .exec(launcherScript(token, worker), [executorId, space.repository, fingerprint])
            .pipe(
              Effect.flatMap((line) =>
                lastLine(line) === "project-host"
                  ? Effect.fail(dedicatedHostError())
                  : decodeLaunch(line).pipe(
                      Effect.mapError(() =>
                        bootstrapError(
                          "Codespace worker did not report ready. Check its worker log, then reconnect.",
                        ),
                      ),
                    ),
              ),
            );
      const localPort = yield* net
        .reserveLoopbackPort()
        .pipe(
          Effect.mapError(() => bootstrapError("Could not reserve a workspace forwarding port.")),
        );
      const execPort = yield* net
        .reserveLoopbackPort()
        .pipe(
          Effect.mapError(() => bootstrapError("Could not reserve an executor forwarding port.")),
        );
      const child = yield* transport.open([
        { local: localPort, remote: result.workerPort },
        { local: execPort, remote: result.execPort },
      ]);
      forwards.set(space.name, { scope, process: child });
      yield* Effect.addFinalizer(() => disconnect(space.name)).pipe(
        Effect.provideService(Scope.Scope, lifetime),
      );
      yield* child.exitCode.pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (forwards.get(space.name)?.process !== child) return;
            yield* disconnect(space.name);
            yield* SubscriptionRef.update(exits, (state) => ({
              name: space.name,
              generation: state.generation + 1,
            }));
          }),
        ),
        Effect.ignore,
        Effect.forkIn(lifetime),
      );
      const healthy = yield* client
        .execute(
          HttpClientRequest.get(`http://127.0.0.1:${localPort}/health`).pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
          ),
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.retry({ times: 40, schedule: Schedule.spaced("500 millis") }),
          Effect.timeout(Option.isSome(attached) ? "5 seconds" : "25 seconds"),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      if (!healthy) {
        if (Option.isNone(attached))
          return yield* bootstrapError("Codespace worker is unreachable. Reconnect this project.");
        yield* disconnect(space.name);
        return undefined;
      }
      if (Option.isSome(attached) && !(yield* executorReady(execPort, token))) {
        yield* disconnect(space.name);
        return undefined;
      }
      const previewPorts = new Map<number, number>();
      const previewLocks = yield* KeyedLock.make<number>();
      const forwardPort = (remotePort: number) =>
        previewLocks.withLock(
          remotePort,
          Effect.gen(function* () {
            const existing = previewPorts.get(remotePort);
            if (existing) return existing;
            const port = yield* net.reserveLoopbackPort().pipe(
              Effect.mapError(
                () =>
                  // oxlint-disable-next-line t3code/require-error-cause -- Keep GitHub CLI output and SSH or authentication details out of the public error.
                  new CodespacesError({
                    code: "bootstrap",
                    message: "Could not reserve preview port.",
                  }),
              ),
            );
            const previewScope = yield* Scope.fork(scope);
            const clearPort = Effect.sync(() => {
              if (previewPorts.get(remotePort) === port) previewPorts.delete(remotePort);
            });
            yield* Scope.addFinalizer(previewScope, clearPort);
            return yield* Effect.gen(function* () {
              const preview = yield* transport.forward(
                { local: port, remote: remotePort },
                previewScope,
              );
              yield* preview.exitCode.pipe(
                Effect.andThen(clearPort),
                Effect.ignore,
                Effect.forkIn(previewScope),
              );
              yield* net.isPortAvailableOnLoopback(port).pipe(
                Effect.flatMap((available) =>
                  available
                    ? Effect.fail(
                        new CodespacesError({
                          code: "busy",
                          message: "Opening preview connection.",
                        }),
                      )
                    : Effect.void,
                ),
                Effect.retry({ times: 40, schedule: Schedule.spaced("250 millis") }),
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line t3code/require-error-cause -- Keep GitHub CLI output and SSH or authentication details out of the public error.
                    new CodespacesError({
                      code: "bootstrap",
                      message: "Codespace preview connection did not open.",
                    }),
                ),
              );
              if (
                !(yield* preview.isRunning.pipe(
                  Effect.mapError(
                    () =>
                      // oxlint-disable-next-line t3code/require-error-cause -- Keep GitHub CLI output and SSH or authentication details out of the public error.
                      new CodespacesError({
                        code: "bootstrap",
                        message: "Could not check Codespace preview connection.",
                      }),
                  ),
                ))
              ) {
                return yield* new CodespacesError({
                  code: "bootstrap",
                  message: "Codespace preview connection closed.",
                });
              }
              previewPorts.set(remotePort, port);
              return port;
            }).pipe(Effect.onError(() => Scope.close(previewScope, Exit.void)));
          }),
        );
      yield* workspaces.register({
        name: space.name,
        computer: true,
        remoteRoot: result.workspacePath,
        workerUrl: `http://127.0.0.1:${localPort}`,
        execServerUrl: `ws://127.0.0.1:${execPort}`,
        token,
        forwardPort,
        isForwardedPort: (port) => [...previewPorts.values()].includes(port),
      });
      const registeredWorker = { url: `http://127.0.0.1:${localPort}`, token };
      workers.set(space.name, registeredWorker);
      if (
        forwards.get(space.name)?.process !== child ||
        !(yield* child.isRunning.pipe(Effect.orElseSucceed(() => false)))
      ) {
        if (workers.get(space.name) === registeredWorker) {
          workers.delete(space.name);
          yield* workspaces.disconnect(space.name);
        }
        return yield* bootstrapError(
          "Codespace SSH connection closed during workspace registration.",
        );
      }
      return {
        name: space.name,
        account,
        codespaceId: space.id,
        environmentId: null,
        localPort,
        remotePort: result.workerPort,
        workspacePath: result.workspacePath,
        connected: true,
      } satisfies CodespacesManagedEnvironment;
    }).pipe(
      Effect.onError(() =>
        forwards.get(space.name)?.scope === scope
          ? disconnect(space.name)
          : Scope.close(scope, Exit.void),
      ),
    );
  });
  // Reattach to a healthy worker first; relaunch it when it is missing, outdated or unresponsive.
  const connect: CodespacesHost["Service"]["connect"] = Effect.fn("CodespacesHost.connect")(
    function* (space, account) {
      const attached = yield* connectOnce(space, account, true);
      if (attached) return attached;
      const launched = yield* connectOnce(space, account, false);
      if (launched) return launched;
      return yield* bootstrapError("Codespace worker is unreachable. Reconnect this project.");
    },
  );
  return CodespacesHost.of({
    connect,
    disconnect,
    prepareProject: Effect.fn("CodespacesHost.prepareProject")(function* (input) {
      const worker = workers.get(input.name);
      if (!worker) return yield* bootstrapError("Connect this Codespace before adding a project.");
      const temporary = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-project-bundle-" })
        .pipe(Effect.mapError(() => bootstrapError("Could not prepare the project for transfer.")));
      const bundle = path.join(temporary, "source.bundle");
      yield* processRunner
        .run({
          operation: "Codespaces.bundleProject",
          command: "git",
          args: ["bundle", "create", bundle, "HEAD", ...(input.ref ? [input.ref] : [])],
          cwd: input.localRoot,
          timeoutMs: 120_000,
        })
        .pipe(
          Effect.mapError(() =>
            bootstrapError("Commit this project's files before adding it to a Codespace."),
          ),
        );
      const info = yield* fs
        .stat(bundle)
        .pipe(Effect.mapError(() => bootstrapError("Could not read the project bundle.")));
      if (info.size > BigInt(512 * 1024 * 1024))
        return yield* bootstrapError(
          "Project history exceeds the 512 MiB transfer limit. Add a smaller checkout.",
        );
      const origin = yield* processRunner
        .run({
          operation: "Codespaces.projectOrigin",
          command: "git",
          args: ["remote", "get-url", "origin"],
          cwd: input.localRoot,
        })
        .pipe(
          Effect.map((result) => result.stdout.trim()),
          Effect.orElseSucceed(() => ""),
        );
      const safeOrigin =
        /^(https?:\/\/[^\s@]+|git@[^\s]+|ssh:\/\/git@[^\s]+)$/.test(origin) &&
        !origin.includes("?") &&
        !origin.includes("#")
          ? origin
          : "";
      const metadata = {
        projectId: input.projectId,
        folder: input.folder,
        ...(input.ref ? { ref: input.ref } : {}),
        ...(safeOrigin ? { origin: safeOrigin } : {}),
        ...(input.devcontainerPath ? { devcontainerPath: input.devcontainerPath } : {}),
      };
      return yield* client
        .execute(
          HttpClientRequest.post(
            worker.url + "/projects/prepare?input=" + encodeURIComponent(encodeProject(metadata)),
          ).pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${worker.token}`),
            HttpClientRequest.bodyStream(fs.stream(bundle), { contentLength: Number(info.size) }),
          ),
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.json),
          Effect.flatMap(decodeProject),
          Effect.timeout("45 minutes"),
          Effect.mapError(() =>
            bootstrapError(
              "Could not add this project. Check for an existing folder with the same name, then retry.",
            ),
          ),
        );
    }, Effect.scoped),
    startProjectHost: Effect.fn("CodespacesHost.startProjectHost")(
      function* (environment, configuration) {
        const output = yield* projectHostCall("start", environment, configuration);
        const { environmentId } = yield* decodeHostDescriptor(output).pipe(
          Effect.mapError(() =>
            bootstrapError("The Codespace returned an invalid T3 environment."),
          ),
        );
        yield* verifyHostId(environment, environmentId);
        return { ...environment, environmentId, connected: true };
      },
    ),
    pair: Effect.fn("CodespacesHost.pair")(function* (environment, configuration, remote) {
      if (!environment.hostProjectId)
        return yield* new CodespacesError({
          code: "configuration",
          message:
            "This Codespace runs work for a local project. There is no remote T3 server to pair.",
        });
      if (!remote) return yield* bootstrapError("Pair this Codespace over Tailscale.");
      const output = yield* projectHostCall("pair-json", environment, configuration);
      const result = yield* decodePairResult(output).pipe(
        Effect.mapError(() => bootstrapError("The Codespace returned invalid pairing details.")),
      );
      if (result.status === "tailscale-settings-required")
        return yield* new CodespacesError({
          code: "configuration",
          message:
            "Enable MagicDNS and HTTPS Certificates in your Tailscale DNS settings, then pair again.",
        });
      if (result.status === "tailscale-authorization") {
        if (!/^https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9_-]+$/.test(result.authorizationUrl))
          return yield* bootstrapError(
            "The Codespace returned an invalid Tailscale authorization URL.",
          );
      } else {
        if (!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net$/.test(result.httpBaseUrl))
          return yield* bootstrapError("The Codespace did not return a private Tailscale address.");
        yield* verifyHostId(environment, result.environmentId);
      }
      return result;
    }),
    prepareStop: Effect.fn("CodespacesHost.prepareStop")(
      function* (environment, _configuration, force) {
        if (environment.hostProjectId && !force)
          return yield* new CodespacesError({
            code: "conflict",
            message: "Close active turns on this Codespace, then confirm the stop or rebuild.",
          });
      },
    ),
    rebuild: Effect.fn("CodespacesHost.rebuild")(function* (name) {
      yield* processRunner
        .run({
          operation: "Codespaces.rebuild",
          command: "gh",
          args: ["codespace", "rebuild", "--codespace", name],
          cwd: config.cwd,
          env: yield* ghEnvironment,
          timeoutMs: 900_000,
        })
        .pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- Keep GitHub CLI output and SSH or authentication details out of the public error.
              new CodespacesError({
                code: "github",
                message: "GitHub could not rebuild the Codespace. Inspect its creation log.",
              }),
          ),
        );
    }),
    disconnected: SubscriptionRef.changes(exits).pipe(
      Stream.map((state) => state.name),
      Stream.filter((name) => name !== ""),
    ),
  });
});
export const layer = Layer.effect(CodespacesHost, make);
