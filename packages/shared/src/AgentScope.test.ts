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
  it.effect("completes stop uninterruptibly once and suppresses sigkill during teardown", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const calls: Array<{ unit: string; sigkill: boolean | undefined }> = [];
      let completed = false;
      const scope = {
        ...AgentScope.defaultValue(),
        stop: (unit: string, options?: { readonly sigkill?: boolean | undefined }) =>
          Effect.gen(function* () {
            calls.push({ unit, sigkill: options?.sigkill });
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            completed = true;
          }),
      };

      const stopper = createScopeStopper(scope, "t3code-a.scope");
      const first = yield* Effect.forkChild(stopper.stop(true));
      yield* Deferred.await(entered);
      const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(first));
      expect(completed).toBe(false);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(interruptFiber);
      expect(completed).toBe(true);
      yield* stopper.stop(false);
      expect(calls).toEqual([{ unit: "t3code-a.scope", sigkill: true }]);

      const teardownCalls: Array<boolean | undefined> = [];
      const teardownStopper = createScopeStopper(
        {
          ...AgentScope.defaultValue(),
          stop: (_unit, options) =>
            Effect.sync(() => {
              teardownCalls.push(options?.sigkill);
            }),
        },
        "t3code-b.scope",
      );
      yield* teardownStopper.beginTeardown;
      yield* teardownStopper.stop(true);
      expect(teardownCalls).toEqual([false]);
    }),
  );

  it.effect("retries after a failed stop call instead of caching the failure", () =>
    Effect.gen(function* () {
      let calls = 0;
      const scope = {
        ...AgentScope.defaultValue(),
        stop: () =>
          Effect.suspend(() => {
            calls += 1;
            return calls === 1 ? Effect.die(new Error("transient stop failure")) : Effect.void;
          }),
      };
      const stopper = createScopeStopper(scope, "t3code-retry.scope");
      const firstExit = yield* Effect.exit(stopper.stop(true));
      expect(firstExit._tag).toBe("Failure");
      yield* stopper.stop(true);
      expect(calls).toBe(2);
      yield* stopper.stop(true);
      expect(calls).toBe(2);
    }),
  );

  it.effect("preserves unexpected sigkill intent captured before beginTeardown runs", () =>
    Effect.gen(function* () {
      const calls: Array<{ sigkill: boolean | undefined; pid: number | undefined }> = [];
      const stopper = createScopeStopper(
        {
          ...AgentScope.defaultValue(),
          stop: (_unit, options) =>
            Effect.sync(() => {
              calls.push({ sigkill: options?.sigkill, pid: options?.pid });
            }),
        },
        "t3code-capture.scope",
      );
      const pending = stopper.stop(true, 123);
      yield* stopper.beginTeardown;
      yield* pending;
      expect(calls).toEqual([{ sigkill: true, pid: 123 }]);
    }),
  );
});
