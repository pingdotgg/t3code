import type { PreviewAnnotationContextRecord } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** What a preview tool hands a thread's composer: files to stage, and an annotation to cite. */
export interface PreviewDelivery {
  readonly files: ReadonlyArray<File>;
  readonly annotation: PreviewAnnotationContextRecord | null;
  /** The annotation's own Send: the composer sends its draft once the files are staged. */
  readonly send: boolean;
}

export interface PreviewComposerInboxShape {
  /** Whether a composer for the thread is on screen to take a delivery. */
  readonly accepting: (threadId: string) => Effect.Effect<boolean>;
  /** Hands the delivery to the thread's newest composer; false when none is open. */
  readonly deliver: (threadId: string, delivery: PreviewDelivery) => Effect.Effect<boolean>;
  /** A composer's deliveries while it listens. */
  readonly receive: (threadId: string) => Stream.Stream<PreviewDelivery>;
}

const make = (): PreviewComposerInboxShape => {
  const takers = new Map<string, Array<(delivery: PreviewDelivery) => void>>();
  return {
    accepting: (threadId) => Effect.sync(() => (takers.get(threadId)?.length ?? 0) > 0),
    deliver: (threadId, delivery) =>
      Effect.sync(() => {
        const take = takers.get(threadId)?.at(-1);
        take?.(delivery);
        return take !== undefined;
      }),
    receive: (threadId) =>
      Stream.callback<PreviewDelivery>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const take = (delivery: PreviewDelivery) => Queue.offerUnsafe(queue, delivery);
            takers.set(threadId, [...(takers.get(threadId) ?? []), take]);
            return take;
          }),
          (take) =>
            Effect.sync(() => {
              const remaining = (takers.get(threadId) ?? []).filter((entry) => entry !== take);
              if (remaining.length === 0) takers.delete(threadId);
              else takers.set(threadId, remaining);
            }),
        ),
      ),
  };
};

/**
 * apps/web's composer handle for preview captures: annotations, screenshots and recordings land
 * in the draft of the thread that owns the preview tab. One per window, so nothing provides it.
 */
export class PreviewComposerInbox extends Context.Reference<PreviewComposerInboxShape>(
  "@t3tools/web-effect/components/preview/PreviewComposerInbox",
  { defaultValue: make },
) {}
