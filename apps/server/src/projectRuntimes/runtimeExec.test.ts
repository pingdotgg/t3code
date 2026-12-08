// @effect-diagnostics nodeBuiltinImport:off - The stop test needs the launched process's marker while it still runs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ProjectRuntimeConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ProcessRunner, layer as processRunnerLayer } from "../processRunner.ts";
import {
  buildRuntimeExec,
  buildRuntimeStopCommand,
  isRuntimeCwdMissing,
  isRuntimeFailureExit,
  makeRuntimeMarkerParser,
  runtimeEnvironment,
  stopInsideRuntime,
  type RuntimeProcessMarker,
  type RuntimeStopMode,
} from "./runtimeExec.ts";

const runtimeWith = (
  exec: Partial<ProjectRuntimeConfig["exec"]> = {},
  rest: Partial<ProjectRuntimeConfig> = {},
): ProjectRuntimeConfig => ({
  displayName: "Test runtime",
  status: { args: ["true"], runningPattern: "running" },
  start: { args: ["true"] },
  exec: { args: ["env"], ...exec },
  ...rest,
});

const layer = processRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer));

const MARKER_LINE = /^T3_RUNTIME_PROCESS pid=(\d+) pgid=(\d+) exec=([0-9a-f-]{36})$/m;

it("keeps env values off argv in inner non-TTY mode", () => {
  const command = buildRuntimeExec({
    runtime: runtimeWith(),
    projectRoot: "/work/app",
    command: "agent",
    args: ["--flag"],
    env: { CLAUDE_TOKEN: "s3cret-value" },
    tty: false,
  });
  assert.equal(command.stdinPreamble, "CLAUDE_TOKEN=s3cret-value\n\n");
  assert.isFalse(command.args.some((arg) => arg.includes("s3cret-value")));
});

it("keeps env values off argv in every exec mode, TTY or not", () => {
  const env = { RUNTIME_TOKEN: "rt-s3cret", PASSED_KEY: "pass-s3cret" };
  const values = Object.values(env);
  for (const flagMode of [false, true]) {
    for (const tty of [false, true]) {
      const command = buildRuntimeExec({
        runtime: runtimeWith(flagMode ? { args: ["rt", "exec"], env: { flag: "-e" } } : {}),
        projectRoot: "/work/app",
        command: "agent",
        args: [],
        env,
        tty,
      });
      const label = `flag=${flagMode} tty=${tty}`;
      const argv = [command.command, ...command.args];
      assert.isFalse(
        argv.some((arg) => values.some((value) => arg.includes(value))),
        label,
      );
      const preamble = command.stdinPreamble ?? command.ttyEnvPreamble;
      if (flagMode) {
        assert.deepEqual(command.args.slice(1, 5), ["-e", "RUNTIME_TOKEN", "-e", "PASSED_KEY"]);
        assert.deepEqual(command.clientEnv, env, label);
        assert.isUndefined(preamble, label);
      } else {
        assert.equal(preamble, "RUNTIME_TOKEN=rt-s3cret\nPASSED_KEY=pass-s3cret\n\n", label);
        assert.isDefined(tty ? command.ttyEnvPreamble : command.stdinPreamble, label);
        assert.isUndefined(command.clientEnv, label);
      }
    }
  }
});

it("refuses a flag for exec clients that can't take a variable by name alone", () => {
  for (const client of ["dev", "/usr/local/bin/devcontainer"]) {
    assert.throws(
      () =>
        buildRuntimeExec({
          runtime: runtimeWith({ args: [client, "exec"], env: { flag: "--remote-env" } }),
          projectRoot: "/work/app",
          command: "agent",
          args: [],
          env: { TOKEN: "s3cret" },
          tty: false,
        }),
      "can't take a variable by name alone",
    );
  }
  const nothingToSend = buildRuntimeExec({
    runtime: runtimeWith({ args: ["devcontainer", "exec"], env: { flag: "--remote-env" } }),
    projectRoot: "/work/app",
    command: "agent",
    args: [],
    env: {},
    tty: false,
  });
  assert.equal(nothingToSend.command, "devcontainer");
});

it("filters and layers runtime environment", () => {
  const env = runtimeEnvironment({
    hostEnv: {
      HOME: "/home/host",
      PATH: "/usr/bin",
      USER: "host",
      TMPDIR: "/tmp",
      CLAUDE_HOST: "kept",
      T3CODE_HOST: "kept",
      MCP_HOST: "kept",
      CLAUDE_CODE_OAUTH_TOKEN: "token",
      CLAUDE_CODE_SHELL_PREFIX: "/host/bin/wrapper",
      CLAUDE_CONFIG_DIR: "/home/host/.claude",
      CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host.sock",
      T3CODE_HOME: "/home/host/.t3",
      T3CODE_TRACE_FILE: "/home/host/.t3/trace.ndjson",
      UNLISTED: "dropped",
      LISTED: "passthrough",
    },
    instanceEnvironment: [
      { name: "FROM_INSTANCE", value: "instance", sensitive: false },
      { name: "LAYERED", value: "instance", sensitive: false },
      { name: "PATH", value: "/instance/bin", sensitive: false },
    ],
    runtime: runtimeWith(
      {},
      {
        envPassthrough: ["LISTED", "HOME", "T3CODE_TRACE_FILE"],
        env: { LAYERED: "runtime", EXPLICIT: "runtime", USER: "runtime" },
      },
    ),
    explicit: { EXPLICIT: "explicit", TMPDIR: "/explicit" },
  });
  assert.deepEqual(env, {
    CLAUDE_HOST: "kept",
    T3CODE_HOST: "kept",
    MCP_HOST: "kept",
    CLAUDE_CODE_OAUTH_TOKEN: "token",
    T3CODE_TRACE_FILE: "/home/host/.t3/trace.ndjson",
    LISTED: "passthrough",
    FROM_INSTANCE: "instance",
    LAYERED: "runtime",
    EXPLICIT: "explicit",
  });
});

it("builds each exec mode", () => {
  const pathMap = [{ hostPath: "/host/app", runtimePath: "/rt/app" }];
  const base = { projectRoot: "/host/app", command: "agent", args: [], tty: false };
  const argsCwd = buildRuntimeExec({
    ...base,
    runtime: runtimeWith({ args: ["rt", "--cwd", "{cwd}", "--"], cwd: "args" }, { pathMap }),
    cwd: "/host/app/src",
    env: {},
  });
  assert.deepEqual(argsCwd.args.slice(0, 2), ["--cwd", "/rt/app/src"]);
  assert.isFalse(argsCwd.args.join(" ").includes("cd --"));

  const flag = buildRuntimeExec({
    ...base,
    runtime: runtimeWith({ args: ["rt", "exec", "--"], env: { flag: "--env" } }),
    env: { A: "flag-secret" },
  });
  assert.deepEqual(flag.args.slice(0, 4), ["exec", "--env", "A", "--"]);
  assert.deepEqual(flag.clientEnv, { A: "flag-secret" });
  assert.isUndefined(flag.stdinPreamble);
  assert.isUndefined(flag.ttyEnvPreamble);

  const flagWithoutSeparator = buildRuntimeExec({
    ...base,
    runtime: runtimeWith({ args: ["rt", "exec"], env: { flag: "--env" } }),
    env: { A: "flag-secret" },
  });
  assert.deepEqual(flagWithoutSeparator.args.slice(0, 3), ["exec", "--env", "A"]);

  const ttyFallback = buildRuntimeExec({
    ...base,
    runtime: runtimeWith({ args: ["rt", "plain"] }),
    env: { A: "tty-secret" },
    tty: true,
  });
  assert.equal(ttyFallback.args[0], "plain");
  assert.isUndefined(ttyFallback.stdinPreamble);
  assert.isUndefined(ttyFallback.clientEnv);
  assert.equal(ttyFallback.ttyEnvPreamble, "A=tty-secret\n\n");
  assert.isFalse(ttyFallback.args.some((arg) => arg.includes("tty-secret")));

  const ttyArgs = buildRuntimeExec({
    ...base,
    runtime: runtimeWith({ args: ["rt", "plain"], ttyArgs: ["rt", "-t"] }),
    env: {},
    tty: true,
  });
  assert.equal(ttyArgs.args[0], "-t");
});

const EXEC_ID = "6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f";
const EXEC_ENTRY = `T3_RUNTIME_EXEC=${EXEC_ID}`;

it("parses the process marker without eating real output", () => {
  const marker = { pid: 12, pgid: 12, execId: EXEC_ID };
  for (const lineEnd of ["\n", "\r\n"]) {
    const parser = makeRuntimeMarkerParser();
    const first = parser.push(`T3_RUNTIME_PROCESS pid=12 pgid=12 exec=${EXEC_ID}${lineEnd}hello`);
    assert.deepEqual(first, { output: "hello", marker });
    assert.deepEqual(parser.push(" world"), { output: " world" });
  }

  const split = makeRuntimeMarkerParser();
  assert.deepEqual(split.push("T3_RUNTIME_PRO"), { output: "" });
  assert.deepEqual(split.push("CESS pid=12 pg"), { output: "" });
  assert.deepEqual(split.push(`id=12 exec=${EXEC_ID}\nrest`), { output: "rest", marker });

  const plain = makeRuntimeMarkerParser();
  assert.deepEqual(plain.push("warning: something\nmore"), { output: "warning: something\nmore" });
  assert.deepEqual(plain.push("T3_RUNTIME_PROCESS pid=1 pgid=1\n"), {
    output: "T3_RUNTIME_PROCESS pid=1 pgid=1\n",
  });

  const early = makeRuntimeMarkerParser();
  assert.deepEqual(early.push("hi"), { output: "hi" });

  const badId = makeRuntimeMarkerParser();
  assert.isUndefined(badId.push("T3_RUNTIME_PROCESS pid=1 pgid=1 exec=$(reboot)\n").marker);
});

it("finds the marker after an exec client's own warnings and keeps them", () => {
  const marker = { pid: 12, pgid: 12, execId: EXEC_ID };
  const warning = "WARN[0000] /app/compose.yaml: the attribute `version` is obsolete\n";
  const parser = makeRuntimeMarkerParser();
  assert.deepEqual(parser.push(warning), { output: warning });
  assert.isFalse(parser.decided());
  assert.deepEqual(parser.push(`T3_RUNTIME_PROCESS pid=12 pgid=12 exec=${EXEC_ID}\nagent`), {
    output: "agent",
    marker,
  });
  assert.isTrue(parser.decided());
});

it("decides there is no marker once the leading lines run out", () => {
  const parser = makeRuntimeMarkerParser();
  const lines = Array.from({ length: 20 }, (_, index) => `warning ${index}\n`).join("");
  assert.deepEqual(parser.push(lines), { output: lines });
  assert.isTrue(parser.decided());
  const late = `T3_RUNTIME_PROCESS pid=12 pgid=12 exec=${EXEC_ID}\n`;
  assert.deepEqual(parser.push(late), { output: late });

  const long = makeRuntimeMarkerParser();
  long.push("x".repeat(8 * 1024));
  assert.isTrue(long.decided());
});

it("names exec placeholders exec cannot fill instead of calling them unknown", () => {
  for (const placeholder of ["{threadId}", "{runtimeId}", "{hostPath}"]) {
    assert.throws(
      () =>
        buildRuntimeExec({
          runtime: runtimeWith({ args: ["docker", "exec", placeholder] }),
          projectRoot: "/work/app",
          command: "agent",
          args: [],
          env: {},
          tty: false,
        }),
      `Test runtime: exec args can't use ${placeholder}. Exec args can use only {projectRoot}, {cwd}, and {name}.`,
    );
  }
});

it.effect(
  "fails stopping with a runtime error when exec args use a placeholder it can't fill",
  () =>
    Effect.gen(function* () {
      const error = yield* stopInsideRuntime({
        runtime: runtimeWith({ args: ["docker", "exec", "{threadId}"] }),
        projectRoot: "/work/app",
        marker: { pid: 12, pgid: 12, execId: EXEC_ID },
      }).pipe(Effect.flip);
      assert.equal(error._tag, "RuntimeExecFailedError");
      assert.include(error.message, "{threadId}");
    }).pipe(Effect.provide(layer)),
);

it("gives each launch its own exec id, exported after the forwarded environment", () => {
  const ids = [0, 1].map(() => {
    const script = buildRuntimeExec({
      runtime: runtimeWith(),
      projectRoot: "/work/app",
      command: "agent",
      args: [],
      env: { T3_RUNTIME_EXEC: "forwarded" },
      tty: true,
    }).args.find((arg) => arg.includes("T3_RUNTIME_PROCESS"))!;
    const printed = / exec=([0-9a-f-]{36})"/.exec(script)?.[1];
    const exported = /^export T3_RUNTIME_EXEC=([0-9a-f-]{36})$/m.exec(script)?.[1];
    assert.isDefined(printed);
    assert.equal(exported, printed);
    assert.isAbove(script.indexOf("export T3_RUNTIME_EXEC="), script.indexOf('export "$t3line"'));
    return printed;
  });
  assert.notEqual(ids[0], ids[1]);
});

const procStat = (pid: number, comm: string, pgid: number, sid: number, state = "S") =>
  `${pid} (${comm}) ${state} 1 ${pgid} ${sid} 0 -1 4194560\n`;

const initStat = (pgid: number, sid = pgid) => procStat(1, "dev init", pgid, sid);

// Runs the stop script with `kill` and `ps` stubbed, and /proc replaced by a fake directory.
// An `environs` entry of null is a directory, so reading it fails even as root.
const stopSignalSent = (input: {
  readonly marker: Pick<RuntimeProcessMarker, "pid" | "pgid">;
  readonly signal?: "TERM" | "KILL";
  readonly protectedGroups?: ReadonlyArray<number>;
  readonly mode?: RuntimeStopMode;
  readonly pid1Stat?: string | undefined;
  readonly psPgid?: string;
  readonly processes?: ReadonlyArray<string>;
  readonly selfInSession?: number;
  readonly selfEnviron?: string;
  readonly environs?: Readonly<Record<number, string | null>>;
}) => {
  const script = buildRuntimeStopCommand(
    runtimeWith(),
    "/work/app",
    { ...input.marker, execId: EXEC_ID },
    input.signal ?? "TERM",
    input.protectedGroups,
    input.mode,
  ).args.at(-1)!;
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-runtime-stop-"));
  const stubs = [
    'kill() { echo "kill $*"; }',
    `ps() { ${input.psPgid === undefined ? ":" : `echo '${input.psPgid}'`}; }`,
    ...(input.selfInSession === undefined
      ? []
      : [`mkdir "${dir}/$$" && echo "$$ (sh) S 1 $$ ${input.selfInSession} 0" > "${dir}/$$/stat"`]),
    ...(input.selfEnviron === undefined
      ? []
      : [`printf '%s\\000' '${input.selfEnviron}' > "${dir}/$$/environ"`]),
  ].join("\n");
  const writeStat = (stat: string) => {
    const pidDir = NodePath.join(dir, stat.split(" ")[0]!);
    NodeFS.mkdirSync(pidDir);
    NodeFS.writeFileSync(NodePath.join(pidDir, "stat"), stat);
  };
  try {
    if (input.pid1Stat !== undefined) writeStat(input.pid1Stat);
    for (const stat of input.processes ?? []) writeStat(stat);
    for (const [pid, environ] of Object.entries(input.environs ?? {})) {
      const path = NodePath.join(dir, pid, "environ");
      if (environ === null) NodeFS.mkdirSync(path);
      else NodeFS.writeFileSync(path, environ);
    }
    return NodeChildProcess.execFileSync(
      "sh",
      ["-c", `${stubs}\n${script.replaceAll("/proc/", `${dir}/`)}`],
      { encoding: "utf8" },
    ).trim();
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

// dev's tracker (7) leads the group and the session; the command (42) runs in its group, and a
// job (50) sits in its own group in the same session.
const execSession = [
  procStat(7, "sh", 7, 7),
  procStat(42, "node", 7, 7),
  procStat(50, "sleep", 50, 7),
  procStat(60, "elsewhere", 60, 60),
  procStat(70, "gone", 70, 7, "Z"),
];
const execMarker = { pid: 42, pgid: 7 };

it("signals the marker's process group even when the pid does not lead it", () => {
  const marker = { pid: 42, pgid: 7 };
  assert.equal(stopSignalSent({ marker, pid1Stat: initStat(1) }), "kill -s TERM -- -7");
  assert.equal(
    stopSignalSent({ marker, signal: "KILL", pid1Stat: initStat(1) }),
    "kill -s KILL -- -7",
  );
  assert.equal(stopSignalSent({ marker, psPgid: "    1" }), "kill -s TERM -- -7");
  assert.equal(
    stopSignalSent({ marker: { pid: 42, pgid: 42 }, pid1Stat: initStat(1) }),
    "kill -s TERM -- -42",
  );
});

it("signals only the pid when the group is unsafe", () => {
  const pidOnly = "kill -s TERM -- 42";
  for (const pgid of [0, 1]) {
    assert.equal(stopSignalSent({ marker: { pid: 42, pgid }, pid1Stat: initStat(9) }), pidOnly);
  }
  const marker = { pid: 42, pgid: 7 };
  assert.equal(stopSignalSent({ marker, pid1Stat: initStat(7) }), pidOnly);
  assert.equal(stopSignalSent({ marker, psPgid: "7" }), pidOnly);
  assert.equal(stopSignalSent({ marker }), pidOnly);
  assert.equal(stopSignalSent({ marker, protectedGroups: [3, 7], pid1Stat: initStat(1) }), pidOnly);
});

it("signals every live process in the exec's session, TERM then KILL", () => {
  for (const signal of ["TERM", "KILL"] as const) {
    assert.deepEqual(
      stopSignalSent({
        marker: execMarker,
        signal,
        pid1Stat: initStat(1),
        processes: execSession,
      }).split("\n"),
      [
        `kill -s ${signal} -- -7`,
        `kill -s ${signal} 42`,
        `kill -s ${signal} 50`,
        `kill -s ${signal} 7`,
      ],
    );
  }
});

it("hangs up only the session's other groups in terminal mode", () => {
  const terminal = (signal: "TERM" | "KILL") =>
    stopSignalSent({
      marker: execMarker,
      signal,
      mode: "terminal",
      pid1Stat: initStat(1),
      processes: execSession,
    }).split("\n");
  assert.deepEqual(terminal("TERM"), ["kill -s TERM -- -7", "kill -s HUP 50"]);
  assert.deepEqual(terminal("KILL"), ["kill -s KILL -- -7"]);
});

it("sweeps the session only when every guard holds", () => {
  const swept = ["kill -s TERM -- -7", "kill -s TERM 42", "kill -s TERM 50", "kill -s TERM 7"];
  const terminalSwept = ["kill -s TERM -- -7", "kill -s HUP 50"];
  for (const mode of ["session", "terminal"] as const) {
    const sent = (input: Partial<Parameters<typeof stopSignalSent>[0]>) =>
      stopSignalSent({
        marker: execMarker,
        mode,
        pid1Stat: initStat(1),
        processes: execSession,
        ...input,
      }).split("\n");
    assert.deepEqual(sent({}), mode === "session" ? swept : terminalSwept);

    const groupOnly = ["kill -s TERM -- -7"];
    const otherSession = [
      procStat(7, "sh", 7, 5),
      procStat(42, "node", 7, 5),
      procStat(50, "sleep", 50, 5),
    ];
    assert.deepEqual(sent({ processes: otherSession }), groupOnly);
    assert.deepEqual(sent({ pid1Stat: initStat(1, 7) }), groupOnly);
    assert.deepEqual(sent({ pid1Stat: undefined, psPgid: "1" }), groupOnly);
    assert.deepEqual(sent({ protectedGroups: [7] }), ["kill -s TERM -- 42"]);
    const initSession = [procStat(42, "node", 1, 1), procStat(50, "sleep", 50, 1)];
    for (const pgid of [0, 1]) {
      assert.deepEqual(
        sent({ marker: { pid: 42, pgid }, pid1Stat: initStat(9, 9), processes: initSession }),
        ["kill -s TERM -- 42"],
      );
    }
  }
});

// 90 left the session (a `detached: true` child calls setsid) but still carries the exec id.
const detachedFromSession = {
  processes: [...execSession, procStat(90, "detached", 90, 90)],
  environs: { 90: `PATH=/bin\0${EXEC_ENTRY}\0HOME=/root\0`, 60: "PATH=/bin\0" },
};

it("signals processes carrying the exec id outside the session, TERM then KILL", () => {
  for (const signal of ["TERM", "KILL"] as const) {
    assert.deepEqual(
      stopSignalSent({
        marker: execMarker,
        signal,
        pid1Stat: initStat(1),
        ...detachedFromSession,
      }).split("\n"),
      [
        `kill -s ${signal} -- -7`,
        `kill -s ${signal} 42`,
        `kill -s ${signal} 50`,
        `kill -s ${signal} 7`,
        `kill -s ${signal} 90`,
      ],
    );
  }
});

it("matches only the whole exec id entry, from a readable environ of a live process", () => {
  assert.deepEqual(
    stopSignalSent({
      marker: execMarker,
      pid1Stat: initStat(1),
      processes: [
        procStat(90, "detached", 90, 90),
        procStat(91, "longer", 91, 91),
        procStat(92, "prefixed", 92, 92),
        procStat(93, "unreadable", 93, 93),
        procStat(94, "gone", 94, 94, "Z"),
      ],
      environs: {
        1: `${EXEC_ENTRY}\0`,
        90: `${EXEC_ENTRY}\0`,
        91: `${EXEC_ENTRY}x\0`,
        92: `X_${EXEC_ENTRY}\0`,
        93: null,
        94: `${EXEC_ENTRY}\0`,
      },
      selfInSession: 99,
      selfEnviron: EXEC_ENTRY,
    }).split("\n"),
    ["kill -s TERM -- -7", "kill -s TERM 90"],
  );
});

it("hangs up processes carrying the exec id outside the group in terminal mode", () => {
  const terminal = (signal: "TERM" | "KILL") =>
    stopSignalSent({
      marker: execMarker,
      signal,
      mode: "terminal",
      pid1Stat: initStat(1),
      ...detachedFromSession,
    }).split("\n");
  assert.deepEqual(terminal("TERM"), ["kill -s TERM -- -7", "kill -s HUP 50", "kill -s HUP 90"]);
  assert.deepEqual(terminal("KILL"), ["kill -s KILL -- -7"]);
});

it("reads the session after the last paren of comm and never signals itself", () => {
  assert.deepEqual(
    stopSignalSent({
      marker: execMarker,
      pid1Stat: initStat(1),
      processes: [
        procStat(80, "a) b (c", 80, 7),
        // A naive parse would read this comm's fake fields as session 7.
        procStat(81, ") S 1 7 7 (", 81, 81),
      ],
      selfInSession: 7,
    }).split("\n"),
    ["kill -s TERM -- -7", "kill -s TERM 80"],
  );
});

it("treats only the configured failure exit code as a runtime failure", () => {
  assert.isTrue(isRuntimeFailureExit(runtimeWith({ failureExitCode: 125 }), 125));
  assert.isFalse(isRuntimeFailureExit(runtimeWith({ failureExitCode: 125 }), 1));
  assert.isFalse(isRuntimeFailureExit(runtimeWith({ failureExitCode: 125 }), null));
  assert.isFalse(isRuntimeFailureExit(runtimeWith(), 125));
});

const runThroughRuntime = (input: {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly stdinAfterPreamble?: string;
}) =>
  Effect.gen(function* () {
    const runner = yield* ProcessRunner;
    const exec = buildRuntimeExec({
      runtime: runtimeWith(),
      projectRoot: "/",
      command: input.command,
      args: input.args ?? [],
      env: input.env ?? {},
      tty: false,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    });
    return yield* runner.run({
      command: exec.command,
      args: exec.args,
      stdin: `${exec.stdinPreamble ?? ""}${input.stdinAfterPreamble ?? ""}`,
      timeoutBehavior: "timedOutResult",
    });
  });

it.live("delivers preamble env and later stdin, with the marker on stderr only", () =>
  Effect.gen(function* () {
    const envRun = yield* runThroughRuntime({
      command: "sh",
      args: ["-c", 'printf "%s" "$T3CODE_ROUND"'],
      env: { T3CODE_ROUND: "trip=value" },
    });
    assert.equal(envRun.stdout, "trip=value");
    assert.match(envRun.stderr, MARKER_LINE);
    assert.notInclude(envRun.stdout, "T3_RUNTIME_PROCESS");

    const stdinRun = yield* runThroughRuntime({
      command: "cat",
      env: { T3CODE_ROUND: "x" },
      stdinAfterPreamble: "payload\nsecond line\n",
    });
    assert.equal(stdinRun.stdout, "payload\nsecond line\n");
  }).pipe(Effect.provide(layer)),
);

it.live("a terminal launch without a terminal stops before asking for its environment", () =>
  Effect.gen(function* () {
    const runner = yield* ProcessRunner;
    const exec = buildRuntimeExec({
      runtime: runtimeWith(),
      projectRoot: "/",
      command: "sh",
      args: ["-c", 'printf "ran:%s" "$T3CODE_ROUND"'],
      env: { T3CODE_ROUND: "pipe-s3cret" },
      tty: true,
    });
    const result = yield* runner.run({
      command: exec.command,
      args: exec.args,
      stdin: exec.ttyEnvPreamble ?? "",
      timeoutBehavior: "timedOutResult",
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.include(result.stderr, "couldn't turn off echo");
    assert.notInclude(result.stderr, "T3_RUNTIME_ENV_READY");
  }).pipe(Effect.provide(layer)),
);

it.live("applies the cwd and reports a missing one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-exec-" });
    const real = yield* fs.realPath(dir);

    const here = yield* runThroughRuntime({ command: "pwd", cwd: real });
    assert.equal(here.stdout.trim(), real);

    const missing = yield* runThroughRuntime({ command: "pwd", cwd: path.join(real, "nope") });
    assert.equal(missing.code, 1);
    assert.isTrue(isRuntimeCwdMissing(missing.stderr));
    assert.equal(missing.stdout, "");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const IGNORE_TERM = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
// The child holds the same stdout and stderr, so the launch only closes once it is gone too.
const TERM_IGNORING_PARENT = `${IGNORE_TERM} require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(
  `${IGNORE_TERM} process.stdout.write("ready\\n");`,
)}], { stdio: "inherit" });`;

// Mirrors dev's session tracker: a group leader that runs the command as a child, not via exec.
const TRACKER_SCRIPT = 'trap : INT QUIT; "$@"; rc=$?; exit $rc';

const REPORTED_PID = /^(\w+)=(\d+)$/gm;

const launchInRuntime = (input: {
  readonly underTracker: boolean;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly readyWhen: (stdout: string) => boolean;
}) =>
  Effect.gen(function* () {
    const exec = buildRuntimeExec({
      runtime: runtimeWith(),
      projectRoot: "/",
      command: input.command,
      args: input.args,
      env: {},
      tty: false,
    });
    const [command, args] = input.underTracker
      ? ["sh", ["-c", TRACKER_SCRIPT, "tracker", exec.command, ...exec.args]]
      : [exec.command, exec.args];
    const child = NodeChildProcess.spawn(command, [...args], {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const reported = new Map<string, number>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const pid of [child.pid, ...reported.values()]) {
          for (const target of pid === undefined ? [] : [-pid, pid]) {
            try {
              process.kill(target, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
        }
      }),
    );
    child.stdin.end(exec.stdinPreamble ?? "");
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("close", (code, signal) => resolve({ code, signal })),
    );
    let stdout = "";
    const ready = new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        for (const [, name, pid] of stdout.matchAll(REPORTED_PID)) reported.set(name!, Number(pid));
        if (input.readyWhen(stdout)) resolve();
      });
    });
    const marker = new Promise<RuntimeProcessMarker>((resolve) => {
      let seen = "";
      child.stderr.on("data", (chunk: Buffer) => {
        seen += chunk.toString();
        const match = MARKER_LINE.exec(seen);
        if (match !== null) {
          resolve({ pid: Number(match[1]), pgid: Number(match[2]), execId: match[3]! });
        }
      });
    });
    yield* Effect.promise(() => ready);
    return {
      marker: yield* Effect.promise(() => marker),
      closed: Effect.promise(() => closed).pipe(Effect.timeout("5 seconds")),
      leaderPid: child.pid,
      reported,
      stdout: () => stdout,
    };
  });

it.live("escalates to KILL for a group that ignores TERM, as group leader or not", () =>
  Effect.gen(function* () {
    for (const underTracker of [false, true]) {
      const { marker, closed, leaderPid } = yield* launchInRuntime({
        underTracker,
        command: process.execPath,
        args: ["-e", TERM_IGNORING_PARENT],
        readyWhen: (stdout) => stdout.includes("ready"),
      });
      assert.equal(marker.pgid, leaderPid);
      assert.equal(marker.pid === marker.pgid, !underTracker);
      yield* stopInsideRuntime({
        runtime: runtimeWith(),
        projectRoot: "/",
        marker,
        graceSeconds: 0.2,
      });
      const { signal } = yield* closed;
      if (!underTracker) assert.equal(signal, "SIGKILL");
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

// Jobs get their own groups under `set -m`, in the tracker's session, like a login shell's jobs.
const launchJobsUnderTracker = (jobs: string, names: ReadonlyArray<string>) =>
  launchInRuntime({
    underTracker: true,
    command: "bash",
    args: ["-c", `set -m\n${jobs}\nwait`, "bash", process.execPath],
    readyWhen: (stdout) => names.every((name) => stdout.includes(`${name}=`)),
  });

const groupAndSession = (pid: number) => {
  const fields = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ");
  return { state: fields[0], pgid: Number(fields[2]), sid: Number(fields[3]) };
};

it.live("stops the exec's whole session, KILLing members in other groups that ignore TERM", () =>
  Effect.gen(function* () {
    const memberScript = `process.on("SIGTERM", () => process.stdout.write("term\\n")); setInterval(() => {}, 1000); process.stdout.write("member=" + process.pid + "\\n");`;
    const { marker, closed, reported, stdout } = yield* launchJobsUnderTracker(
      `"$1" -e '${memberScript}' &`,
      ["member"],
    );
    const member = reported.get("member") ?? 0;
    assert.deepInclude(groupAndSession(member), { pgid: member, sid: marker.pgid });
    yield* stopInsideRuntime({
      runtime: runtimeWith(),
      projectRoot: "/",
      marker,
      graceSeconds: 0.2,
    });
    yield* closed;
    assert.include(stdout(), "term\n");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("hangs up a terminal's background jobs, sparing nohup ones", () =>
  Effect.gen(function* () {
    const { marker, closed, reported } = yield* launchJobsUnderTracker(
      [
        `nohup sh -c 'echo "nohup=$$" >&3; exec sleep 9993 3>&-' 3>&1 >/dev/null 2>&1 &`,
        `sh -c 'echo "plain=$$"; exec sleep 9994' &`,
      ].join("\n"),
      ["nohup", "plain"],
    );
    yield* stopInsideRuntime({
      runtime: runtimeWith(),
      projectRoot: "/",
      marker,
      graceSeconds: 0.2,
      mode: "terminal",
    });
    const nohup = reported.get("nohup") ?? 0;
    assert.deepInclude(groupAndSession(nohup), { pgid: nohup, sid: marker.pgid });
    yield* closed;
    assert.notEqual(groupAndSession(nohup).state, "Z");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("KILLs a detached grandchild that left the session but kept the exec id", () =>
  Effect.gen(function* () {
    // The token lets a leak check find the grandchild after the run.
    const grandchild = `/* t3-exec-id-grandchild */ ${IGNORE_TERM} process.stdout.write("grandchild=" + process.pid + "\\n");`;
    const child = `setInterval(() => {}, 1000); require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { detached: true, stdio: "inherit" });`;
    const { marker, closed, reported } = yield* launchInRuntime({
      underTracker: true,
      command: process.execPath,
      args: ["-e", child],
      readyWhen: (stdout) => stdout.includes("grandchild="),
    });
    const pid = reported.get("grandchild") ?? 0;
    assert.deepInclude(groupAndSession(pid), { pgid: pid, sid: pid });
    yield* stopInsideRuntime({
      runtime: runtimeWith(),
      projectRoot: "/",
      marker,
      graceSeconds: 0.2,
    });
    yield* closed;
    assert.isFalse(NodeFS.existsSync(`/proc/${pid}`) && groupAndSession(pid).state !== "Z");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
