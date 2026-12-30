import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import * as Function from "effect/Function";
import * as Atom from "effect/reactivity/Atom";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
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
import { getClientSettings } from "~/hooks/useSettings";
import { readThreadShell } from "~/state/entities";
import { environmentThreadShells } from "~/state/threads";
import { resolveThreadRouteRef } from "../threadRoutes";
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

export function assistantCitationFromLocation(href: string) {
  const hashIndex = href.indexOf("#");
  if (hashIndex === -1) return null;
  const hash = href.slice(hashIndex + 1);
  if (!hash.startsWith(CITATION_HASH_PREFIX) || hash.length > MAX_CITATION_HASH_LENGTH) return null;
  try {
    return Function.pipe(
      hash.slice(CITATION_HASH_PREFIX.length),
      Base64Url.decodeString,
      Result.getOrThrow,
      parseAssistantCitationHref,
    );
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

/** The thread a side chat quote opens on, or null when the source is not a side chat. */
export function sideChatParentId(
  sourceThread: Pick<OrchestrationV2ThreadShell, "lineage"> | null,
): ThreadId | null {
  return sourceThread?.lineage.sideChat ? sourceThread.lineage.parentThreadId : null;
}

const NO_SIDE_CHAT_PARENT_ATOM = Atom.make<ThreadId | null>(null);

const sideChatParentIdAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) =>
    sideChatParentId(get(environmentThreadShells.quietThreadShellAtom(ref))),
  ).pipe(Atom.withLabel(`web-side-chat-parent-id:${key}`));
});

/** Holds through shell updates that leave the thread's side chat lineage alone. */
export function useSideChatParentId(ref: ScopedThreadRef | null): ThreadId | null {
  return useAtomValue(
    ref === null ? NO_SIDE_CHAT_PARENT_ATOM : sideChatParentIdAtomFamily(threadKey(ref)),
  );
}

/**
 * Side chat quotes open on their parent thread, where the side chat is a tab. A parent in a
 * thread pop-out shows no such tab, so there the side chat's own page shows the quote.
 */
export function assistantCitationRoute(
  citation: AssistantCitation,
  parentThreadId: ThreadId | null,
) {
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

/**
 * Opens a quoted read-only subagent as a tab when its parent is the page of the click, and returns
 * that parent. Runs on the click, so mounted quotes do not subscribe to the route.
 */
export function openCitedSubagentTab(
  router: Pick<AnyRouter, "state">,
  citation: AssistantCitation,
): ThreadId | null {
  const sourceRef = scopeThreadRef(citation.environmentId, citation.threadId);
  const source = readThreadShell(sourceRef)?.source;
  const page = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  if (
    !source ||
    !isProviderNativeSubagentThread(source) ||
    page?.environmentId !== citation.environmentId ||
    page.threadId !== source.lineage.parentThreadId ||
    getClientSettings().sideThreadOpenTarget !== "panel" ||
    isThreadPoppedOut(page) ||
    isThreadPoppedOut(sourceRef)
  ) {
    return null;
  }
  useRightPanelStore.getState().openThread(page, citation.threadId);
  return page.threadId;
}

/** A fresh activation lets the same link reveal its source again after dismissal. */
export function assistantCitationNavigation(
  citation: AssistantCitation,
  parentThreadId: ThreadId | null,
) {
  return {
    ...assistantCitationRoute(citation, parentThreadId),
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
  citation: AssistantCitation,
  parentThreadId: ThreadId | null,
) {
  const threadRef = scopeThreadRef(citation.environmentId, citation.threadId);
  if (revealThreadPopout(threadRef)) {
    showThreadPopoutCitation(threadRef, { citation, activation: randomUUID() });
    return;
  }
  void navigate(assistantCitationNavigation(citation, parentThreadId));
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
  citation: AssistantCitation | null,
  activation: string,
) {
  const router = useRouter();
  const sourceRef =
    routeThreadRef && citation?.environmentId === routeThreadRef.environmentId
      ? scopeThreadRef(citation.environmentId, citation.threadId)
      : null;
  const parentThreadId = useSideChatParentId(sourceRef);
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
