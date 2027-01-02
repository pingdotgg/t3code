// @effect-diagnostics nodeBuiltinImport:off - Runs the generated runner in a real shell.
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
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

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

const ARCHIVE = { archiveVersion: "1.2.3-preview.20260911.4" } as const;

// Emulates `t3 serve`: it takes the home owner lock at startup, then binds
// once a second server has tried the same home (or after 2s), so a concurrent
// launch always sees the home still unclaimed. Like the real server, it
// publishes server-runtime.json after it starts answering HTTP, if at all.
const fakeT3Serve = (publishDelayMs: number | null) => `const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const userdata = path.join(args[args.indexOf("--base-dir") + 1], "userdata");
const servers = path.join(process.env.HOME, "servers");
fs.mkdirSync(userdata, { recursive: true });
fs.appendFileSync(servers, process.pid + "\\n");
try {
  fs.writeFileSync(path.join(userdata, "server.lock"), String(process.pid), { flag: "wx" });
} catch {
  console.error("ServerAlreadyRunningError: another server owns " + userdata);
  process.exit(1);
}
setTimeout(() => process.exit(0), 60_000);
const serve = (tries) => {
  if (tries > 0 && fs.readFileSync(servers, "utf8").trim().split("\\n").length < 2) {
    setTimeout(() => serve(tries - 1), 50);
    return;
  }
  http.createServer((_, response) => response.end()).listen(port, "127.0.0.1", () => {
    const origin = "http://127.0.0.1:" + port;
    ${publishDelayMs === null ? "return;" : ""}
    setTimeout(() => {
      fs.writeFileSync(path.join(userdata, "server-runtime.json"), JSON.stringify({ pid: process.pid, port, origin }));
    }, ${publishDelayMs});
  });
};
serve(40);
`;

// The launch's POSIX bootstrap without the account login shell around it, so the
// test machine's login profile cannot move HOME.
const launchStateKey = (command: ChildProcess.Command) =>
  /exec sh -s -- ([^"]+)"/u.exec(commandArgs(command).join(" "))?.[1];

// Runs the remote half of an SSH launch as a local shell
// whose HOME is the given directory. Every launch after the first starts once
// a server is running (or after 10s), which lines up the race deterministically.
const localRemoteShellLayer = (home: string) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      let launches = 0;
      return ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return spawner.spawn(command);
        const gate =
          launches++ === 0
            ? ""
            : 'i=0; while [ ! -s "$HOME/servers" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done; ';
        return spawner.spawn(
          ChildProcess.make(
            "sh",
            ["-c", `${gate}exec sh -s -- "$1"`, "sh", launchStateKey(command) ?? ""],
            {
              ...command.options,
              env: { ...command.options.env, HOME: home },
              // Like an SSH session ending, the shell's exit leaves its nohup'd server running.
              detached: false,
            },
          ),
        );
      });
    }),
  );

describe("ssh tunnel scripts", () => {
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("reports only the failed launch's own output, not an earlier launch's log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-launch-log-" });
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      const stateDir = NodePath.join(
        home,
        ".agentvela",
        "ssh-launch",
        yield* remoteStateKey(target),
      );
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
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
        const runner = NodePath.join(root, "run-agentvela.sh");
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
          assert.include(
            result.stderr,
            "https://github.com/redwolf2019/AgentVela/releases/download",
          );
        } else {
          assert.notInclude(result.stderr, "download attempt");
          assert.include(result.stderr, "has no agentvela release archive.");
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("blocks remote archive downloads when disabled by policy while preserving preinstalled t3", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-policy-"));
    try {
      const bin = NodePath.join(root, "bin");
      const home = NodePath.join(root, "home");
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(home);
      NodeFS.writeFileSync(
        NodePath.join(bin, "curl"),
        "#!/bin/sh\necho 'download attempt' >&2\nexit 1\n",
        { mode: 0o755 },
      );
      const runner = NodePath.join(root, "run-agentvela.sh");
      const script = SshTunnel.buildRemoteT3RunnerScript({
        archiveVersion: ARCHIVE.archiveVersion,
        disableArchiveDownload: true,
        archiveDownloadDisabledMessage: "Updates are off per Example Corp policy.",
      });
      assert.notInclude(script, "github.com/redwolf2019/AgentVela");
      NodeFS.writeFileSync(runner, script);

      const blocked = NodeChildProcess.spawnSync("sh", [runner, "--version"], {
        encoding: "utf8",
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      });
      assert.notEqual(blocked.status, 0);
      assert.include(blocked.stderr, "Updates are off per Example Corp policy.");
      assert.notInclude(blocked.stderr, "download attempt");

      NodeFS.writeFileSync(
        NodePath.join(bin, "agentvela"),
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agentvela v${ARCHIVE.archiveVersion}"; exit 0; fi\necho "ran-preinstalled"\n`,
        { mode: 0o755 },
      );
      const preinstalled = NodeChildProcess.spawnSync("sh", [runner, "serve"], {
        encoding: "utf8",
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      });
      assert.equal(preinstalled.status, 0);
      assert.include(preinstalled.stdout, "ran-preinstalled");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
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
      const runner = NodePath.join(root, "run-agentvela.sh");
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
    { installed: ARCHIVE.archiveVersion, status: 1, reuses: false },
    { installed: "9.9.9", status: 0, reuses: false },
  ])(
    "reuses a host agentvela only at exactly the requested version: installed $installed, status $status",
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
          NodePath.join(bin, "agentvela"),
          `#!/bin/sh\ncase "$1" in --version) echo "agentvela v${installed}"; exit ${status} ;; *) echo "host agentvela $*" ;; esac\n`,
          { mode: 0o755 },
        );
        const runner = NodePath.join(root, "run-agentvela.sh");
        NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
        const result = NodeChildProcess.spawnSync("sh", [runner, "serve"], {
          encoding: "utf8",
          env: { HOME: NodePath.join(root, "home"), PATH: `${bin}:${process.env.PATH ?? ""}` },
        });
        if (reuses) {
          assert.equal(result.status, 0);
          assert.equal(result.stdout, "host agentvela serve\n");
        } else {
          assert.notEqual(result.status, 0);
          assert.include(result.stderr, "has no agentvela release archive.");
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
      const archive = `AgentVela-${ARCHIVE.archiveVersion}-linux-x64.tar.gz`;
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(home);
      NodeFS.mkdirSync(NodePath.join(release, "agentvela"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(release, "agentvela", "agentvela"),
        "#!/bin/sh\necho ok\n",
        {
          mode: 0o755,
        },
      );
      NodeChildProcess.execFileSync("tar", ["-czf", archive, "agentvela"], { cwd: release });
      NodeChildProcess.execFileSync("sh", ["-c", `sha256sum ${archive} > SHA256SUMS`], {
        cwd: release,
      });
      const realTarPath = NodeChildProcess.execFileSync("sh", ["-c", "command -v tar"], {
        encoding: "utf8",
      }).trim();
      const usesBsdTar = NodeChildProcess.execFileSync("tar", ["--version"], {
        encoding: "utf8",
      }).includes("bsdtar");
      for (const tool of [
        "sh",
        "mkdir",
        "mktemp",
        "cat",
        "rm",
        "grep",
        "cut",
        checksum,
        "tar",
        "mv",
      ]) {
        if (tool === "tar" && usesBsdTar) {
          NodeFS.writeFileSync(
            NodePath.join(bin, "tar"),
            [
              "#!/bin/sh",
              "if ! command -v gzip >/dev/null 2>&1; then",
              '  printf "tar (child): gzip: Cannot exec: No such file or directory\\n" >&2',
              "  exit 2",
              "fi",
              `exec "${realTarPath}" "$@"`,
              "",
            ].join("\n"),
            { mode: 0o755 },
          );
          continue;
        }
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
        `#!/bin/sh\nfor last; do :; done\nfor a; do case "$a" in http*) src="${release}/\${a##*/}" ;; esac; done\nexec cat "$src" > "$last"\n`,
        { mode: 0o755 },
      );
      const runner = NodePath.join(root, "run-agentvela.sh");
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
      for (const tool of ["sh", "mkdir", "mktemp", "cat", "rm"]) {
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
      const runner = NodePath.join(root, "run-agentvela.sh");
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
    // An alive server whose event loop stalls (e.g. on a blocked fsync) answers late.
    { condition: "server stalls for 20 seconds", reconnectResponseMs: 20_000 },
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
        yield* TestClock.adjust(Duration.seconds(6));
        const outcome = yield* Effect.raceFirst(
          Deferred.await(forwardReplaced).pipe(Effect.as("replaced the forward")),
          Fiber.join(reconnect).pipe(Effect.map((environment) => environment.httpBaseUrl)),
        );
        const replaced = serverGone || resumed;
        assert.equal(outcome, replaced ? "replaced the forward" : result.success.httpBaseUrl);
        if (serverGone) {
          assert.deepEqual(forwardPorts, [
            "127.0.0.1:41773:127.0.0.1:3773",
            `127.0.0.1:${portTaken ? 41774 : 41773}:127.0.0.1:3773`,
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

  it.effect("reconnects a saved alias through the port and user its ssh config names now", () =>
    Effect.gen(function* () {
      let configPort = 53_791;
      let configUser = "developer";
      const tunnelArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const args = commandArgs(command);
        if (args.includes("-G")) {
          return Effect.succeed(
            makeSuccessfulProcess(`hostname 127.0.0.1\nuser ${configUser}\nport ${configPort}\n`),
          );
        }
        if (args.includes("-N")) {
          tunnelArgs.push(args);
          return Effect.succeed(makeRunningProcess(() => undefined));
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
        const added = yield* manager.ensureEnvironment({
          alias: "lima-sandbox",
          hostname: "lima-sandbox",
          username: null,
          port: null,
        });
        assert.isNull(added.target.port);
        assert.isNull(added.target.username);
        // The VM restarts on a new port and user; the client reconnects with the target it saved.
        yield* manager.disconnectEnvironment(added.target);
        configPort = 53_812;
        configUser = "ubuntu";
        yield* manager.ensureEnvironment(added.target);
        assert.deepStrictEqual(
          tunnelArgs.map((args) => args[args.indexOf("-p") + 1]),
          ["53791", "53812"],
        );
        assert.deepStrictEqual(
          tunnelArgs.map((args) => args.at(-1)),
          ["developer@lima-sandbox", "ubuntu@lima-sandbox"],
        );
        for (const args of tunnelArgs) {
          assert.include(args, "ClearAllForwardings=no");
          assert.match(args[args.indexOf("-L") + 1] ?? "", /^127\.0\.0\.1:\d+:127\.0\.0\.1:3773$/u);
        }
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
      name: "does not ask for a password when the agent cannot sign an accepted key",
      preAskpassStderr:
        'sign_and_send_pubkey: signing failed for ED25519 "/home/julius/.ssh/id_ed25519" from agent: communication with agent failed\r\n',
      askpassPrompt: "julius@devbox's password: ",
      finalStderr: "julius@devbox: Permission denied (publickey,password).\r\n",
      expectedPromptAttempts: [],
    },
    {
      name: "asks for a password when signing failure has no agent provenance",
      preAskpassStderr:
        'sign_and_send_pubkey: signing failed for ED25519-CERT "key-cert.pub": agent refused operation\n',
      askpassPrompt: "julius@devbox's password: ",
      finalStderr: "julius@devbox: Permission denied (publickey,password).\n",
      expectedPromptAttempts: [1],
    },
    {
      name: "does not ask for a password when the host key cannot be verified",
      preAskpassStderr: "",
      askpassPrompt:
        "The authenticity of host 'devbox' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?",
      finalStderr: "Host key verification failed.\r\n",
      expectedPromptAttempts: [],
    },
    {
      name: "does not ask for a password when a key-only server fails with bad key permissions",
      preAskpassStderr:
        'WARNING: UNPROTECTED PRIVATE KEY FILE!\nLoad key "/home/julius/.ssh/id_ed25519": bad permissions\n',
      askpassPrompt: null,
      finalStderr: "julius@devbox: Permission denied (publickey).\r\n",
      expectedPromptAttempts: [],
    },
    {
      name: "asks for a password when the server rejects every key",
      preAskpassStderr: "",
      askpassPrompt: "julius@devbox's password: ",
      finalStderr: "julius@devbox: Permission denied (publickey,password).\r\n",
      expectedPromptAttempts: [1],
    },
  ])("$name", ({ preAskpassStderr, askpassPrompt, finalStderr, expectedPromptAttempts }) =>
    Effect.gen(function* () {
      const promptAttempts: Array<number> = [];
      const seenPrompts: Array<string> = [];
      const fullStderr = `${preAskpassStderr}${finalStderr}`;
      const spawner = ChildProcessSpawner.make((command) => {
        if (commandArgs(command).includes("-G")) {
          return Effect.succeed(makeSuccessfulProcess(""));
        }
        const env = command._tag === "StandardCommand" ? command.options.env : undefined;
        const askpassUrl = env?.T3_SSH_ASKPASS_URL;
        const askpassToken = env?.T3_SSH_ASKPASS_TOKEN;
        const preStderrEmitted = Deferred.makeUnsafe<void>();
        const askpassDone = Deferred.makeUnsafe<void>();
        const stderrStream = Stream.concat(
          Stream.fromEffect(
            Effect.sync(() => {
              Deferred.doneUnsafe(preStderrEmitted, Exit.void);
              return new TextEncoder().encode(preAskpassStderr);
            }),
          ),
          Stream.fromEffect(
            Deferred.await(askpassDone).pipe(Effect.as(new TextEncoder().encode(finalStderr))),
          ),
        );
        const runAskpass =
          askpassPrompt !== null && typeof askpassUrl === "string"
            ? Deferred.await(preStderrEmitted).pipe(
                Effect.andThen(Effect.yieldNow),
                Effect.andThen(
                  Effect.callback<void>((resume) => {
                    const body = JSON.stringify({ prompt: askpassPrompt });
                    const req = NodeHttp.request(
                      askpassUrl,
                      {
                        method: "POST",
                        headers: {
                          "content-type": "application/json",
                          "content-length": Buffer.byteLength(body),
                          authorization: `Bearer ${typeof askpassToken === "string" ? askpassToken : ""}`,
                        },
                      },
                      (res) => {
                        res.resume();
                        res.on("end", () => resume(Effect.void));
                      },
                    );
                    req.on("error", () => resume(Effect.void));
                    req.end(body);
                  }),
                ),
                Effect.ensuring(Effect.sync(() => Deferred.doneUnsafe(askpassDone, Exit.void))),
              )
            : Effect.sync(() => Deferred.doneUnsafe(askpassDone, Exit.void));
        return Effect.succeed({
          ...makeSuccessfulProcess(""),
          exitCode: runAskpass.pipe(Effect.as(ChildProcessSpawner.ExitCode(255))),
          stderr: stderrStream,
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
            request: (request) =>
              Effect.sync(() => {
                promptAttempts.push(request.attempt);
                seenPrompts.push(request.prompt);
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
              assert.equal(result.failure.stderr, fullStderr);
            }
          } else {
            assert.instanceOf(result.failure, SshPasswordPromptError);
            assert.equal(seenPrompts[0], askpassPrompt?.trim());
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.live(
    "does not cache a failed password and keeps diagnostic remote log tail non-interactive",
    () =>
      Effect.gen(function* () {
        const target = { alias: "devbox", hostname: "devbox", username: "alice", port: 2222 };
        const prompted: Array<number> = [];
        const seenLogTailBatchModes: Array<string> = [];
        const receivedSecrets: Array<string> = [];
        const answers = ["wrong-pw", "good-pw"];
        let launchCalls = 0;

        const askBroker = (url: string, token: string, prompt: string) =>
          Effect.callback<string>((resume) => {
            const body = JSON.stringify({ prompt });
            const req = NodeHttp.request(
              url,
              {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(body),
                  authorization: `Bearer ${token}`,
                },
              },
              (res) => {
                const chunks: Array<Buffer> = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))));
              },
            );
            req.on("error", () => resume(Effect.succeed("")));
            req.end(body);
          });

        const spawner = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            return Effect.succeed(
              makeSuccessfulProcess("hostname devbox\nuser alice\nport 2222\n"),
            );
          }
          const env = command._tag === "StandardCommand" ? command.options.env : undefined;
          const askpassUrl = env?.T3_SSH_ASKPASS_URL;
          const askpassToken =
            typeof env?.T3_SSH_ASKPASS_TOKEN === "string" ? env.T3_SSH_ASKPASS_TOKEN : "";
          if (args.includes("-N")) {
            // Force tunnel failure to exercise diagnostic readRemoteServerLogTail.
            return Effect.succeed({
              ...makeSuccessfulProcess(""),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
              stderr: Stream.make(new TextEncoder().encode("forward failed\n")),
            });
          }
          if (args.slice(-2).join(" ") === "sh -s") {
            seenLogTailBatchModes.push(args.includes("BatchMode=yes") ? "yes" : "no");
            assert.isUndefined(askpassUrl);
            return Effect.succeed(makeSuccessfulProcess("server log line\n"));
          }
          launchCalls += 1;
          if (launchCalls === 1 && typeof askpassUrl === "string") {
            return Effect.succeed({
              ...makeSuccessfulProcess(""),
              exitCode: askBroker(askpassUrl, askpassToken, "alice@devbox's password:").pipe(
                Effect.tap((secret) => Effect.sync(() => receivedSecrets.push(secret))),
                Effect.as(ChildProcessSpawner.ExitCode(255)),
              ),
              stderr: Stream.make(new TextEncoder().encode("Permission denied (password).\n")),
            });
          }
          if (launchCalls === 2 && typeof askpassUrl === "string") {
            return Effect.succeed({
              ...makeSuccessfulProcess('{"remotePort":3773}\n'),
              exitCode: askBroker(askpassUrl, askpassToken, "alice@devbox's password:").pipe(
                Effect.tap((secret) => Effect.sync(() => receivedSecrets.push(secret))),
                Effect.as(ChildProcessSpawner.ExitCode(0)),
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
          Layer.succeed(
            SshAuth.SshPasswordPrompt,
            SshAuth.SshPasswordPrompt.of({
              isAvailable: true,
              request: (request) =>
                Effect.sync(() => {
                  prompted.push(request.attempt);
                  return answers.shift() ?? null;
                }),
            }),
          ),
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );

        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const first = yield* Effect.result(manager.ensureEnvironment(target));
          assert.isTrue(Result.isFailure(first));

          // Second attempt must prompt fresh ("good-pw"), NOT replay "wrong-pw" from cache.
          const second = yield* Effect.result(manager.ensureEnvironment(target));
          assert.isTrue(Result.isFailure(second));
          assert.deepEqual(receivedSecrets, ["wrong-pw", "good-pw"]);
          assert.deepEqual(prompted, [1, 1]);
          assert.deepEqual(seenLogTailBatchModes, ["yes"]);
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

  it.effect.each([
    { name: "rides a live ControlMaster", masterLive: true },
    { name: "keeps the auth failure without a live ControlMaster", masterLive: false },
  ])("when the tunnel cannot sign in again, $name", ({ masterLive }) =>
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
        assert.equal(Result.isFailure(result) ? result.failure.message : "connected", "connected");
        assert.lengthOf(openedForwards, 1);
        yield* manager.disconnectEnvironment(target);
        // The master keeps a forward after the client that asked for it exits.
        assert.deepEqual(cancelledForwards, openedForwards);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.live("concurrent launches on one remote home record the server that owns it", () =>
    // The second row's server never publishes server-runtime.json.
    Effect.forEach([1_500, null, "wrapper"] as const, (variant) =>
      Effect.gen(function* () {
        const publishDelayMs = variant === "wrapper" ? 0 : variant;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-launch-" });
        const serversFile = path.join(home, "servers");
        yield* Effect.addFinalizer(() =>
          fs.readFileString(serversFile).pipe(
            Effect.map((pids) => {
              for (const pid of pids.split("\n").filter(Boolean)) {
                try {
                  process.kill(Number(pid), "SIGKILL");
                } catch {}
              }
            }),
            Effect.ignore,
          ),
        );
        const serverScript = path.join(home, "fake-t3.cjs");
        yield* fs.writeFileString(serverScript, fakeT3Serve(publishDelayMs));
        const wrapperScript = path.join(home, "wrapper.cjs");
        yield* fs.writeFileString(
          wrapperScript,
          `const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(serverScript)}, ...process.argv.slice(2)], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));`,
        );
        // A launch that died holding the lock must not block or double-admit later ones.
        const launchLock = path.join(home, ".agentvela", "ssh-launch", ".launch.lock");
        yield* fs.makeDirectory(path.dirname(launchLock), { recursive: true });
        yield* fs.writeFileString(launchLock, "999999999\n");
        const targets = [
          { alias: "devbox", hostname: "devbox", username: null, port: null },
          { alias: "devbox-tailnet", hostname: "devbox-tailnet", username: null, port: null },
        ];

        const launches = yield* Effect.forEach(
          targets,
          (target) =>
            SshTunnel.launchOrReuseRemoteServer(target, undefined, {
              nodeScriptPath: variant === "wrapper" ? wrapperScript : serverScript,
            }),
          { concurrency: "unbounded" },
        ).pipe(Effect.provide(localRemoteShellLayer(home)));

        const ownerPid = Number(
          yield* fs.readFileString(path.join(home, ".agentvela", "userdata", "server.lock")),
        );
        assert.sameMembers(
          launches.map((launch) => launch.remoteServerKind),
          ["managed", "external"],
        );
        assert.equal(launches[0]!.remotePort, launches[1]!.remotePort);
        assert.deepEqual((yield* fs.readFileString(serversFile)).trim().split("\n"), [
          String(ownerPid),
        ]);
        for (const [index, launch] of launches.entries()) {
          if (launch.remoteServerKind !== "managed") continue;
          const stateKey = yield* remoteStateKey(targets[index]!);
          const recordedPid = yield* fs.readFileString(
            path.join(home, ".agentvela", "ssh-launch", stateKey, "pid"),
          );
          assert.equal(
            Number(recordedPid.trim()),
            ownerPid,
            `${targets[index]!.alias} reported a managed server, but its recorded PID is not the server that owns the remote home`,
          );
        }
        assert.isFalse(yield* fs.exists(launchLock));
      }).pipe(Effect.scoped),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
  console.log(String(port));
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
        stateDir: `${home}/.agentvela/ssh-launch/${yield* remoteStateKey(target)}`,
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
      yield* fs.remove(`${home}/.agentvela/userdata/server-runtime.json`);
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
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
        .readFileString(`${home}/.agentvela/userdata/server-runtime.json`)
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
          `${home}/.agentvela`,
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
                    NodeFS.readFileSync(`${home}/.agentvela/userdata/server-runtime.json`, "utf8"),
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
          .readFileString(`${home}/.agentvela/userdata/server-runtime.json`)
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
      const log = path.join(process.env.HOME, ".agentvela/ssh-launch/test-state/server.log");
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
      const stateDir = `${home}/.agentvela/ssh-launch/test-state`;
      const fakeT3 = `${root}/fake-t3.cjs`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/port`, `${yield* freeLoopbackPort}\n`);
      yield* fs.writeFileString(fakeT3, FAKE_T3);
      for (const version of versions) {
        const runtimeDir = `${home}/.agentvela/runtime/versions/${version}`;
        yield* fs.makeDirectory(runtimeDir, { recursive: true });
        // The runner gets only HOME, so `node` would resolve on sh's default PATH, which may not have it.
        yield* fs.writeFileString(
          `${runtimeDir}/agentvela`,
          `#!/bin/sh\nexec '${process.execPath}' '${fakeT3}' '${version}' "$@"\n`,
        );
        yield* fs.chmod(`${runtimeDir}/agentvela`, 0o755);
        yield* fs.writeFileString(`${runtimeDir}/.install-complete`, `${version}\n`);
      }
      const readManagedPid = fs
        .readFileString(`${stateDir}/pid`)
        .pipe(Effect.map((pid) => Number(pid.trim())));
      const readServerVersion = fs
        .readFileString(`${home}/.agentvela/userdata/server-runtime.json`)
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

  // An NFS home can carry a ~/.agentvela symlink whose target exists only on another host.
  it.live.skipIf(windowsHost)(
    "launches through a ~/.agentvela symlink whose target is missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dangling-home-" });
        const home = `${root}/home`;
        const target = `${root}/shared/t3`;
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.symlink(target, `${home}/.agentvela`);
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
      const stateDir = `${home}/.agentvela/ssh-launch/${yield* remoteStateKey(target)}`;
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
