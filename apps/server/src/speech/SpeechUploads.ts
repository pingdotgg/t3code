import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

const PROGRESS_STEPS = 20;

/**
 * How much of each named voice upload has arrived. The sender cannot count this itself: a
 * dictation fits in its socket buffer, so on a slow link it looks sent long before it is.
 */
export class SpeechUploads extends Context.Service<
  SpeechUploads,
  {
    /** Runs `use` with `request`, counting its body under `uploadId` until `use` ends. */
    readonly track: <A, E, R>(
      uploadId: string,
      request: HttpServerRequest.HttpServerRequest,
      use: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** The share received, 0 to 1. May start before the upload does, and ends at 1. */
    readonly progress: (uploadId: string) => Stream.Stream<number>;
  }
>()("t3/speech/SpeechUploads") {}

export const make = Effect.gen(function* () {
  const uploads = yield* SubscriptionRef.make(HashMap.empty<string, number>());

  const track: SpeechUploads["Service"]["track"] = (uploadId, request, use) => {
    const total = Number(request.headers["content-length"]);
    if (!(total > 0)) return use(request);
    const report = (share: number) =>
      SubscriptionRef.update(uploads, (current) => HashMap.set(current, uploadId, share));
    const arrayBuffer = Effect.gen(function* () {
      const chunks: Uint8Array[] = [];
      let received = 0;
      let step = 0;
      yield* Stream.runForEach(request.stream, (chunk) => {
        chunks.push(chunk);
        received += chunk.byteLength;
        const next = Math.floor((received / total) * PROGRESS_STEPS);
        if (next === step) return Effect.void;
        step = next;
        return report(next / PROGRESS_STEPS);
      });
      return new Uint8Array(Buffer.concat(chunks)).buffer;
    });
    return report(0).pipe(
      Effect.andThen(use(Object.create(request, { arrayBuffer: { value: arrayBuffer } }))),
      Effect.ensuring(SubscriptionRef.update(uploads, HashMap.remove(uploadId))),
    );
  };

  const progress: SpeechUploads["Service"]["progress"] = (uploadId) =>
    SubscriptionRef.changes(uploads).pipe(
      Stream.map((current) => Option.getOrUndefined(HashMap.get(current, uploadId))),
      Stream.filter((share) => share !== undefined),
      Stream.changes,
      Stream.takeUntil((share) => share >= 1),
    );

  return SpeechUploads.of({ track, progress });
});

export const layer = Layer.effect(SpeechUploads, make);
