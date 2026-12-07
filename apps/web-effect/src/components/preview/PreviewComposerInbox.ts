import {
  AssistantCitation,
  ThreadId,
  type PreviewAnnotationContextRecord,
  type TerminalContextRecord,
} from "@t3tools/contracts";
import type { MarkedText } from "@t3tools/client-runtime/errors";
import { Command, Component } from "effect/ui";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** A previewed file read for a thread's draft, or why it could not be read. */
export type PreviewFileOutcome =
  | { readonly _tag: "Read"; readonly file: File }
  /** `error` null: apps/web's "The attachment is unavailable." */
  | { readonly _tag: "Failed"; readonly error: MarkedText | null };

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
  /**
   * apps/web's onAttachPreviewFile: whether a composer takes previewed files for the thread, now
   * and on every change. A composer takes them while its thread may receive attachments.
   */
  readonly acceptingPreviewFiles: (threadId: string) => Stream.Stream<boolean>;
  /**
   * Reads a previewed file into the thread's newest composer that takes them. The thread's draft
   * stays claimed while it reads, so it is neither sent nor stashed without it; nothing happens
   * when no composer takes files, and the outcome is dropped when none does once it is read.
   */
  readonly attachPreviewFile: <R>(
    threadId: string,
    read: Effect.Effect<File, MarkedText | null, R>,
  ) => Effect.Effect<void, never, R>;
  readonly receivePreviewFiles: (threadId: string) => Stream.Stream<PreviewFileOutcome>;
  /** Whether a previewed file is still being read for the thread's draft. */
  readonly previewFilesPending: (threadId: string) => Stream.Stream<boolean>;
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

/** Per-thread counts, watched as whether each is above zero. */
const counts = () => {
  const values = new Map<string, number>();
  const watchers = new Map<string, Set<(active: boolean) => void>>();
  const get = (threadId: string) => values.get(threadId) ?? 0;
  const add = (threadId: string, delta: number) => {
    const before = get(threadId) > 0;
    const next = get(threadId) + delta;
    if (next > 0) values.set(threadId, next);
    else values.delete(threadId);
    if (next > 0 !== before) for (const watcher of watchers.get(threadId) ?? []) watcher(next > 0);
  };
  return {
    /** Counts one for the thread until the scope closes. */
    hold: (threadId: string) =>
      Effect.acquireRelease(
        Effect.sync(() => add(threadId, 1)),
        () => Effect.sync(() => add(threadId, -1)),
      ),
    active: (threadId: string) =>
      Stream.callback<boolean>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const watcher = (active: boolean) => Queue.offerUnsafe(queue, active);
            const set = watchers.get(threadId) ?? new Set();
            set.add(watcher);
            watchers.set(threadId, set);
            watcher(get(threadId) > 0);
            return watcher;
          }),
          (watcher) =>
            Effect.sync(() => {
              const set = watchers.get(threadId);
              set?.delete(watcher);
              if (set?.size === 0) watchers.delete(threadId);
            }),
        ),
      ),
  };
};

const previewFileChannel = () => {
  const takers = channel<PreviewFileOutcome>();
  const accepting = counts();
  const pending = counts();
  return {
    accepting: accepting.active,
    pending: pending.active,
    receive: (threadId: string) =>
      Stream.unwrap(accepting.hold(threadId).pipe(Effect.as(takers.receive(threadId)))),
    attach: Effect.fn("PreviewComposerInbox.attachPreviewFile")(function* <R>(
      threadId: string,
      read: Effect.Effect<File, MarkedText | null, R>,
    ) {
      if (!(yield* takers.accepting(threadId))) return;
      yield* pending.hold(threadId);
      const outcome = yield* read.pipe(
        Effect.match({
          onSuccess: (file): PreviewFileOutcome => ({ _tag: "Read", file }),
          onFailure: (error): PreviewFileOutcome => ({ _tag: "Failed", error }),
        }),
      );
      yield* takers.deliver(threadId, outcome);
    }, Effect.scoped),
  };
};

const make = (): PreviewComposerInboxShape => {
  const previews = channel<PreviewDelivery>();
  const terminal = channel<TerminalContextRecord>();
  const citations = channel<AssistantCitation>();
  const previewFiles = previewFileChannel();
  return {
    accepting: previews.accepting,
    deliver: previews.deliver,
    receive: previews.receive,
    deliverTerminal: terminal.deliver,
    receiveTerminal: terminal.receive,
    deliverCitation: citations.deliver,
    receiveCitation: citations.receive,
    acceptingPreviewFiles: previewFiles.accepting,
    attachPreviewFile: previewFiles.attach,
    receivePreviewFiles: previewFiles.receive,
    previewFilesPending: previewFiles.pending,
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
