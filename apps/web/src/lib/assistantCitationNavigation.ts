import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pipe } from "effect/Function";
import {
  isTaskOutputCitation,
  type AssistantCitation,
  type AssistantMessageCitation,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  useRouter,
  type AnyRouter,
  type ParsedLocation,
  type useNavigate,
} from "@tanstack/react-router";
import {
  formatAssistantCitationHref,
  MAX_CITATION_HREF_LENGTH,
  parseAssistantCitationHref,
} from "@t3tools/shared/assistantCitations";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import { useEffect } from "react";

import { useRightPanelStore } from "../rightPanelStore";
import {
  isThreadPoppedOut,
  revealThreadPopout,
  showThreadPopoutCitation,
} from "../threadPopoutStore";
import { useQuietThreadShell } from "~/state/entities";
import { randomUUID } from "./utils";

declare module "@tanstack/react-router" {
  interface HistoryState {
    assistantCitationActivation?: string;
  }
}

const CITATION_HASH_PREFIX = "assistant-citation=";
const MAX_CITATION_HASH_LENGTH =
  CITATION_HASH_PREFIX.length + Math.ceil(MAX_CITATION_HREF_LENGTH / 3) * 4;

/** Base64url keeps router hash normalization from decoding quote whitespace or source IDs. */
function assistantCitationHash(citation: AssistantCitation) {
  return `${CITATION_HASH_PREFIX}${Base64Url.encode(formatAssistantCitationHref(citation))}`;
}

export function assistantCitationFromLocation(href: string): AssistantMessageCitation | null {
  const hashIndex = href.indexOf("#");
  if (hashIndex === -1) return null;
  const hash = href.slice(hashIndex + 1);
  if (!hash.startsWith(CITATION_HASH_PREFIX) || hash.length > MAX_CITATION_HASH_LENGTH) return null;
  try {
    const citation = pipe(
      hash.slice(CITATION_HASH_PREFIX.length),
      Base64Url.decodeString,
      Result.getOrThrow,
      parseAssistantCitationHref,
    );
    // Cue: a task quote's source is a task, which is not revealed in a thread.
    return citation && !isTaskOutputCitation(citation) ? citation : null;
  } catch {
    return null;
  }
}

function hasAssistantCitationHash(href: string) {
  const hashIndex = href.indexOf("#");
  return hashIndex !== -1 && href.startsWith(CITATION_HASH_PREFIX, hashIndex + 1);
}

/**
 * Router selectors for a quote link's href and activation key; null for any other location.
 * Every navigation changes the href and the history key one commit before the route's
 * params, so a component that selects either unconditionally renders the outgoing route
 * once more on each navigation.
 */
export function selectAssistantCitationHref(location: ParsedLocation) {
  return hasAssistantCitationHash(location.href) ? location.href : null;
}

export function selectAssistantCitationKey(location: ParsedLocation) {
  if (!hasAssistantCitationHash(location.href)) return null;
  return location.state.assistantCitationActivation ?? location.state.__TSR_key ?? null;
}

/** Return paths drop the quote hash so going back does not reveal its source again. */
export function withoutAssistantCitationHash(href: string) {
  return hasAssistantCitationHash(href) ? href.slice(0, href.indexOf("#")) : href;
}

type SourceThread = Pick<OrchestrationV2ThreadShell, "lineage"> | null;

function sideChatParentId(sourceThread: SourceThread) {
  return sourceThread?.lineage.sideChat ? sourceThread.lineage.parentThreadId : null;
}

/**
 * Side chat quotes open on their parent thread, where the side chat is a tab. A parent in a
 * thread pop-out shows no such tab, so there the side chat's own page shows the quote.
 */
export function assistantCitationRoute(
  citation: AssistantMessageCitation,
  sourceThread: SourceThread,
) {
  const parentThreadId = sideChatParentId(sourceThread);
  const tabOnParent =
    parentThreadId !== null &&
    !isThreadPoppedOut(scopeThreadRef(citation.environmentId, parentThreadId));
  return {
    to: "/$environmentId/$threadId" as const,
    params: {
      environmentId: citation.environmentId,
      threadId: tabOnParent ? parentThreadId : citation.threadId,
    },
    hash: assistantCitationHash(citation),
    resetScroll: false,
  };
}

/** A fresh activation lets the same link reveal its source again after dismissal. */
export function assistantCitationNavigation(
  citation: AssistantMessageCitation,
  sourceThread: SourceThread,
) {
  return {
    ...assistantCitationRoute(citation, sourceThread),
    state: { assistantCitationActivation: randomUUID() },
  };
}

/**
 * Goes to a clicked quote's source. A thread in its own window takes the quote and comes forward,
 * and the window of the click stays where it is: the route of such a thread is a placeholder in
 * the main window, and its tab on a parent is one too.
 */
export function openAssistantCitation(
  navigate: ReturnType<typeof useNavigate>,
  citation: AssistantMessageCitation,
  sourceThread: SourceThread,
) {
  const threadRef = scopeThreadRef(citation.environmentId, citation.threadId);
  if (revealThreadPopout(threadRef)) {
    showThreadPopoutCitation(threadRef, { citation, activation: randomUUID() });
    return;
  }
  void navigate(assistantCitationNavigation(citation, sourceThread));
}

/**
 * Reveals the location's side chat quote in its tab on `parentThreadId`, moving off the side
 * chat's own route. Links, reloads and late-loading shells all land here, not only clicks. The
 * quote stays on the side chat's own route while the parent is in a thread pop-out.
 */
export function revealSideChatCitation(
  router: Pick<AnyRouter, "navigate" | "state">,
  routeThreadRef: ScopedThreadRef,
  sideChatThreadId: ThreadId,
  parentThreadId: ThreadId,
  activation: string,
) {
  const { location } = router.state;
  const citation = assistantCitationFromLocation(location.href);
  if (
    citation === null ||
    citation.threadId !== sideChatThreadId ||
    citation.environmentId !== routeThreadRef.environmentId ||
    (routeThreadRef.threadId !== parentThreadId && routeThreadRef.threadId !== citation.threadId)
  ) {
    return;
  }
  const parentRef = scopeThreadRef(citation.environmentId, parentThreadId);
  if (isThreadPoppedOut(parentRef)) return;
  useRightPanelStore.getState().openThread(parentRef, citation.threadId);
  if (routeThreadRef.threadId === parentThreadId) return;
  return router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: citation.environmentId, threadId: parentThreadId },
    hash: true,
    state: (state) => ({ ...state, assistantCitationActivation: activation }),
    replace: true,
    resetScroll: false,
  });
}

export function useSideChatCitationReveal(
  routeThreadRef: ScopedThreadRef | null,
  citation: AssistantMessageCitation | null,
  activation: string,
) {
  const router = useRouter();
  const sourceRef =
    routeThreadRef && citation?.environmentId === routeThreadRef.environmentId
      ? scopeThreadRef(citation.environmentId, citation.threadId)
      : null;
  const parentThreadId = sideChatParentId(useQuietThreadShell(sourceRef));
  const environmentId = routeThreadRef?.environmentId;
  const threadId = routeThreadRef?.threadId;
  const sideChatThreadId = sourceRef?.threadId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves a side chat quote's router location and parent right panel once per activation, including after its shell loads
  useEffect(() => {
    if (
      environmentId === undefined ||
      threadId === undefined ||
      sideChatThreadId === undefined ||
      parentThreadId === null
    ) {
      return;
    }
    void revealSideChatCitation(
      router,
      scopeThreadRef(environmentId, threadId),
      sideChatThreadId,
      parentThreadId,
      activation,
    );
  }, [router, environmentId, threadId, sideChatThreadId, parentThreadId, activation]);
}
