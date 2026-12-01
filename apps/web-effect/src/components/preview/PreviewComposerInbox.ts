import {
  AssistantCitation,
  ThreadId,
  type PreviewAnnotationContextRecord,
  type TerminalContextRecord,
} from "@t3tools/contracts";
import { Command, Component } from "@effect/ui";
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
  /** The terminal's Add to chat: a selection for the thread's newest composer to cite. */
  readonly deliverTerminal: (
    threadId: string,
    record: TerminalContextRecord,
  ) => Effect.Effect<boolean>;
  readonly receiveTerminal: (threadId: string) => Stream.Stream<TerminalContextRecord>;
  /** A response's Cite: the quoted passage for the thread's newest composer. */
  readonly deliverCitation: (
    threadId: string,
    citation: AssistantCitation,
  ) => Effect.Effect<boolean>;
  readonly receiveCitation: (threadId: string) => Stream.Stream<AssistantCitation>;
}

/** Deliveries to the newest listener for a thread. */
const channel = <A>() => {
  const takers = new Map<string, Array<(delivery: A) => void>>();
  return {
    accepting: (threadId: string) => Effect.sync(() => (takers.get(threadId)?.length ?? 0) > 0),
    deliver: (threadId: string, delivery: A) =>
      Effect.sync(() => {
        const take = takers.get(threadId)?.at(-1);
        take?.(delivery);
        return take !== undefined;
      }),
    receive: (threadId: string) =>
      Stream.callback<A>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const take = (delivery: A) => Queue.offerUnsafe(queue, delivery);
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

const make = (): PreviewComposerInboxShape => {
  const previews = channel<PreviewDelivery>();
  const terminal = channel<TerminalContextRecord>();
  const citations = channel<AssistantCitation>();
  return {
    accepting: previews.accepting,
    deliver: previews.deliver,
    receive: previews.receive,
    deliverTerminal: terminal.deliver,
    receiveTerminal: terminal.receive,
    deliverCitation: citations.deliver,
    receiveCitation: citations.receive,
  };
};

/**
 * apps/web's composer handle for preview captures, terminal selections and cited responses:
 * annotations, screenshots, recordings, terminal excerpts and quotes land in the draft of the
 * thread that owns them. One per window, so nothing provides it.
 */
export class PreviewComposerInbox extends Context.Reference<PreviewComposerInboxShape>(
  "@t3tools/web-effect/components/preview/PreviewComposerInbox",
  { defaultValue: make },
) {}

/** apps/web's citeAssistantText: a response's Cite puts the quote in the thread's composer. */
export const DeliverCitation = Command.make(
  "DeliverCitation",
  { args: { threadId: ThreadId, citation: AssistantCitation } },
  ({ threadId, citation }) =>
    Effect.gen(function* () {
      const inbox = yield* PreviewComposerInbox;
      yield* inbox.deliverCitation(threadId, citation);
      return Component.noop;
    }),
);
