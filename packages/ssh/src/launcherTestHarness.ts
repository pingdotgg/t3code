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
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  issueRemotePairingToken,
  launchOrReuseRemoteServer,
  type RemoteT3RunnerOptions,
} from "./tunnel.ts";

// Capture exactly the script sent over SSH, then run it with fake remote commands.
export const captureLauncherFor = Effect.fn("test.captureLauncher")(function* (
  runner: RemoteT3RunnerOptions,
  operation: "launch" | "pairing" = "launch",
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
  const target = { alias: "test", hostname: "test.invalid", username: null, port: null };
  yield* (
    operation === "launch"
      ? launchOrReuseRemoteServer(target, undefined, runner)
      : // The fake reply has no credential, so only the captured script matters.
        issueRemotePairingToken(target, undefined, runner).pipe(Effect.ignore)
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
  );
  // The pairing script names the hashed state key; the launcher tests use "test-target".
  return operation === "launch"
    ? script
    : script.replace(/^STATE_DIR=.*$/mu, 'STATE_DIR="$HOME/.t3/ssh-launch/test-target"');
});

export const captureLauncher = captureLauncherFor({ nodeScriptPath: "/fake/server.ts" });

function holdLock(path: string, held = true) {
  const db = new NodeSqlite.DatabaseSync(path);
  if (held) db.exec("BEGIN EXCLUSIVE;");
  return { [Symbol.dispose]: () => db.close() };
}

export function runLauncher(
  script: string,
  options: {
    readonly marker?: unknown;
    readonly archive?: boolean;
    readonly hostT3?: boolean;
    // Runs in the same home once the launch succeeds.
    readonly pairingScript?: string;
    readonly clearMarkerOnReady?: boolean;
    readonly recordedKind?: "managed" | "external";
    readonly clockJump?: number;
    readonly readyAt?: number;
    readonly initialPort?: number;
    // A stale PID, an exited but unreaped process, or a process run by another account.
    readonly recordedServer?: {
      readonly pid?: number;
      readonly stat?: string;
      readonly uid?: number;
      readonly ruid?: number;
    };
    // BusyBox ps rejects -p.
    readonly psWithoutPid?: boolean;
    // A boot service between two servers holds the home with no runtime record yet.
    readonly serviceServing?: boolean;
    // A server holds the home; `machine` is the claim file it left or still holds.
    readonly serverOwner?: { readonly machine: string; readonly held: boolean };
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
      NodeFS.writeFileSync(
        NodePath.join(state, "pid"),
        String(options.recordedServer?.pid ?? process.pid),
      );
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
import * as Command from "effect/cli/Command";
import { sshHelperCommand } from ${JSON.stringify(NodePath.join(root, "apps/server/src/cli/sshHelper.ts"))};
await Effect.runPromise(Command.runWith(sshHelperCommand, { version: "1.2.3" })(process.argv.slice(2)).pipe(Effect.provide(NodeServices.layer)));
`,
      );
      NodeFS.writeFileSync(
        NodePath.join(version, "t3"),
        `#!/bin/sh
set -eu
if [ "$1" = --version ]; then printf 't3 v1.2.3'; exit; fi
[ "$1" = __ssh-helper ]
case "$2" in
  update-remaining) printf 'marker %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"; exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$HOME/helper.ts" "$2" "$3" ;;
  home-owned | owner-elsewhere) exec "$TEST_REAL_NODE" "$HOME/helper.ts" "$2" "$3" ;;
  runtime-port | pick-port | wait-ready) exec "$HOME/bin/test-node" - "$3" ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
      if (options.hostT3) {
        // The IPv4-only helper takes the port and two timeouts.
        executable(
          "t3",
          `if [ "$1" = auth ]; then echo pairing host >> "$HOME/events"; printf '{"credential":"host"}\\n'; exit; fi
if [ "\${2:-}" = wait-ready ]; then [ "$#" = 5 ]; fi
exec "$HOME/.t3/runtime/versions/1.2.3/t3" "$@"`,
        );
        executable("uname", 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac');
        executable("curl", 'echo download >> "$HOME/events"; exit 22');
        const userdata = NodePath.join(home, ".t3/userdata");
        NodeFS.mkdirSync(userdata, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(userdata, "server-runtime.json"), "{}");
      }
    }
    using _serving = options.serviceServing
      ? holdLock(NodePath.join(runtime, "service-serving.lock"))
      : undefined;
    const userdata = NodePath.join(home, ".t3/userdata");
    const machines = NodePath.join(userdata, "server-owner-machines");
    if (options.serverOwner) NodeFS.mkdirSync(machines, { recursive: true });
    using _owner = options.serverOwner
      ? holdLock(NodePath.join(userdata, "server-owner.sqlite"))
      : undefined;
    using _machine = options.serverOwner
      ? holdLock(NodePath.join(machines, options.serverOwner.machine), options.serverOwner.held)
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
    const pairing =
      options.pairingScript && result.status === 0
        ? NodeChildProcess.spawnSync("/bin/sh", ["-s"], {
            input: options.pairingScript,
            encoding: "utf8",
            timeout: 30_000,
            env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` },
          })
        : undefined;
    return {
      status: result.status,
      stderr: result.stderr,
      pairingStatus: pairing?.status,
      pairingOutput: pairing?.stdout.trim(),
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
