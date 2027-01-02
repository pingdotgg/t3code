import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import {
  type CursorRunReply,
  type CursorRunRequest,
  type CursorWorkerMessage,
  type CursorWorkerRequest,
  type CursorWorkerResponsePayload,
  type SerializedRunnerFailure,
  decodeWorkerFrame,
  encodeWorkerFrame,
  serializeRunResult,
  serializeWorkerError,
} from "./CursorAgentSdkWorkerProtocol.ts";
import * as CursorSdk from "./CursorSdk.ts";
import { CURSOR_QUESTION_UNANSWERED } from "./questions.ts";
import { runCursorTextGenerationInProcess } from "./textGeneration.ts";
import { CURSOR_STORE_HOME_ENV } from "./workerEnvironment.ts";

const CLOSE_GRACE = Duration.seconds(3);

function toRunnerFailure(method: string, cause: unknown): SerializedRunnerFailure {
  if (CursorAgentSdk.isCursorAgentSdkRunnerError(cause)) {
    return {
      method: cause.method,
      cause: serializeWorkerError(cause.cause),
    };
  }
  return {
    method,
    cause: serializeWorkerError(cause),
  };
}

function exitFailure(
  method: string,
  exit: Exit.Failure<unknown, unknown>,
): SerializedRunnerFailure {
  const squashed = Cause.squash(exit.cause);
  return toRunnerFailure(method, squashed);
}

/** Runs the Cursor SDK worker loop over Effect's `Stdio` service until `close` or stdin EOF. */
const runCursorSdkWorkerWithStdio = Effect.fn("CursorAgentSdkWorker.run")(function* (options?: {
  readonly shutdownSignal?: Deferred.Deferred<void>;
  readonly storeHome?: string | undefined;
}) {
  const stdio = yield* Stdio.Stdio;
  const cursorSdk = yield* CursorSdk.CursorSdk;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const workerScope = yield* Effect.scope;
  const shutdownSignal = options?.shutdownSignal ?? (yield* Deferred.make<void>());
  const outgoing = yield* Queue.unbounded<string, Cause.Done>();

  const writerFiber = yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(stdio.stdout()),
    Effect.ignoreCause,
    Effect.forkScoped,
  );

  const writeMessage = (message: CursorWorkerMessage): void => {
    Queue.offerUnsafe(outgoing, encodeWorkerFrame(message));
  };

  // One worker hosts every Cursor session; each session is keyed by its open request id.
  const sessions = new Map<number, CursorAgentSdk.CursorAgentSdkSession>();
  const openingSessionIds = new Set<number>();
  const pendingClosedSessionIds = new Set<number>();
  // Closing a fork that is still opening stops its copy and removes it.
  const openingForks = new Map<
    number,
    Fiber.Fiber<CursorAgentSdk.CursorAgentSdkSession, CursorAgentSdk.CursorAgentSdkRunnerError>
  >();
  // Other sessions keep the worker alive, so an abandoned generation must be interrupted here.
  const textGenerations = new Map<number, Fiber.Fiber<unknown, unknown>>();
  const activeRuns = new Map<
    number,
    { readonly sessionId: number; readonly run: CursorAgentSdk.CursorAgentSdkRun }
  >();
  const backgroundShellStops = new Map<string, () => void>();
  const goalAnswers = new Map<number, Deferred.Deferred<boolean>>();
  const startingSends = new Map<
    number,
    {
      readonly sessionId: number;
      readonly controller: AbortController;
      readonly promptConfirmed: Deferred.Deferred<void>;
    }
  >();
  // Keyed by send and approval, so an answer reaches only the run that asked.
  const pendingApprovals = new Map<string, Deferred.Deferred<CursorRunReply>>();
  let nextApprovalId = 0;
  const sessionIdByOptions = new WeakMap<object, number>();
  let shuttingDown = false;

  const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner((input) => {
    const boundSessionId = sessionIdByOptions.get(input.options);
    return (event) =>
      Effect.sync(() => {
        if (startingSends.size > 0 && event.payload.type === "run.cancel") {
          writeMessage({
            type: "protocolLog",
            providerSessionId: input.providerSessionId,
            ...(boundSessionId === undefined ? {} : { sessionId: boundSessionId }),
            event,
          });
        }
      });
  }, options?.storeHome);

  // Untraced: called from closeSession/close/shutdown handlers that already carry spans.
  // Uninterruptible: a worker shutdown waits for a close that is still cancelling its run.
  const closeSession = Effect.fnUntraced(function* (
    sessionId: number,
    discard = false,
  ): Effect.fn.Return<Exit.Exit<void, CursorAgentSdk.CursorAgentSdkRunnerError>> {
    const shellPrefix = `${sessionId}:`;
    for (const key of backgroundShellStops.keys()) {
      if (key.startsWith(shellPrefix)) backgroundShellStops.delete(key);
    }
    if (openingSessionIds.has(sessionId)) {
      pendingClosedSessionIds.add(sessionId);
    }
    const fork = openingForks.get(sessionId);
    if (fork !== undefined) {
      openingForks.delete(sessionId);
      // Waited for, so the worker does not exit before the copy is gone.
      yield* Fiber.interrupt(fork).pipe(
        Effect.andThen(Fiber.await(fork)),
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit) ? (exit.value.discard ?? exit.value.close) : Effect.void,
        ),
        Effect.timeoutOption(CLOSE_GRACE),
        Effect.ignore,
      );
      return Exit.void;
    }
    const current = sessions.get(sessionId);
    sessions.delete(sessionId);
    // Stop closes the session when the worker hasn't acknowledged the send yet.
    for (const start of startingSends.values()) {
      if (start.sessionId === sessionId) start.controller.abort();
    }
    // Closing the agent leaves the command its run started running, so the run is cancelled first.
    for (const [sendId, entry] of activeRuns.entries()) {
      if (entry.sessionId === sessionId) {
        activeRuns.delete(sendId);
        yield* entry.run.cancel.pipe(Effect.timeoutOption(CLOSE_GRACE), Effect.ignore);
      }
    }
    if (current === undefined) {
      return Exit.void;
    }
    const close = discard ? (current.discard ?? current.close) : current.close;
    const closeExit = yield* Effect.exit(close.pipe(Effect.timeoutOption(CLOSE_GRACE)));
    return Exit.isFailure(closeExit) ? closeExit : Exit.void;
  }, Effect.uninterruptible);

  // Untraced: shutdown helper invoked from close request or finalizer.
  const closeAllSessions = Effect.fnUntraced(function* () {
    const ids = Array.from(new Set([...sessions.keys(), ...openingSessionIds]));
    return yield* Effect.forEach(ids, (sessionId) => closeSession(sessionId), {
      concurrency: "unbounded",
    });
  });

  // Untraced: the open it wraps carries the span.
  const openSession = Effect.fnUntraced(function* (
    req: { readonly id: number; readonly forkFrom?: unknown },
    open: ReturnType<typeof runner.open>,
  ) {
    if (req.forkFrom === undefined) return yield* Effect.exit(open);
    const fiber = yield* Effect.forkIn(open, workerScope);
    openingForks.set(req.id, fiber);
    const exit = yield* Fiber.await(fiber);
    // closeSession took the fork over and discards it even if it finished first.
    return openingForks.delete(req.id) || Exit.isFailure(exit) ? exit : Exit.interrupt();
  });

  // Untraced: dispatches one decoded worker request; inner runner operations carry spans.
  const handleRequest = Effect.fnUntraced(function* (
    req: CursorWorkerRequest,
  ): Effect.fn.Return<void> {
    if (shuttingDown && req.type !== "close") {
      writeMessage({
        type: "response",
        id: req.id,
        ok: false,
        error: toRunnerFailure(req.type, new Error("Cursor SDK worker is shutting down.")),
      });
      return;
    }

    switch (req.type) {
      case "open": {
        openingSessionIds.add(req.id);
        sessionIdByOptions.set(req.options, req.id);
        const exit = yield* openSession(
          req,
          runner.open({
            operation: req.operation,
            ...(req.agentId === undefined ? {} : { agentId: req.agentId }),
            ...(req.storeCwd === undefined ? {} : { storeCwd: req.storeCwd }),
            ...(req.forkFrom === undefined ? {} : { forkFrom: req.forkFrom }),
            options: req.options,
            threadId: req.threadId,
            providerSessionId: req.providerSessionId,
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              openingSessionIds.delete(req.id);
            }),
          ),
        );
        if (Exit.isFailure(exit)) {
          pendingClosedSessionIds.delete(req.id);
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("open", exit),
          });
          return;
        }
        if (pendingClosedSessionIds.delete(req.id)) {
          yield* (exit.value.discard ?? exit.value.close).pipe(
            Effect.timeoutOption(CLOSE_GRACE),
            Effect.ignore,
          );
          const aborted = Object.assign(new Error("Cursor session was closed while opening."), {
            name: "AbortError",
          });
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: toRunnerFailure("open", aborted),
          });
          return;
        }
        sessions.set(req.id, exit.value);
        writeMessage({
          type: "response",
          id: req.id,
          ok: true,
          result: {
            agentId: exit.value.agentId,
            editsRequestContext: exit.value.editsRequestContext === true,
          },
        });
        return;
      }

      case "send": {
        const session = sessions.get(req.sessionId);
        if (session === undefined) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: toRunnerFailure("run.start", new Error("Cursor SDK session is not open.")),
          });
          return;
        }
        // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- A separate cancel request can stop startup while the send fiber still owes a response.
        const start = new AbortController();
        const promptConfirmed = yield* Deferred.make<void>();
        startingSends.set(req.id, {
          sessionId: req.sessionId,
          controller: start,
          promptConfirmed,
        });
        const askHost = (request: CursorRunRequest) =>
          Effect.suspend(() => {
            if (!sessions.has(req.sessionId) || start.signal.aborted) {
              return Effect.undefined;
            }
            const approvalId = ++nextApprovalId;
            const key = `${req.id}:${approvalId}`;
            const answer = Deferred.makeUnsafe<CursorRunReply>();
            pendingApprovals.set(key, answer);
            writeMessage({ type: "toolApproval", sendId: req.id, approvalId, request });
            return Deferred.await(answer).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() =>
                  writeMessage({ type: "withdrawToolApproval", sendId: req.id, approvalId }),
                ),
              ),
              Effect.ensuring(Effect.sync(() => pendingApprovals.delete(key))),
            );
          });
        const exit = yield* Effect.exit(
          session.send({
            message: req.message,
            startSignal: start.signal,
            ...(req.options === undefined ? {} : { options: req.options }),
            ...(req.summarize === undefined ? {} : { summarize: req.summarize }),
            ...(req.resume === undefined ? {} : { resume: req.resume }),
            ...(req.requestContext === undefined ? {} : { requestContext: req.requestContext }),
            onDelta: (update) =>
              Effect.sync(() => {
                if (sessions.has(req.sessionId) && !start.signal.aborted) {
                  writeMessage({ type: "delta", sendId: req.id, update });
                }
              }),
            ...(req.toolApproval === true
              ? {
                  onToolApproval: (request) =>
                    askHost(request).pipe(
                      Effect.map((reply) =>
                        reply === undefined || reply.kind === "question"
                          ? CursorAgentSdk.CURSOR_TOOL_APPROVAL_UNAVAILABLE
                          : reply,
                      ),
                    ),
                }
              : {}),
            ...(req.questions === true
              ? {
                  onQuestion: (request) =>
                    askHost(request).pipe(
                      Effect.map((reply) =>
                        reply?.kind === "question" ? reply : CURSOR_QUESTION_UNANSWERED,
                      ),
                    ),
                }
              : {}),
            onStartupPhase: (phase) =>
              Effect.sync(() => {
                if (startingSends.has(req.id) && !start.signal.aborted) {
                  writeMessage({ type: "startupPhase", sendId: req.id, phase });
                }
              }),
            ...(req.confirmPrompt === true
              ? {
                  onPromptReady: Effect.sync(() =>
                    writeMessage({ type: "promptReady", sendId: req.id }),
                  ).pipe(Effect.andThen(Deferred.await(promptConfirmed))),
                }
              : {}),
            ...(req.controlGoal === true
              ? {
                  onGoal: (goal, continuing) =>
                    Effect.suspend(() => {
                      const answer = Deferred.makeUnsafe<boolean>();
                      if (continuing) goalAnswers.set(req.id, answer);
                      writeMessage({ type: "goal", sendId: req.id, goal, continuing });
                      return continuing ? Deferred.await(answer) : Effect.succeed(false);
                    }),
                }
              : {}),
            ...(req.listenBackgroundShells === true
              ? {
                  onBackgroundShell: (event: CursorAgentSdk.CursorBackgroundShellEvent) =>
                    Effect.sync(() => {
                      if (event.type === "lost") return;
                      const key = `${req.sessionId}:${event.id}`;
                      if (event.type === "started") {
                        backgroundShellStops.set(key, event.stop);
                        writeMessage({
                          type: "backgroundShell",
                          sessionId: req.sessionId,
                          event: {
                            type: "started",
                            id: event.id,
                            pid: event.pid,
                            command: event.command,
                            toolCallId: event.toolCallId,
                          },
                        });
                        return;
                      }
                      backgroundShellStops.delete(key);
                      writeMessage({
                        type: "backgroundShell",
                        sessionId: req.sessionId,
                        event,
                      });
                    }),
                }
              : {}),
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => startingSends.delete(req.id))));
        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure(req.resume === true ? "run.resume" : "run.start", exit),
          });
          return;
        }
        const run = exit.value;
        // Session closed or cancel arrived while send was starting: stop the run immediately.
        if (!sessions.has(req.sessionId) || start.signal.aborted) {
          yield* run.cancel.pipe(Effect.timeoutOption(CLOSE_GRACE), Effect.ignore);
          const aborted = Object.assign(new Error("Cursor run was cancelled while starting."), {
            name: "AbortError",
          });
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: toRunnerFailure(req.resume === true ? "run.resume" : "run.start", aborted),
          });
          return;
        }
        activeRuns.set(req.id, { sessionId: req.sessionId, run });
        writeMessage({
          type: "response",
          id: req.id,
          ok: true,
          result: { runId: run.runId, agentId: run.agentId },
        });
        yield* Effect.exit(run.wait).pipe(
          Effect.tap((waitExit) =>
            Effect.sync(() => {
              activeRuns.delete(req.id);
              goalAnswers.delete(req.id);
              if (Exit.isFailure(waitExit)) {
                writeMessage({
                  type: "runDone",
                  sendId: req.id,
                  ok: false,
                  error: exitFailure("run.wait", waitExit),
                });
                return;
              }
              writeMessage({
                type: "runDone",
                sendId: req.id,
                ok: true,
                result: serializeRunResult(waitExit.value),
              });
            }),
          ),
          Effect.asVoid,
          Effect.forkIn(workerScope),
        );
        return;
      }

      case "confirmPrompt": {
        const starting = startingSends.get(req.sendId);
        if (starting !== undefined) yield* Deferred.succeed(starting.promptConfirmed, undefined);
        writeMessage({ type: "response", id: req.id, ok: true, result: null });
        return;
      }

      case "answerToolApproval": {
        const answer = pendingApprovals.get(`${req.sendId}:${req.approvalId}`);
        if (answer !== undefined) yield* Deferred.succeed(answer, req.decision);
        writeMessage({ type: "response", id: req.id, ok: true, result: null });
        return;
      }

      case "answerGoal": {
        const answer = goalAnswers.get(req.sendId);
        goalAnswers.delete(req.sendId);
        if (answer !== undefined) yield* Deferred.succeed(answer, req.proceed);
        writeMessage({ type: "response", id: req.id, ok: true, result: null });
        return;
      }

      case "readGoal":
      case "clearGoal": {
        const read: Effect.Effect<
          CursorWorkerResponsePayload,
          CursorAgentSdk.CursorAgentSdkRunnerError
        > = sessions.get(req.sessionId)?.[req.type] ?? Effect.succeed(null);
        const exit = yield* Effect.exit(read);
        writeMessage(
          Exit.isFailure(exit)
            ? { type: "response", id: req.id, ok: false, error: exitFailure("agent.goal", exit) }
            : { type: "response", id: req.id, ok: true, result: exit.value },
        );
        return;
      }

      case "stopBackgroundShell": {
        const key = `${req.sessionId}:${req.shellId}`;
        const stop = backgroundShellStops.get(key);
        backgroundShellStops.delete(key);
        yield* Effect.try({ try: () => stop?.(), catch: () => undefined }).pipe(Effect.ignore);
        writeMessage({ type: "response", id: req.id, ok: true, result: null });
        return;
      }

      case "steer": {
        const entry = activeRuns.get(req.sendId);
        if (entry?.run.steer === undefined) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: true,
            result: "revert_to_followup",
          });
          return;
        }
        const exit = yield* Effect.exit(entry.run.steer(req.text, req.images));
        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("run.steer", exit),
          });
          return;
        }
        writeMessage({ type: "response", id: req.id, ok: true, result: exit.value });
        return;
      }

      case "cancel": {
        const entry = activeRuns.get(req.sendId);
        if (entry === undefined) {
          startingSends.get(req.sendId)?.controller.abort();
          writeMessage({ type: "response", id: req.id, ok: true, result: null });
          return;
        }
        const exit = yield* Effect.exit(entry.run.cancel);
        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("run.cancel", exit),
          });
          return;
        }
        writeMessage({ type: "response", id: req.id, ok: true, result: null });
        return;
      }

      case "listMessages": {
        const session = sessions.get(req.sessionId);
        if (session === undefined) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: toRunnerFailure(
              "agent.messages.list",
              new Error("Cursor SDK session is not open."),
            ),
          });
          return;
        }
        const exit = yield* Effect.exit(session.listMessages);
        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.messages.list", exit),
          });
          return;
        }
        writeMessage({ type: "response", id: req.id, ok: true, result: exit.value });
        return;
      }

      case "readContextUsage": {
        const session = sessions.get(req.sessionId);
        if (session?.readContextUsage === undefined) {
          writeMessage({ type: "response", id: req.id, ok: true, result: null });
          return;
        }
        const exit = yield* Effect.exit(session.readContextUsage);
        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.checkpoint.load", exit),
          });
          return;
        }
        writeMessage({ type: "response", id: req.id, ok: true, result: exit.value ?? null });
        return;
      }

      case "runCheckpointed": {
        const session = sessions.get(req.sessionId);
        if (session?.runCheckpointed === undefined) {
          writeMessage({ type: "response", id: req.id, ok: true, result: false });
          return;
        }
        const exit = yield* Effect.exit(session.runCheckpointed(req.runId));
        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.run.get", exit),
          });
          return;
        }
        writeMessage({ type: "response", id: req.id, ok: true, result: exit.value });
        return;
      }

      case "rewindAfterRun": {
        const session = sessions.get(req.sessionId);
        if (session?.rewindAfterRun === undefined) {
          writeMessage({ type: "response", id: req.id, ok: true, result: null });
          return;
        }
        const exit = yield* Effect.exit(session.rewindAfterRun(req.runId));
        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.rewind", exit),
          });
          return;
        }
        writeMessage({ type: "response", id: req.id, ok: true, result: exit.value });
        return;
      }

      case "textGenerate": {
        const fiber = yield* Effect.forkIn(
          runCursorTextGenerationInProcess(req).pipe(
            Effect.provideService(CursorSdk.CursorSdk, cursorSdk),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
          workerScope,
        );
        textGenerations.set(req.id, fiber);
        const exit = yield* Fiber.await(fiber).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              textGenerations.delete(req.id);
            }),
          ),
        );
        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("textGenerate", exit),
          });
          return;
        }
        writeMessage({
          type: "response",
          id: req.id,
          ok: true,
          result: serializeRunResult(exit.value),
        });
        return;
      }

      case "cancelTextGenerate": {
        const fiber = textGenerations.get(req.textGenerateId);
        if (fiber !== undefined) {
          yield* Effect.forkIn(Fiber.interrupt(fiber), workerScope);
        }
        writeMessage({ type: "response", id: req.id, ok: true, result: null });
        return;
      }

      case "closeSession": {
        const exit = yield* closeSession(req.sessionId, req.discard);
        writeMessage(
          Exit.isFailure(exit)
            ? { type: "response", id: req.id, ok: false, error: exitFailure("agent.close", exit) }
            : { type: "response", id: req.id, ok: true, result: null },
        );
        return;
      }

      case "close": {
        shuttingDown = true;
        const exits = yield* closeAllSessions();
        const exit = exits.find(Exit.isFailure) ?? Exit.void;
        if (Exit.isFailure(exit)) {
          writeMessage({
            type: "response",
            id: req.id,
            ok: false,
            error: exitFailure("agent.close", exit),
          });
        } else {
          writeMessage({ type: "response", id: req.id, ok: true, result: null });
        }
        yield* Deferred.succeed(shutdownSignal, undefined);
        return;
      }
    }
  });

  const dispatchLine = (line: string): Effect.Effect<void> => {
    if (line.trim().length === 0) return Effect.void;
    let parsed: CursorWorkerRequest;
    try {
      parsed = decodeWorkerFrame(line) as CursorWorkerRequest;
    } catch (cause) {
      return Effect.logWarning("Invalid Cursor SDK worker frame.", { cause });
    }
    return handleRequest(parsed).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          writeMessage({
            type: "response",
            id: parsed.id,
            ok: false,
            error: toRunnerFailure(parsed.type, Cause.squash(cause)),
          });
        }),
      ),
      Effect.forkIn(workerScope),
      Effect.asVoid,
    );
  };

  yield* stdio.stdin.pipe(
    Stream.interruptWhen(Deferred.await(shutdownSignal)),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach(dispatchLine),
    Effect.ignoreCause,
  );

  shuttingDown = true;
  yield* Effect.forEach(Array.from(textGenerations.values()), (fiber) => Fiber.interrupt(fiber), {
    concurrency: "unbounded",
    discard: true,
  });
  yield* closeAllSessions().pipe(Effect.ignore);
  yield* Queue.end(outgoing);
  yield* Fiber.await(writerFiber).pipe(Effect.timeoutOption(CLOSE_GRACE), Effect.ignore);
});

// The worker has already booted, so agent shells can drop Electron's Node flag and the AppImage env.
function scrubCursorWorkerEnvironment(env: NodeJS.ProcessEnv): void {
  delete env.ELECTRON_RUN_AS_NODE;
  // process.env stores an assigned undefined as the string "undefined", so removed keys are deleted.
  for (const [key, value] of Object.entries(stripAppImageRuntimeEnv(env))) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
}

export async function runCursorSdkWorker(
  platformLayer: Layer.Layer<
    FileSystem.FileSystem | Path.Path | Stdio.Stdio | ChildProcessSpawner.ChildProcessSpawner
  >,
): Promise<void> {
  scrubCursorWorkerEnvironment(process.env);
  const storeHome = process.env[CURSOR_STORE_HOME_ENV];
  delete process.env[CURSOR_STORE_HOME_ENV];

  // Reserve fd 1 exclusively for NDJSON frames; redirect stray SDK logs to stderr.
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  process.stdout.write = stderrWrite as typeof process.stdout.write;
  console.log = console.info = console.debug = console.warn = console.error;

  const rawStdoutSink = Sink.forEach((chunk: string | Uint8Array) =>
    Effect.callback<void>((resume) => {
      try {
        rawStdoutWrite(chunk, () => resume(Effect.void));
      } catch {
        resume(Effect.void);
      }
    }),
  );

  const workerStdioLayer = Layer.effect(
    Stdio.Stdio,
    Effect.map(Stdio.Stdio, (baseStdio) =>
      Stdio.make({
        args: baseStdio.args,
        stdin: baseStdio.stdin,
        stdout: () => rawStdoutSink,
        stderr: baseStdio.stderr,
      }),
    ),
  );

  const program = Effect.scoped(
    Effect.gen(function* () {
      const shutdownSignal = yield* Deferred.make<void>();
      const onSignal = () => {
        Deferred.doneUnsafe(shutdownSignal, Exit.void);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGTERM", onSignal);
          process.on("SIGINT", onSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGTERM", onSignal);
            process.off("SIGINT", onSignal);
          }),
      );
      yield* runCursorSdkWorkerWithStdio({ shutdownSignal, storeHome });
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(CursorSdk.layer, workerStdioLayer).pipe(Layer.provideMerge(platformLayer)),
    ),
  );

  await Effect.runPromise(program);
  // SDK keep-alive handles can outlive session disposal; exit explicitly once stdout has flushed.
  process.exit(0);
}
