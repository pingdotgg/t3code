// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { AGENT_OOM_SCORE_ADJ, agentScopeCommand, agentScopeLauncherScript } from "./AgentScope.ts";
import * as HostProcess from "./HostProcess.ts";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("agentScopeCommand", () => {
  it("raises the OOM score and execs the command with its arguments in the same process", () => {
    const launch = agentScopeCommand({
      command: "/bin/sh",
      args: [
        "-c",
        'printf "%s\\n" "$$" "$(cat /proc/self/oom_score_adj)" "$@"',
        "agent",
        "a b",
        "$HOME",
      ],
    });
    const child = NodeChildProcess.spawnSync(launch.command, [...launch.args], {
      encoding: "utf8",
    });
    const [pid, score, ...args] = child.stdout.trimEnd().split("\n");
    expect(Number(pid)).toBe(child.pid);
    expect(Number(score)).toBe(AGENT_OOM_SCORE_ADJ);
    expect(args).toEqual(["a b", "$HOME"]);

    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-launcher-"));
    try {
      const launcher = NodePath.join(directory, "launch's");
      NodeFS.writeFileSync(launcher, agentScopeLauncherScript(launch), { mode: 0o700 });
      const launched = NodeChildProcess.spawnSync(launcher, ["--flag", "it's"], {
        encoding: "utf8",
      });
      const [launchedPid, launchedScore, ...launchedArgs] = launched.stdout.trimEnd().split("\n");
      expect(Number(launchedPid)).toBe(launched.pid);
      expect(Number(launchedScore)).toBe(AGENT_OOM_SCORE_ADJ);
      expect(launchedArgs).toEqual(["a b", "$HOME", "--flag", "it's"]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("waits for a re-executing user manager, then runs the command once in the same process", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-launcher-"));
    try {
      const calls = NodePath.join(directory, "calls");
      const systemdRun = NodePath.join(directory, "systemd-run");
      // Refuses its first two calls, then execs what follows "--" as systemd-run does.
      NodeFS.writeFileSync(
        systemdRun,
        [
          "#!/bin/sh",
          '[ "$1" != --version ] || exit 0',
          `echo "$*" >>${calls}`,
          `[ "$(wc -l <${calls})" -gt 2 ] || { echo refused >&2; exit 1; }`,
          'while [ "$1" != -- ]; do shift; done',
          "shift",
          'exec "$@"',
        ].join("\n"),
        { mode: 0o700 },
      );
      NodeFS.mkdirSync(NodePath.join(directory, "systemd"));
      NodeFS.writeFileSync(NodePath.join(directory, "sleep"), "#!/bin/sh\n", { mode: 0o700 });
      const launch = agentScopeCommand({
        command: "/bin/sh",
        args: ["-c", 'echo "$$"'],
        scope: {
          systemdRun,
          runtimeDir: directory,
          slice: "agents.slice",
          unit: "agent.scope",
          options: ["--property=Delegate=yes"],
        },
      });
      const child = NodeChildProcess.spawnSync(launch.command, [...launch.args], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
      });
      expect(child.status).toBe(0);
      expect(child.stdout).toBe(`${child.pid}\n`);
      const probe = `--user --scope --quiet --slice=agents.slice --collect -- ${systemdRun} --version`;
      expect(NodeFS.readFileSync(calls, "utf8").trimEnd().split("\n")).toEqual([
        probe,
        probe,
        probe,
        '--user --scope --quiet --slice=agents.slice --unit=agent.scope --property=Delegate=yes -- /bin/sh -c echo "$$"',
      ]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
