import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

describe("AcpSessionRuntime process scope", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reports an agent's SIGKILL to its scope, but not the one that closes the session",
    () =>
      Effect.gen(function* () {
        const open = Effect.fnUntraced(function* (script: string) {
          const stopped = yield* Deferred.make<boolean | undefined>();
          const scope = yield* Scope.make();
          yield* AcpSessionRuntime.make({
            cwd: process.cwd(),
            clientInfo: { name: "t3-test", version: "0.0.0" },
            spawn: { command: "/bin/sh", args: ["-c", script], shell: false },
          }).pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.provideService(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(8)),
            ),
            Effect.provideService(AgentScope, {
              ...AgentScope.defaultValue(),
              wrap: ({ command, args }) =>
                Effect.succeed({ command, args, unit: "t3code-acp.scope" }),
              stop: (_unit, options) =>
                Deferred.succeed(stopped, options?.sigkill).pipe(Effect.asVoid),
            }),
          );
          return { stopped: Deferred.await(stopped), close: Scope.close(scope, Exit.void) };
        });

        const killed = yield* open("kill -KILL $$");
        expect(yield* killed.stopped).toBe(true);
        yield* killed.close;

        const closed = yield* open("exec sleep 60");
        yield* closed.close;
        expect(yield* closed.stopped).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "ends a Windows job while the agent runs, before a tree kill can reach what left the job",
    () =>
      Effect.gen(function* () {
        const running = new Set<number>();
        const endedByJob: Array<number> = [];
        yield* AcpSessionRuntime.make({
          cwd: process.cwd(),
          clientInfo: { name: "t3-test", version: "0.0.0" },
          spawn: { command: "/bin/sh", args: ["-c", "exec sleep 60"], shell: false },
        }).pipe(
          Effect.provideService(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(8)),
          ),
          Effect.provideService(AgentScope, {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }) => Effect.succeed({ command, args, unit: "t3code-acp.job" }),
            hold: (_unit, pid) => Effect.sync(() => running.add(pid)),
            windowsJobPids: () => [...running],
            stop: () =>
              Effect.sync(() => {
                for (const pid of running) {
                  // Throws once the agent has been killed.
                  process.kill(pid, "SIGKILL");
                  endedByJob.push(pid);
                }
              }),
          }),
          Effect.scoped,
        );
        expect(endedByJob).toEqual([...running]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
