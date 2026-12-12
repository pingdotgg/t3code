import type { CitationSource } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  sentMessageFromToolItem,
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
} from "@t3tools/shared/toolOutput";
import type * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { m } from "../../i18n/messages";
import type { TimelineEntry } from "../../session-logic";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { toastManager } from "../ui/toast";
import type { AssistantCitationRequest } from "./AssistantCitationSource";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

/** Whether the cited response is in the loaded history, after paging toward it. */
export type CitedHistory =
  | { readonly _tag: "loading" }
  | { readonly _tag: "found" }
  | { readonly _tag: "failed" };

export type CitationPhase =
  | { readonly _tag: "loading" }
  | { readonly _tag: "expanding" }
  | { readonly _tag: "ready"; readonly rowId: string }
  | { readonly _tag: "failed" };

export interface CitedThreadSnapshot {
  readonly message: "matched" | "other" | null;
  readonly hasMoreHistory: boolean;
  /** Loaded deferred turn folds; a page that opens one made progress toward the response. */
  readonly deferredTurnFolds: number;
  readonly loadFailed?: true;
}

export type CitedHistoryOutcome =
  | { readonly _tag: "found" }
  | { readonly _tag: "failed"; readonly title: string; readonly description: string }
  | { readonly _tag: "aborted" };

type HistoryPageResult = Effect.Success<
  ReturnType<typeof threadEnvironment.loadEarlierHistory.run>
>;

const MAX_CITATION_PAGES = 20;
const HISTORY_COMMAND_LABEL = "load cited thread history";
const HISTORY_LOAD_ERROR = "Could not load history.";

const COULD_NOT_LOAD = {
  _tag: "failed",
  title: msg("Could not load the cited response"),
  description: msg(
    "Load earlier turns, then click the citation to try again. Your saved quote is unchanged.",
  ),
} as const;

const UNAVAILABLE = {
  _tag: "failed",
  title: msg("The cited response is unavailable"),
  description: msg("It may have been removed. The selected text is still saved in your citation."),
} as const;

/**
 * Pages history toward the cited message until it is loaded, the thread runs
 * out of history, or loading fails. `readThread` resolves once the thread
 * detail is settled (loaded and no history page in flight), or with null when
 * the signal aborts.
 */
export async function loadCitedHistory(input: {
  readonly signal: AbortSignal;
  readonly readThread: () => Promise<CitedThreadSnapshot | null>;
  readonly loadThrough: () => Promise<HistoryPageResult>;
}): Promise<CitedHistoryOutcome> {
  let attempts = 0;
  let folds = Number.POSITIVE_INFINITY;
  while (true) {
    const thread = await input.readThread();
    if (thread === null || input.signal.aborted) return { _tag: "aborted" };
    if (thread.loadFailed) return COULD_NOT_LOAD;
    if (thread.message === "matched") return { _tag: "found" };
    if (thread.message === "other") {
      return {
        _tag: "failed",
        title: msg("This citation does not match the source"),
        description: msg("The selected text is still saved in your citation."),
      };
    }
    if (!thread.hasMoreHistory) return UNAVAILABLE;
    // A jump opens a couple of folds at a time, so newer folds would use up the budget. Steps
    // that open folds only shrink the count and end on their own; only the rest count.
    if (thread.deferredTurnFolds >= folds) attempts += 1;
    folds = thread.deferredTurnFolds;
    if (attempts >= MAX_CITATION_PAGES) return COULD_NOT_LOAD;
    const result = await input.loadThrough();
    if (input.signal.aborted) return { _tag: "aborted" };
    if (result._tag === "error") return COULD_NOT_LOAD;
    // A noop page means the store has nothing older to load (no cursor, or the
    // thread is gone), so re-reading would only spin on the same snapshot.
    if (result._tag === "noop") return UNAVAILABLE;
  }
}

type SourceKind = CitationSource["kind"] | undefined;

export function matchesCitation(
  entry: TimelineEntry | MessagesTimelineRow,
  id: string,
  kind: SourceKind,
) {
  if (entry.kind === "message")
    return (
      entry.message.id === id &&
      (kind === "user"
        ? entry.message.role === "user"
        : !kind && entry.message.role === "assistant")
    );
  if (entry.id !== id) return false;
  if (entry.kind === "event") {
    const item = entry.projectedItem.item;
    if (item.type === "ui_request")
      return item.view.type === "draft" ? !kind || kind === "draft" : kind === "card";
    return kind === "tool" && (item.type === "link_request" || item.type === "handoff_request");
  }
  if (kind === "html") return entry.kind === "html-render";
  if (kind === "app") return entry.kind === "mcp-app";
  return !kind && (entry.kind === "sent-message" || entry.kind === "proposed-plan");
}

/** Where the citation stands for the rows the timeline currently shows. */
export function resolveCitationPhase(input: {
  readonly history: CitedHistory;
  readonly messageId: string;
  readonly kind?: SourceKind;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
}): CitationPhase {
  if (input.history._tag === "failed") return { _tag: "failed" };
  const matches = (entry: TimelineEntry | MessagesTimelineRow) =>
    matchesCitation(entry, input.messageId, input.kind);
  if (!input.entries.some(matches)) return { _tag: "loading" };
  const row = input.rows.find(matches);
  if (row) return { _tag: "ready", rowId: row.id };
  return { _tag: "expanding" };
}

type ThreadDetail<K extends keyof typeof environmentThreadDetails> = Atom.Type<
  ReturnType<(typeof environmentThreadDetails)[K]>
>;

/**
 * The cited thread as `loadCitedHistory` reads it, or null while it is still
 * settling. A thread that failed to load before any projection arrived counts
 * as settled, so the citation fails instead of waiting on the stream's retries.
 */
export function citedThreadSnapshot(input: {
  readonly thread: ThreadDetail<"quietThreadAtom">;
  readonly history: ThreadDetail<"historyAtom">;
  readonly status: ThreadDetail<"statusAtom">;
  readonly error: ThreadDetail<"errorAtom">;
  readonly messageId: string;
  readonly kind?: SourceKind;
}): CitedThreadSnapshot | null {
  if (input.history.loading) return null;
  if (input.thread === null) {
    if (input.status === "deleted")
      return { message: null, hasMoreHistory: false, deferredTurnFolds: 0 };
    return input.error === null
      ? null
      : { message: null, hasMoreHistory: false, deferredTurnFolds: 0, loadFailed: true };
  }
  // Older pages merge into the visible turn items, not the message list.
  const item = input.thread.projection.visibleTurnItems.find(
    ({ item }) =>
      (item.type === "ui_request" &&
        item.id === input.messageId &&
        (item.view.type === "draft"
          ? !input.kind || input.kind === "draft"
          : input.kind === "card")) ||
      (input.kind === "tool" &&
        (item.type === "link_request" || item.type === "handoff_request") &&
        item.id === input.messageId) ||
      (input.kind === "html" &&
        item.type === "dynamic_tool" &&
        item.id === input.messageId &&
        item.status === "completed" &&
        htmlRenderFromToolItem(item) !== undefined) ||
      (input.kind === "app" &&
        item.type === "dynamic_tool" &&
        `mcp-app:${item.id}` === input.messageId &&
        mcpAppFromToolItem(item) !== undefined) ||
      (!input.kind && item.type === "proposed_plan" && item.id === input.messageId) ||
      ((item.type === "assistant_message" || item.type === "user_message") &&
        item.messageId === input.messageId) ||
      (!input.kind &&
        item.type === "dynamic_tool" &&
        item.id === input.messageId &&
        item.status === "completed" &&
        sentMessageFromToolItem(item) !== undefined),
  )?.item;
  const deferredTurnFolds = input.thread.projection.visibleTurnItems.filter(
    (row) => row.item.deferredWork?.deferredTurn === true,
  ).length;
  return {
    message:
      item === undefined
        ? null
        : (item.type === "user_message" && input.kind !== "user") ||
            (item.type === "assistant_message" && input.kind)
          ? "other"
          : "matched",
    // A message the thread lacks can also sit in a gap a jump left or inside a deferred turn fold.
    hasMoreHistory:
      input.history.hasMoreHistory ||
      (input.history.gaps?.length ?? 0) > 0 ||
      deferredTurnFolds > 0,
    deferredTurnFolds,
  };
}

interface CitedHistoryKey {
  readonly kind: SourceKind;
  readonly key: string;
  readonly environmentId: AssistantCitationRequest["citation"]["environmentId"];
  readonly threadId: AssistantCitationRequest["citation"]["threadId"];
  readonly messageId: AssistantCitationRequest["citation"]["messageId"];
}

function waitForSettledThread(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<CitedThreadSnapshot | null>,
  signal: AbortSignal,
): Promise<CitedThreadSnapshot | null> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    const finish = (value: CitedThreadSnapshot | null) => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    const check = (value: CitedThreadSnapshot | null) => {
      if (value !== null) finish(value);
    };
    signal.addEventListener("abort", onAbort);
    unsubscribe = registry.subscribe(atom, check);
    if (settled) unsubscribe();
    else check(registry.get(atom));
  });
}

/**
 * The citation procedure for one activation (the location key). Mounting it
 * starts paging; leaving the location unmounts it and the finalizer stops it.
 * Plain-object keys compare structurally, so one activation is one procedure.
 */
const citedHistoryAtom = Atom.family(
  ({ key, environmentId, threadId, messageId, kind }: CitedHistoryKey) => {
    const ref = { environmentId, threadId };
    const threadAtom = environmentThreadDetails.quietThreadAtom(ref);
    const historyAtom = environmentThreadDetails.historyAtom(ref);
    const statusAtom = environmentThreadDetails.statusAtom(ref);
    const errorAtom = environmentThreadDetails.errorAtom(ref);
    const settledThreadAtom = Atom.make((get) =>
      citedThreadSnapshot({
        thread: get(threadAtom),
        history: get(historyAtom),
        status: get(statusAtom),
        error: get(errorAtom),
        messageId,
        kind,
      }),
    );
    return Atom.make((get): CitedHistory => {
      const controller = new AbortController();
      get.addFinalizer(() => controller.abort());
      void loadCitedHistory({
        signal: controller.signal,
        readThread: () => waitForSettledThread(get.registry, settledThreadAtom, controller.signal),
        loadThrough: async () => {
          const result = await runAtomCommand(
            get.registry,
            threadEnvironment.loadEarlierHistory,
            {
              environmentId,
              input: {
                threadId,
                throughEntryId: kind === "app" ? messageId.slice(8) : messageId,
                detach: true,
              },
            },
            { label: HISTORY_COMMAND_LABEL, reportFailure: false },
          );
          return result._tag === "Success"
            ? result.value
            : { _tag: "error", message: HISTORY_LOAD_ERROR };
        },
      }).then((outcome) => {
        if (outcome._tag === "aborted") return;
        if (outcome._tag === "failed") {
          toastManager.add({
            type: "warning",
            title: m(outcome.title),
            description: m(outcome.description),
          });
        }
        get.setSelf({ _tag: outcome._tag });
      });
      return { _tag: "loading" };
    }).pipe(Atom.withLabel(`assistant-citation:history:${key}`));
  },
);

const NO_CITED_HISTORY_ATOM = Atom.make<CitedHistory>({ _tag: "loading" });

export function useCitedHistory(request: AssistantCitationRequest | null): CitedHistory {
  return useAtomValue(
    request === null
      ? NO_CITED_HISTORY_ATOM
      : citedHistoryAtom({
          key: request.key,
          kind: request.citation.source?.kind,
          environmentId: request.citation.environmentId,
          threadId: request.citation.threadId,
          messageId: request.citation.messageId,
        }),
  );
}
