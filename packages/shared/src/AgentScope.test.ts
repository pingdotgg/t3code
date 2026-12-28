// oxlint-disable effecttsgo/node-builtin-import -- runs the generated launch command with spawnSync to check its real quoting
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  AGENT_OOM_SCORE_ADJ,
  AgentScope,
  agentScopeCommand,
  agentScopeLauncherScript,
  createScopeStopper,
} from "./AgentScope.ts";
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
});

describe("createScopeStopper", () => {
  it.effect(
    "finishes one stop despite interruption and keeps Pipeline's own SIGKILL out of it",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const calls: Array<boolean | undefined> = [];
        const scope = {
          ...AgentScope.defaultValue(),
          stop: (_unit: string, options?: { readonly sigkill?: boolean | undefined }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              calls.push(options?.sigkill);
            }),
        };

        const exited = createScopeStopper(scope, "t3code-a.scope");
        const onExit = exited.stop(true);
        exited.beginTeardown();
        const observer = yield* Effect.forkChild(onExit);
        yield* Deferred.await(entered);
        const closing = yield* Effect.forkChild(Fiber.interrupt(observer));
        yield* Deferred.succeed(release, undefined);
        yield* exited.stop();
        yield* Fiber.join(closing);
        expect(calls).toEqual([true]);

        const closed = createScopeStopper(scope, "t3code-b.scope");
        closed.beginTeardown();
        yield* closed.stop(true);
        expect(calls).toEqual([true, false]);
      }),
  );
});
