import type { PreviewEvent, PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as PreviewApi from "../../services/PreviewApi.ts";

/** A thread's server tabs, by id, with the reveal request each last carried. */
export type RevealBaseline = ReadonlyMap<string, string | null>;

export interface RevealedPreview {
  readonly tabId: string;
  readonly force: boolean;
  /** The tab was open before this reveal, so the panel can already have it. */
  readonly known: boolean;
}

type RevealInput =
  | { readonly _tag: "Listed"; readonly sessions: ReadonlyArray<PreviewSessionSnapshot> }
  | { readonly _tag: "Event"; readonly event: PreviewEvent };

const requestId = (snapshot: PreviewSessionSnapshot) => snapshot.revealRequest?.id ?? null;

/**
 * apps/web's freshlyRevealedServerTabs: server tabs that are new, or carry a new reveal request.
 * Nothing is fresh until the first list has loaded, which is the baseline, so a reload never
 * reopens previews the user dismissed.
 */
export function revealStep(
  baseline: RevealBaseline | null,
  input: RevealInput,
): { readonly baseline: RevealBaseline | null; readonly revealed: RevealedPreview | null } {
  if (input._tag === "Listed") {
    return {
      baseline: new Map(input.sessions.map((session) => [session.tabId, requestId(session)])),
      revealed: null,
    };
  }
  const event = input.event;
  if (baseline === null) return { baseline, revealed: null };
  if (event.type === "closed") {
    const next = new Map(baseline);
    next.delete(event.tabId);
    return { baseline: next, revealed: null };
  }
  if (event.type === "failed") return { baseline, revealed: null };
  const session = event.snapshot;
  const known = baseline.has(session.tabId);
  const before = baseline.get(session.tabId) ?? null;
  const requested = session.revealRequest;
  const next = new Map(baseline).set(session.tabId, requestId(session));
  const fresh =
    session.runtime === "server" &&
    session.reveal === true &&
    (requested === undefined ? !known : before !== requested.id);
  return {
    baseline: next,
    revealed: fresh ? { tabId: session.tabId, force: requested?.force === true, known } : null,
  };
}

/**
 * apps/web's revealServerTabs: a revealed tab floats over the chat unless the open panel already
 * has it; a forced reveal of a panel tab shows that tab instead.
 */
export const revealAction = (input: {
  readonly autoShow: boolean;
  readonly force: boolean;
  readonly inPanel: boolean;
  readonly panelOpen: boolean;
}): "float" | "show-panel" | null => {
  if (!input.autoShow && !input.force) return null;
  if (input.inPanel && input.force) return "show-panel";
  return input.inPanel && input.panelOpen ? null : "float";
};

/** The browser tabs an agent or another client revealed for `threadId`, as they are revealed. */
export const agentRevealedPreviews = (threadId: ThreadId) =>
  Stream.unwrap(
    Effect.map(PreviewApi.PreviewApi, (preview) =>
      Stream.concat(
        Stream.fromEffect(preview.list(threadId)).pipe(
          Stream.map((sessions): RevealInput => ({ _tag: "Listed", sessions })),
        ),
        preview.events.pipe(
          Stream.filter((event) => event.threadId === threadId),
          Stream.map((event): RevealInput => ({ _tag: "Event", event })),
        ),
      ).pipe(
        Stream.mapAccum(
          (): RevealBaseline | null => null,
          (baseline, input) => {
            const step = revealStep(baseline, input);
            return [step.baseline, step.revealed === null ? [] : [step.revealed]] as const;
          },
        ),
        Stream.catch(() => Stream.empty),
      ),
    ),
  );
