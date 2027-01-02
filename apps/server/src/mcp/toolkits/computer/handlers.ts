import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import { loadCaller } from "../../threadAccess.ts";
import { ComputerFrame, type ComputerInput, ComputerToolkit } from "./tools.ts";

type Input = typeof ComputerInput.Type;
const Reply = Schema.Union([ComputerFrame, Schema.Struct({ error: Schema.String })]);
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Mac window sharing ended or was unavailable. Ask the user before starting again.",
  });

const connect = Effect.fn("ComputerUse.connect")(function* (executable: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner
    .spawn(
      ChildProcess.make(executable, [], {
        stdin: { stream: "pipe", endOnDone: false },
        stdout: "pipe",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    )
    .pipe(Effect.mapError(unavailable));
  const read = yield* handle.stdout.pipe(
    Stream.pipeThroughChannel(Ndjson.decodeSchema(Reply)({ maxLineBytes: 16 * 1024 * 1024 })),
    Stream.toPull,
  );
  return {
    exited: handle.exitCode.pipe(Effect.ignore),
    request: Effect.fn("ComputerUse.request")(function* (input: Input, thread: string) {
      const command = input.action === "start" ? { ...input, thread } : input;
      yield* Stream.make(command).pipe(
        Stream.pipeThroughChannel(Ndjson.encode()),
        Stream.run(handle.stdin),
      );
      const [reply] = yield* read;
      return reply;
    }, Effect.mapError(unavailable)),
  };
});

interface Session {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerSessionId: string;
  readonly connection: Effect.Success<ReturnType<typeof connect>>;
  readonly close: Effect.Effect<void>;
  control: boolean;
}

export const layer = (executable: string) =>
  McpToolAccess.toLayer(
    ComputerToolkit,
    Effect.gen(function* () {
      const lifetime = yield* Effect.scope;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const lock = yield* Semaphore.make(1);
      let active: Session | undefined;

      const invoke = Effect.fn("ComputerUse.invoke")(function* (input: Input, runId: RunId | null) {
        const context = yield* loadCaller();
        const { caller, scope, threads } = context;
        const thread = scope.thread;
        if (
          !caller ||
          !thread ||
          thread.subagent ||
          callerLinkOrigin(context) ||
          runId === null ||
          caller.activeRunId !== runId ||
          !scope.capabilities.has("orchestration")
        ) {
          return yield* denied("Computer use requires an active local thread.");
        }
        const wantsInput =
          input.action === "start"
            ? input.control === true
            : input.action !== "screenshot" && input.action !== "stop";
        if (wantsInput && caller.interactionMode === "plan") {
          return yield* denied("Plan mode allows view-only sharing.");
        }
        if (input.action === "start") {
          if (active) return yield* denied("A window sharing session is already open.");
          const sessionScope = yield* Scope.fork(lifetime);
          const close = Scope.close(sessionScope, Exit.void);
          const connection = yield* connect(executable).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Scope.provide(sessionScope),
            Effect.onError(() => close),
          );
          const session: Session = {
            threadId: caller.id,
            runId,
            providerSessionId: thread.providerSessionId,
            connection,
            close,
            control: false,
          };
          active = session;
          yield* Scope.addFinalizer(
            sessionScope,
            Effect.sync(() => {
              if (active === session) active = undefined;
            }),
          );
          // A share lives across tool calls, never across turns or server shutdown.
          yield* threads
            .waitForThread({
              projectId: caller.projectId,
              threadId: caller.id,
              runId,
              untilRunEnds: true,
              timeoutMs: 15 * 60 * 1000,
            })
            .pipe(
              Effect.ignore,
              Effect.raceFirst(connection.exited),
              Effect.ensuring(close),
              Effect.forkIn(lifetime),
            );
        }
        const session = active;
        if (
          !session ||
          session.runId !== runId ||
          session.threadId !== caller.id ||
          session.providerSessionId !== thread.providerSessionId
        ) {
          return yield* denied("This turn has no shared Mac window.");
        }
        if (input.action === "stop") {
          yield* session.close;
          return { stopped: true as const };
        }
        if (input.action !== "start" && wantsInput && !session.control) {
          return yield* denied("The user allowed viewing only.");
        }
        const reply = yield* session.connection.request(input, caller.title).pipe(
          Effect.timeoutOrElse({
            duration: input.action === "start" ? "2 minutes" : "10 seconds",
            orElse: () => Effect.fail(unavailable()),
          }),
          Effect.onError(() => session.close),
        );
        if ("error" in reply) {
          if (input.action === "start") yield* session.close;
          return yield* denied(reply.error);
        }
        if (active !== session) return yield* denied("Window sharing ended.");
        if (input.action === "start") session.control = input.control === true && reply.control;
        return reply;
      });

      return {
        computer_use: McpToolAccess.actsAsCaller((input, runId) =>
          invoke(input, runId).pipe(
            lock.withPermitsIfAvailable(1),
            Effect.flatMap(
              Option.match({
                onSome: Effect.succeed,
                onNone: () => Effect.fail(denied("A computer use action is in progress.")),
              }),
            ),
          ),
        ),
      };
    }),
  );
