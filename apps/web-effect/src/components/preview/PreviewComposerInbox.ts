import { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type PreviewAnnotationContextRecord,
  type TerminalContextRecord,
} from "@t3tools/contracts/composerContext";
import type { MarkedText } from "@t3tools/client-runtime/errors";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Context from "effect/Context";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** A composer taking previewed files for its thread, as it stands now. */
export interface PreviewFileTaker {
  /** The draft files land in now: the composer's own, or an open question's. */
  readonly target: string;
  /** apps/web's canAttachPreviewFile: previews offer Add to chat. */
  readonly offered: boolean;
  /** Operate access, which a file still needs when it has been read. */
  readonly operate: boolean;
  /** apps/web's composerBelongsToThread: the composer is the shown thread's. */
  readonly ready: boolean;
}

/** What reaches the composer once a previewed file has been read, or could not be. */
export type PreviewFileDelivery =
  | { readonly _tag: "Read"; readonly file: File }
  /** `error` null: apps/web's "The attachment is unavailable." */
  | { readonly _tag: "Failed"; readonly error: MarkedText | null }
  /** apps/web's "The chat isn't ready to accept input right now." */
  | { readonly _tag: "NotReady" };

/** What a preview tool hands a thread's composer: files to stage, and an annotation to cite. */
export interface PreviewDelivery {
  readonly files: ReadonlyArray<File>;
  /** Each file's path on this computer, which an agent that may read it gets instead. */
  readonly localPaths?: ReadonlyArray<string | null>;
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
  /** apps/web's canAttachPreviewFile for the thread's newest composer, now and on every change. */
  readonly acceptingPreviewFiles: (threadId: string) => Stream.Stream<boolean>;
  /**
   * apps/web's onAttachPreviewFile: reads a previewed file for the draft the thread's newest
   * composer attaches to. That draft stays claimed while it reads; once read, the file goes to
   * the composer only while it still attaches to that draft, as apps/web's draft-key check.
   */
  readonly attachPreviewFile: <R>(
    threadId: string,
    read: Effect.Effect<File, MarkedText | null, R>,
  ) => Effect.Effect<void, never, R>;
  /** A composer's previewed files while it listens, described by `taker`. */
  readonly receivePreviewFiles: (
    threadId: string,
    taker: PreviewFileTaker,
  ) => Stream.Stream<PreviewFileDelivery>;
  /** apps/web's pendingDraftWork: whether a file is being read for this draft. */
  readonly previewFilesPending: (threadId: string, target: string) => Stream.Stream<boolean>;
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
  type Entry = {
    readonly taker: PreviewFileTaker;
    readonly deliver: (delivery: PreviewFileDelivery) => void;
  };
  const takers = new Map<string, Array<Entry>>();
  const watchers = new Map<string, Set<(offered: boolean) => void>>();
  const pending = counts();
  const newest = (threadId: string) => takers.get(threadId)?.at(-1);
  const offered = (threadId: string) => newest(threadId)?.taker.offered === true;
  const changed = (threadId: string, before: boolean) => {
    const now = offered(threadId);
    if (now !== before) for (const watcher of watchers.get(threadId) ?? []) watcher(now);
  };
  const claimKey = (threadId: string, target: string) => `${threadId}\u0000${target}`;
  return {
    accepting: (threadId: string) =>
      Stream.callback<boolean>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const watcher = (value: boolean) => Queue.offerUnsafe(queue, value);
            const set = watchers.get(threadId) ?? new Set();
            set.add(watcher);
            watchers.set(threadId, set);
            watcher(offered(threadId));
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
    pending: (threadId: string, target: string) => pending.active(claimKey(threadId, target)),
    receive: (threadId: string, taker: PreviewFileTaker) =>
      Stream.callback<PreviewFileDelivery>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const before = offered(threadId);
            const entry: Entry = {
              taker,
              deliver: (delivery) => Queue.offerUnsafe(queue, delivery),
            };
            takers.set(threadId, [...(takers.get(threadId) ?? []), entry]);
            changed(threadId, before);
            return entry;
          }),
          (entry) =>
            Effect.sync(() => {
              const before = offered(threadId);
              const remaining = (takers.get(threadId) ?? []).filter(
                (candidate) => candidate !== entry,
              );
              if (remaining.length === 0) takers.delete(threadId);
              else takers.set(threadId, remaining);
              changed(threadId, before);
            }),
        ),
      ),
    attach: Effect.fn("PreviewComposerInbox.attachPreviewFile")(function* <R>(
      threadId: string,
      read: Effect.Effect<File, MarkedText | null, R>,
    ) {
      const start = newest(threadId)?.taker;
      if (start === undefined || !start.offered) return;
      yield* pending.hold(claimKey(threadId, start.target));
      const outcome = yield* Effect.result(read);
      const entry = newest(threadId);
      // Left the thread, or the composer now attaches elsewhere (a question opened): dropped.
      if (entry === undefined || entry.taker.target !== start.target) return;
      if (outcome._tag === "Failure") {
        entry.deliver({ _tag: "Failed", error: outcome.failure });
        return;
      }
      if (!entry.taker.operate) return;
      entry.deliver(
        entry.taker.ready ? { _tag: "Read", file: outcome.success } : { _tag: "NotReady" },
      );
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

/**
 * apps/web's canAttachPreviewFile and its later checks: operate access granted, the server's
 * config known (attachment uploads), and the thread itself loaded.
 */
export const previewFilesOf = (
  threadId: ThreadId,
  operate: boolean,
  config: AsyncResult.AsyncResult<unknown, unknown>,
  ready: boolean,
) => ({
  threadId,
  offered: operate && Option.isSome(AsyncResult.value(config)) && ready,
  operate,
  ready,
});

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
