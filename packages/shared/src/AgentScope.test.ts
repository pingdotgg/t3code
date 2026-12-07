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

  it("retries scope creation while the user manager re-executes, then execs the agent", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-bus-"));
    try {
      const unit = "t3code-agent-0123abcd.scope";
      const calls = NodePath.join(directory, "calls");
      const placed = `[ -f '${calls}' ] && [ "$(wc -l < '${calls}')" -gt 2 ]`;
      const busctl = NodePath.join(directory, "busctl");
      NodeFS.writeFileSync(
        busctl,
        `#!/bin/sh\necho "$*" >> '${calls}'\n${placed} && exit 0\n` +
          "echo 'Call failed: Message recipient disconnected from message bus without replying' >&2\nexit 1\n",
        { mode: 0o700 },
      );
      // The launch reads its cgroup with cat from the server's PATH; this one shows the scope once
      // the manager answered. The agent's own PATH, replaced by provider settings, has no helpers.
      NodeFS.writeFileSync(
        NodePath.join(directory, "cat"),
        `#!/bin/sh\n${placed} && echo '0::/agents.slice/${unit}' || echo '0::/app.slice'\n`,
        { mode: 0o700 },
      );
      const env = { ...process.env, PATH: "/nonexistent" };
      const launch = (script: string) =>
        agentScopeCommand({
          command: "/bin/sh",
          args: ["-c", script],
          scope: {
            systemdRun: "/nonexistent/systemd-run",
            slice: "agents.slice",
            unit,
            runtimeDir: directory,
            options: [],
            bus: {
              busctl,
              properties: [["Slice", "s", "agents.slice"]],
              helperPath: `${directory}:${process.env.PATH}`,
            },
          },
        });

      const started = launch('echo "$$" "$PATH"');
      const child = NodeChildProcess.spawnSync(started.command, [...started.args], {
        encoding: "utf8",
        env,
      });
      expect(child.status).toBe(0);
      expect(child.stdout.trim()).toBe(`${child.pid} /nonexistent`);
      const attempts = NodeFS.readFileSync(calls, "utf8").trim().split("\n");
      expect(attempts).toHaveLength(3);
      expect(attempts[2]).toContain(
        `StartTransientUnit ssa(sv)a(sa(sv)) ${unit} fail 2 PIDs au 1 ${child.pid} Slice s agents.slice 0`,
      );

      // An agent's own exit is never mistaken for a refused scope.
      const failing = launch("exit 1");
      expect(NodeChildProcess.spawnSync(failing.command, [...failing.args], { env }).status).toBe(
        1,
      );
      expect(NodeFS.readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(4);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
