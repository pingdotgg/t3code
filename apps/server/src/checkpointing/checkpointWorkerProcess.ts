import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import type { VcsError } from "@t3tools/contracts/vcs";

import * as NonBlockingSpawner from "../process/NonBlockingSpawner.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import * as CheckpointWorker from "./CheckpointWorker.ts";

// Long enough to outlast an agent's long turn, after which its checkpoint wants the worker.
const IDLE_EXIT_MS = 30 * 60_000;

const outcomeOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? "success" : Exit.hasInterrupts(exit) ? "interrupt" : "failure";

const isJsonScalar = (value: unknown) =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

const encodeSpans = (spans: ReadonlyArray<Tracer.NativeSpan>) =>
  spans.flatMap((span): ReadonlyArray<CheckpointWorker.WorkerSpan> =>
    span.status._tag !== "Ended"
      ? []
      : [
          {
            id: span.spanId,
            parent: Option.match(span.parent, { onNone: () => null, onSome: (p) => p.spanId }),
            name: span.name,
            start: span.status.startTime,
            end: span.status.endTime,
            attributes: Object.fromEntries(
              [...span.attributes].map(([key, value]) => [
                key,
                isJsonScalar(value) ? (value as string | number | boolean | null) : String(value),
              ]),
            ),
            outcome: outcomeOf(span.status.exit),
          },
        ],
  );

const serve = Effect.gen(function* () {
  const store = yield* CheckpointStore.CheckpointStore;
  const stdio = yield* Stdio.Stdio;
  const running = yield* FiberMap.make<number>();
  const write = (line: string) =>
    Stream.make(`${line}\n`).pipe(Stream.run(stdio.stdout()), Effect.orDie);
  const preparations = new Map<string, Effect.Effect<void, VcsError>>();
  let lastUsed = yield* Clock.currentTimeMillis;

  const execute = Effect.fnUntraced(function* (
    request: Exclude<CheckpointWorker.Request, { readonly _tag: "cancel" }>,
    onStagingTimeout: (prepare: Effect.Effect<void, VcsError>) => void,
  ) {
    switch (request._tag) {
      case "captureCheckpoint":
        return {
          _tag: "range" as const,
          value: yield* store.captureCheckpoint({ ...request.input, onStagingTimeout }),
        };
      case "prepareObjects": {
        const prepare = preparations.get(request.input.cwd);
        preparations.delete(request.input.cwd);
        yield* prepare ?? Effect.void;
        return { _tag: "done" as const };
      }
      case "diffCheckpoints":
        return { _tag: "diff" as const, value: yield* store.diffCheckpoints(request.input) };
      case "listAuthoredPaths": {
        const paths = yield* store.listAuthoredPaths(request.input);
        return { _tag: "paths" as const, value: paths === null ? null : [...paths] };
      }
      case "discoverFolders":
        return {
          _tag: "folders" as const,
          value: yield* WorkspaceFolders.discoverFolders(request.input.cwd),
        };
    }
  });

  const answer = Effect.fnUntraced(function* (
    request: Exclude<CheckpointWorker.Request, { readonly _tag: "cancel" }>,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    let prepare = false;
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const exit = yield* execute(request, (job) => {
      prepare = true;
      if ("cwd" in request.input) preparations.set(request.input.cwd, job);
    }).pipe(Effect.withTracer(tracer), restore, Effect.exit);
    lastUsed = yield* Clock.currentTimeMillis;
    // A cancelled request still answers: the server waits for it before it lets the folder go.
    yield* CheckpointWorker.encodeResponse({
      _tag: "exit",
      id: request.id,
      exit,
      prepare,
      spans: encodeSpans(spans),
    }).pipe(Effect.orDie, Effect.flatMap(write));
  });

  const untilIdle = Effect.gen(function* () {
    while (
      (yield* FiberMap.size(running)) > 0 ||
      (yield* Clock.currentTimeMillis) - lastUsed < IDLE_EXIT_MS
    ) {
      yield* Effect.sleep("1 minute");
    }
  });

  yield* CheckpointWorker.encodeResponse({ _tag: "ready" }).pipe(
    Effect.orDie,
    Effect.flatMap(write),
  );
  // Input ends with the server, however it went.
  yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapEffect((line) => CheckpointWorker.decodeRequest(line)),
    Stream.runForEach((request) =>
      request._tag === "cancel"
        ? Effect.asVoid(Effect.forkChild(FiberMap.remove(running, request.id)))
        : Effect.asVoid(
            FiberMap.run(
              running,
              request.id,
              Effect.uninterruptibleMask((restore) => answer(request, restore)),
            ),
          ),
    ),
    Effect.raceFirst(untilIdle),
  );
}).pipe(Effect.scoped);

const layerPlatform = NonBlockingSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

export const runCheckpointWorker = serve.pipe(
  Effect.orDie,
  Effect.provide(
    CheckpointStore.layer.pipe(
      Layer.provide(VcsDriverRegistry.layer),
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(layerPlatform),
      // Standard output carries the answers.
      Layer.provideMerge(
        Layer.mergeAll(Logger.layer([Logger.withConsoleError(Logger.formatLogFmt)])),
      ),
    ),
  ),
);

export const main = () => NodeRuntime.runMain(runCheckpointWorker);
