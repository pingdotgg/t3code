import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import { PreviewFailure } from "./previewShared.ts";

/** A preview that failed: a worker's failure, a download that failed, or a timeout. */
export class PreviewError extends Schema.TaggedError<PreviewError>()(
  "PreviewError",
  PreviewFailure.fields,
) {}

const failureCode = (code: string) => new PreviewError({ code, message: code });

/** The worker of one preview, and the replies it is waiting for. */
export interface PreviewWorkerHost<Request, Reply> {
  /** Starts a fresh worker for a newly opened file, ending the last one. */
  readonly start: Effect.Effect<void>;
  /**
   * Posts `request` and waits for the first reply `answers` accepts. Interrupted, it stops
   * waiting and a late reply is dropped. A worker that fails, or a reply that takes longer than
   * `timeout`, ends the worker; the preview opens it again.
   */
  readonly ask: (
    request: Request,
    options: {
      readonly answers: (reply: Reply) => boolean;
      readonly timeout?: Duration.Input | undefined;
      readonly transfer?: ReadonlyArray<Transferable> | undefined;
    },
  ) => Effect.Effect<Reply, PreviewError>;
  /** Ends the worker, as a preview that failed or no longer needs it does. */
  readonly stop: Effect.Effect<void>;
}

interface Running<Reply> {
  readonly worker: Worker;
  readonly listeners: Set<(exit: Exit.Exit<Reply, PreviewError>) => void>;
  failure: PreviewError | null;
}

/**
 * A host for one of apps/web's preview workers, for the life of `Scope`: a preview component's
 * instance, through a local Layer. `viewerCode` names a worker that failed to load or run,
 * `timeoutCode` a reply that never came.
 */
export const makePreviewWorkerHost = Effect.fn("PreviewWorkerHost.make")(function* <
  Request,
  Reply,
>(options: {
  readonly url: URL;
  readonly viewerCode: string;
  readonly timeoutCode: string;
}): Effect.fn.Return<PreviewWorkerHost<Request, Reply>, never, Scope.Scope> {
  let running: Running<Reply> | null = null;

  // A request still waiting on a worker that ends is abandoned: its run is interrupted.
  const stop = Effect.sync(() => {
    running?.worker.terminate();
    for (const listener of running?.listeners ?? []) listener(Exit.interrupt());
    running = null;
  });
  yield* Effect.addFinalizer(() => stop);

  const start = Effect.andThen(
    stop,
    Effect.sync(() => {
      const next: Running<Reply> = {
        worker: new Worker(options.url, { type: "module" }),
        listeners: new Set(),
        failure: null,
      };
      const failed = () => {
        next.failure = failureCode(options.viewerCode);
        for (const listener of next.listeners) listener(Exit.fail(next.failure));
        next.worker.terminate();
      };
      next.worker.addEventListener("error", failed);
      next.worker.addEventListener("messageerror", failed);
      next.worker.addEventListener("message", (event: MessageEvent<Reply>) => {
        for (const listener of next.listeners) listener(Exit.succeed(event.data));
      });
      running = next;
    }),
  );

  const ask: PreviewWorkerHost<Request, Reply>["ask"] = (
    request,
    { answers, timeout, transfer },
  ) => {
    const waited = Effect.callback<Reply, PreviewError>((resume) => {
      const current = running;
      if (current === null || current.failure !== null) {
        resume(Effect.fail(current?.failure ?? failureCode(options.viewerCode)));
        return;
      }
      const listener = (exit: Exit.Exit<Reply, PreviewError>) => {
        if (Exit.isSuccess(exit) && !answers(exit.value)) return;
        current.listeners.delete(listener);
        resume(exit);
      };
      current.listeners.add(listener);
      current.worker.postMessage(request, [...(transfer ?? [])]);
      return Effect.sync(() => current.listeners.delete(listener));
    });
    return timeout === undefined
      ? waited
      : waited.pipe(
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () => Effect.andThen(stop, Effect.fail(failureCode(options.timeoutCode))),
          }),
        );
  };

  return { start, ask, stop };
});

/**
 * Downloads a preview's file, failing past `maxBytes` before or while downloading. Interrupted,
 * the download is aborted.
 */
export const readPreviewBytes = Effect.fn("readPreviewBytes")(function* (
  url: string,
  maxBytes: number,
  tooLargeCode: string,
): Effect.fn.Return<ArrayBuffer, PreviewError, HttpClient.HttpClient> {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.mapError(() => failureCode("file-load-failed")),
  );
  if (Number(response.headers["content-length"]) > maxBytes) {
    return yield* failureCode(tooLargeCode);
  }
  const { chunks, size } = yield* Stream.runFoldEffect(
    response.stream.pipe(Stream.mapError(() => failureCode("file-unavailable"))),
    () => ({ chunks: new Array<Uint8Array>(), size: 0 }),
    (read, chunk) => {
      const size = read.size + chunk.length;
      if (size > maxBytes) return Effect.fail(failureCode(tooLargeCode));
      read.chunks.push(chunk);
      return Effect.succeed({ chunks: read.chunks, size });
    },
  );
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes.buffer;
});
