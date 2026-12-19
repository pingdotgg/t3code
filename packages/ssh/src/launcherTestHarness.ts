// oxlint-disable effecttsgo/node-builtin-import -- Executes the generated remote launcher in an isolated shell with fake commands and clock.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import { launchOrReuseRemoteServer, type RemoteT3RunnerOptions } from "./tunnel.ts";

// Capture exactly the script sent over SSH, then run it with fake remote commands.
export const captureLauncherFor = Effect.fn("test.captureLauncher")(function* (
  runner: RemoteT3RunnerOptions,
) {
  let script = "";
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag === "StandardCommand") {
        const stdin = command.options.stdin;
        if (typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)) {
          script = yield* stdin.stream.pipe(Stream.decodeText(), Stream.mkString);
        }
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout: Stream.make(new TextEncoder().encode('{"remotePort":3773}\n')),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  yield* launchOrReuseRemoteServer(
    { alias: "test", hostname: "test.invalid", username: null, port: null },
    undefined,
    runner,
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
  );
  return script;
});

export const captureLauncher = captureLauncherFor({ nodeScriptPath: "/fake/server.ts" });

function holdLock(path: string) {
  const db = new NodeSqlite.DatabaseSync(path);
  db.exec("BEGIN EXCLUSIVE;");
  return { [Symbol.dispose]: () => db.close() };
}

export function runLauncher(
  script: string,
  options: {
    readonly marker?: unknown;
    readonly archive?: boolean;
    readonly clearMarkerOnReady?: boolean;
    readonly recordedKind?: "managed" | "external";
    readonly clockJump?: number;
    readonly readyAt?: number;
    readonly initialPort?: number;
    // How ps reports the recorded server: exited but unreaped, or run by another account.
    readonly recordedServer?: {
      readonly stat?: string;
      readonly uid?: number;
      readonly ruid?: number;
    };
    // BusyBox ps rejects -p.
    readonly psWithoutPid?: boolean;
    // A boot service between two servers holds the home with no runtime record yet.
    readonly serviceServing?: boolean;
    // A server on another machine sharing $HOME holds the home and wrote its runtime record.
    readonly otherMachineServer?: string;
    // That server's PID also names a live process of this account here, and the port answers.
    readonly otherMachinePidCollides?: boolean;
    // A server starting here replaces that record with its own and answers from this clock time.
    readonly localServerPublishesAt?: number;
    readonly allowFailure?: boolean;
    // The desktop publishes runtime and removes the marker right after the first runtime read.
    readonly publishAfterFirstRuntimeRead?: boolean;
    // Writing a lock owner fails after the file is created (a full disk) until this clock time.
    readonly lockWritesFailUntil?: number;
    // Pre-existing launch locks to test recovery lock handling.
    readonly launchLocks?: {
      readonly lock?: string;
      readonly breakLock?: string;
      readonly releaseAt?: number;
    };
  },
) {
  const root = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
  const home = NodeFS.mkdtempSync(NodePath.join(root, "packages/ssh/.ssh-launcher-test-"));
  try {
    const bin = NodePath.join(home, "bin");
    const runtime = NodePath.join(home, ".t3/runtime");
    NodeFS.mkdirSync(bin);
    NodeFS.mkdirSync(runtime, { recursive: true });
    const markerPath = NodePath.join(runtime, "desktop-update-in-progress");
    if (options.marker)
      NodeFS.writeFileSync(
        markerPath,
        typeof options.marker === "string" ? options.marker : JSON.stringify(options.marker),
      );
    NodeFS.writeFileSync(NodePath.join(home, "clock"), "0");
    NodeFS.writeFileSync(NodePath.join(home, "events"), "");
    const executable = (name: string, body: string) =>
      NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, {
        mode: 0o755,
      });
    NodeFS.writeFileSync(
      NodePath.join(home, "clock.cjs"),
      `
const fs = require('node:fs');
Date.now = () => Number(fs.readFileSync(process.env.HOME + '/clock', 'utf8'));
`,
    );
    executable(
      options.archive ? "test-node" : "node",
      `
case "\${2:-}" in
  */server-runtime.json)
    # The other machine's PID is not alive here.
    # A started server publishes its runtime record, which the launch waits for.
    # The fake nohup runs in the background, so wait for it instead of racing it.
    if [ -e "$HOME/picked-port" ]; then
      while [ ! -e "$HOME/started-server" ]; do /bin/sleep 0.01; done
    fi
    if [ -e "$HOME/started-server" ]; then
      printf 'record %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"
      printf '%s 5999' "$(cat "$HOME/started-server")"
      exit 0
    fi
    NOW="$(cat "$HOME/clock")"
    printf 'runtime %s\\n' "$NOW" >> "$HOME/events"
    if [ "$NOW" -ge "$TEST_READY_AT" ] || [ -e "$2" ]; then printf '%s %s' "$TEST_SERVER_PID" 4888
    elif [ "$TEST_PUBLISH_AFTER_FIRST_READ" = 1 ]; then
      mkdir -p "\${2%/*}"
      printf '{}' > "$2"
      rm -f "$HOME/.t3/runtime/desktop-update-in-progress"
      exit 1
    elif [ -n "$TEST_INITIAL_PORT" ]; then printf '%s %s' "$TEST_SERVER_PID" "$TEST_INITIAL_PORT"
    else exit 1; fi ;;
  */port)
    printf 'start %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"
    touch "$HOME/picked-port"
    printf 5999 ;;
  [0-9]*)
    NOW="$(cat "$HOME/clock")"
    printf 'probe %s %s\\n' "$2" "$NOW" >> "$HOME/events"
    [ "$2" = 5999 ] || { [ "$2" = 4888 ] && { [ "$NOW" -ge "$TEST_READY_AT" ] || [ -e "$HOME/.t3/userdata/server-runtime.json" ]; }; } ;;
  */desktop-update-in-progress)
    printf 'marker %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"
    exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$@" ;;
  *) exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$@" ;;
esac`,
    );
    executable(
      "sleep",
      `awk -v seconds="$1" '{ printf "%.0f", $1 + seconds * 1000 }' "$HOME/clock" > "$HOME/clock.next"
mv "$HOME/clock.next" "$HOME/clock"
if [ "$TEST_CLEAR_MARKER" = 1 ] && [ "$(cat "$HOME/clock")" -ge "$TEST_READY_AT" ]; then
  rm -f "$HOME/.t3/runtime/desktop-update-in-progress"
fi
if [ -n "$TEST_CLOCK_JUMP" ] && [ ! -e "$HOME/jumped" ]; then
  printf '%s' "$TEST_CLOCK_JUMP" > "$HOME/clock"
  touch "$HOME/jumped"
fi
if [ -n "$TEST_LOCAL_PUBLISH_AT" ] && [ ! -e "$HOME/local-published" ] && [ "$(cat "$HOME/clock")" -ge "$TEST_LOCAL_PUBLISH_AT" ]; then
  printf '{"version":1,"pid":%s,"hostname":"%s","port":4888,"origin":"http://127.0.0.1:4888"}' "$TEST_SERVER_PID" "$(uname -n)" > "$HOME/.t3/userdata/server-runtime.json"
  touch "$HOME/local-published"
fi
if [ -n "$TEST_RELEASE_LOCKS_AT" ] && [ ! -e "$HOME/released-locks" ] && [ "$(cat "$HOME/clock")" -ge "$TEST_RELEASE_LOCKS_AT" ]; then
  rm -f "$HOME/.t3/ssh-launch/.launch.lock" "$HOME/.t3/ssh-launch/.launch.lock.break"
  touch "$HOME/released-locks"
fi`,
    );
    executable("nohup", 'printf "%s" "$$" > "$HOME/started-server"');
    // The test process stands in for a recorded server; report the serve command it would run.
    executable(
      "ps",
      `if [ "$TEST_PS_WITHOUT_PID" = 1 ]; then
  case " $* " in *" -p "*) printf 'ps: unrecognized option: p\\n' >&2; exit 1 ;; esac
fi
if [ "$*" = "-ww -o args= -p $TEST_SERVER_PID" ]; then
  printf '/bin/sh %s/.t3/ssh-launch/test-target/run-t3.sh serve --host 127.0.0.1 --port 5999\\n' "$HOME"
  exit 0
fi
if [ -n "$TEST_SERVER_STAT" ] && [ "$*" = "-o stat= -p $TEST_SERVER_PID" ]; then
  printf '%s\\n' "$TEST_SERVER_STAT"
  exit 0
fi
if [ -n "$TEST_SERVER_UID$TEST_SERVER_RUID" ] && [ "$*" = "-o ruid= -o uid= -p $TEST_SERVER_PID" ]; then
  printf '%s %s\\n' "\${TEST_SERVER_RUID:-$(id -u)}" "\${TEST_SERVER_UID:-$(id -u)}"
  exit 0
fi
PATH=/usr/bin:/bin exec ps "$@"`,
    );
    const sshLaunchDir = NodePath.join(home, ".t3/ssh-launch");
    if (options.launchLocks) {
      NodeFS.mkdirSync(sshLaunchDir, { recursive: true });
      if (options.launchLocks.lock !== undefined)
        NodeFS.writeFileSync(NodePath.join(sshLaunchDir, ".launch.lock"), options.launchLocks.lock);
      if (options.launchLocks.breakLock !== undefined)
        NodeFS.writeFileSync(
          NodePath.join(sshLaunchDir, ".launch.lock.break"),
          options.launchLocks.breakLock,
        );
    }
    if (options.recordedKind) {
      const state = NodePath.join(home, ".t3/ssh-launch/test-target");
      NodeFS.mkdirSync(state, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(state, "pid"), String(process.pid));
      NodeFS.writeFileSync(NodePath.join(state, "port"), "5999");
      NodeFS.writeFileSync(NodePath.join(state, "managed"), options.recordedKind);
      const runner = script.split("cat >\"$RUNNER_NEXT\" <<'SH'\n")[1]?.split("\nSH\n")[0];
      if (!runner) throw new Error("runner missing");
      NodeFS.writeFileSync(NodePath.join(state, "run-t3.sh"), runner + "\n");
    }
    if (options.archive) {
      executable("node", 'printf "unexpected host node invocation\\n" >&2; exit 1');
      const version = NodePath.join(home, ".t3/runtime/versions/1.2.3");
      NodeFS.mkdirSync(version, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(version, ".install-complete"), "1.2.3");
      NodeFS.writeFileSync(
        NodePath.join(home, "helper.ts"),
        `
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Command } from "effect/cli";
import { sshHelperCommand } from ${JSON.stringify(NodePath.join(root, "apps/server/src/cli/sshHelper.ts"))};
await Effect.runPromise(Command.runWith(sshHelperCommand, { version: "1.2.3" })(process.argv.slice(2)).pipe(Effect.provide(NodeServices.layer)));
`,
      );
      NodeFS.writeFileSync(
        NodePath.join(version, "t3"),
        `#!/bin/sh
set -eu
if [ "$1" = --version ]; then printf 1.2.3; exit; fi
[ "$1" = __ssh-helper ]
case "$2" in
  update-remaining) printf 'marker %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"; exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$HOME/helper.ts" "$2" "$3" ;;
  home-owned | owner-host) exec "$TEST_REAL_NODE" "$HOME/helper.ts" "$2" "$3" ;;
  runtime-port) [ -z "$TEST_OTHER_MACHINE" ] || exec "$TEST_REAL_NODE" "$HOME/helper.ts" "$2" "$3"; exec "$HOME/bin/test-node" - "$3" ;;
  pick-port | wait-ready) exec "$HOME/bin/test-node" - "$3" ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
    }
    using _serving = options.serviceServing
      ? holdLock(NodePath.join(runtime, "service-serving.lock"))
      : undefined;
    if (options.otherMachineServer) {
      const userdata = NodePath.join(home, ".t3/userdata");
      NodeFS.mkdirSync(userdata, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(userdata, "server-runtime.json"),
        JSON.stringify({
          version: 1,
          pid: options.otherMachinePidCollides ? process.pid : 4_194_305,
          hostname: options.otherMachineServer,
          port: 4888,
          origin: "http://127.0.0.1:4888",
        }),
      );
    }
    using _owner = options.otherMachineServer
      ? holdLock(NodePath.join(home, ".t3/userdata/server-owner.sqlite"))
      : undefined;
    const result = NodeChildProcess.spawnSync("/bin/sh", ["-s", "--", "test-target"], {
      input: `kill() {
  if [ "$1" = -0 ]; then command kill "$@"; else
    printf 'kill %s\\n' "$*" >> "$HOME/events"
    return 1
  fi
}
printf() {
  if [ "$#" -eq 2 ] && [ "$1" = '%s\\n' ] && [ "$2" = "$$" ] && [ "$(cat "$HOME/clock")" -lt "$TEST_LOCK_WRITES_FAIL_UNTIL" ]; then
    return 1
  fi
  command printf "$@"
}
${script}`,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        HOME: home,
        PATH: `${bin}:/usr/bin:/bin`,
        TEST_REAL_NODE: process.execPath,
        TEST_CLEAR_MARKER: options.clearMarkerOnReady ? "1" : "0",
        TEST_CLOCK_JUMP: options.clockJump === undefined ? "" : String(options.clockJump),
        TEST_SERVER_PID: String(process.pid),
        TEST_OTHER_MACHINE: options.otherMachineServer ?? "",
        TEST_LOCAL_PUBLISH_AT:
          options.localServerPublishesAt === undefined
            ? ""
            : String(options.localServerPublishesAt),
        TEST_READY_AT: String(options.readyAt ?? 1_000_000),
        TEST_INITIAL_PORT: options.initialPort === undefined ? "" : String(options.initialPort),
        TEST_SERVER_STAT: options.recordedServer?.stat ?? "",
        TEST_PS_WITHOUT_PID: options.psWithoutPid ? "1" : "0",
        TEST_SERVER_UID:
          options.recordedServer?.uid === undefined ? "" : String(options.recordedServer.uid),
        TEST_SERVER_RUID:
          options.recordedServer?.ruid === undefined ? "" : String(options.recordedServer.ruid),
        TEST_PUBLISH_AFTER_FIRST_READ: options.publishAfterFirstRuntimeRead ? "1" : "0",
        TEST_LOCK_WRITES_FAIL_UNTIL: String(options.lockWritesFailUntil ?? 0),
        TEST_RELEASE_LOCKS_AT:
          options.launchLocks?.releaseAt === undefined ? "" : String(options.launchLocks.releaseAt),
      },
    });
    if (result.error || (result.status !== 0 && !options.allowFailure))
      throw new Error(
        `launcher failed: ${result.error ?? result.status}\n${result.stderr}\n${result.stdout}\n${NodeFS.readFileSync(NodePath.join(home, "events"), "utf8")}`,
      );
    return {
      status: result.status,
      stderr: result.stderr,
      output: result.status === 0 ? JSON.parse(result.stdout.trim()) : undefined,
      events: NodeFS.readFileSync(NodePath.join(home, "events"), "utf8").trim().split("\n"),
      now: Number(NodeFS.readFileSync(NodePath.join(home, "clock"), "utf8")),
      markerExists: NodeFS.existsSync(markerPath),
      breakLockExists: NodeFS.existsSync(NodePath.join(sshLaunchDir, ".launch.lock.break")),
    };
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}
