import { isDraftThreadRoute } from "../threads/thread-route-state";
import type { IncomingShareDestination } from "./incoming-share-model";

export interface IncomingSharePresentationState {
  readonly presentedShareId: string | null;
  readonly dismissedShareId: string | null;
}

export interface IncomingSharePresentationTransition {
  readonly state: IncomingSharePresentationState;
  readonly shareIdToPresent: string | null;
}

export interface IncomingShareThreadTarget {
  readonly environmentId: string;
  readonly threadId: string;
}

export interface IncomingShareRouteLike {
  readonly key: string;
  readonly name: string;
  readonly params?: object;
}

export type IncomingSharePresentationAction =
  | { readonly kind: "none" }
  | { readonly kind: "hand-to-draft"; readonly shareId: string }
  | {
      readonly kind: "hand-to-thread";
      readonly shareId: string;
      readonly thread: IncomingShareThreadTarget;
      readonly flowKey: string;
      readonly routeKey: string;
    }
  | {
      readonly kind: "open-thread";
      readonly shareId: string;
      readonly thread: IncomingShareThreadTarget;
    }
  | {
      readonly kind: "open-draft";
      readonly shareId: string;
      readonly destination?: IncomingShareDestination;
    };

export const EMPTY_INCOMING_SHARE_PRESENTATION_STATE: IncomingSharePresentationState = {
  presentedShareId: null,
  dismissedShareId: null,
};

export function liveThreadRouteRef(
  route: { readonly name: string; readonly params?: object } | undefined,
): IncomingShareThreadTarget | null {
  if (!route || route.name !== "Thread" || isDraftThreadRoute(route)) return null;
  const params = route.params as
    | { readonly environmentId?: string | string[]; readonly threadId?: string | string[] }
    | undefined;
  const environmentId = Array.isArray(params?.environmentId)
    ? params.environmentId[0]
    : params?.environmentId;
  const threadId = Array.isArray(params?.threadId) ? params.threadId[0] : params?.threadId;
  if (!environmentId || !threadId) return null;
  return { environmentId, threadId };
}

export function liveThreadShareFlowKey(
  route: IncomingShareRouteLike | undefined,
): string | undefined {
  if (!route) return undefined;
  const ref = liveThreadRouteRef(route);
  return ref ? `thread:${route.key}:${ref.environmentId}:${ref.threadId}` : undefined;
}

export function liveThreadShareFlowKeys(state: {
  readonly routes: ReadonlyArray<IncomingShareRouteLike>;
}): ReadonlySet<string> {
  return new Set(
    state.routes.flatMap((route) => {
      const flowKey = liveThreadShareFlowKey(route);
      return flowKey === undefined ? [] : [flowKey];
    }),
  );
}

export function transitionIncomingSharePresentation(
  state: IncomingSharePresentationState,
  input: {
    readonly isShareSheetPresented: boolean;
    readonly pendingShareId: string | null;
  },
): IncomingSharePresentationTransition {
  if (input.isShareSheetPresented) {
    if (state.presentedShareId !== null && input.pendingShareId !== state.presentedShareId) {
      // Forget consumed presentations immediately so later handoffs can reuse their ids.
      return {
        state: EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
        shareIdToPresent: null,
      };
    }
    return { state, shareIdToPresent: null };
  }

  let nextState = state;
  if (state.presentedShareId !== null) {
    if (input.pendingShareId === state.presentedShareId) {
      return {
        state: {
          presentedShareId: null,
          dismissedShareId: state.presentedShareId,
        },
        shareIdToPresent: null,
      };
    }
    nextState = { ...state, presentedShareId: null };
  }

  if (input.pendingShareId === null) {
    return {
      state: EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
      shareIdToPresent: null,
    };
  }

  if (nextState.dismissedShareId === input.pendingShareId) {
    return { state: nextState, shareIdToPresent: null };
  }

  return {
    state: {
      presentedShareId: input.pendingShareId,
      dismissedShareId: null,
    },
    shareIdToPresent: input.pendingShareId,
  };
}

export function resolveIncomingSharePresentation(
  state: IncomingSharePresentationState,
  input: {
    readonly route: IncomingShareRouteLike | undefined;
    readonly pendingShare: {
      readonly id: string;
      readonly destination?: IncomingShareDestination;
    } | null;
    readonly targetThread: IncomingShareThreadTarget | null;
  },
): {
  readonly state: IncomingSharePresentationState;
  readonly action: IncomingSharePresentationAction;
} {
  const share = input.pendingShare;
  const draftPresented = isDraftThreadRoute(input.route);
  if (share === null) {
    const transition = transitionIncomingSharePresentation(state, {
      isShareSheetPresented: draftPresented,
      pendingShareId: null,
    });
    return { state: transition.state, action: { kind: "none" } };
  }

  if (draftPresented && share.destination?.threadId === undefined) {
    const transition = transitionIncomingSharePresentation(state, {
      isShareSheetPresented: true,
      pendingShareId: share.id,
    });
    return { state: transition.state, action: { kind: "hand-to-draft", shareId: share.id } };
  }

  const targetThread =
    share.destination !== undefined && share.destination.threadId === undefined
      ? null
      : input.targetThread;
  const activeThread = liveThreadRouteRef(input.route);
  const onTargetThread =
    targetThread !== null &&
    activeThread !== null &&
    activeThread.environmentId === targetThread.environmentId &&
    activeThread.threadId === targetThread.threadId;

  if (onTargetThread) {
    if (state.dismissedShareId === share.id) {
      return { state, action: { kind: "none" } };
    }
    const flowKey = liveThreadShareFlowKey(input.route);
    if (flowKey !== undefined && input.route !== undefined) {
      return {
        state: {
          presentedShareId: share.id,
          dismissedShareId: null,
        },
        action: {
          kind: "hand-to-thread",
          shareId: share.id,
          thread: targetThread,
          flowKey,
          routeKey: input.route.key,
        },
      };
    }
  }

  const transition = transitionIncomingSharePresentation(state, {
    isShareSheetPresented: false,
    pendingShareId: share.id,
  });
  if (!transition.shareIdToPresent) {
    return { state: transition.state, action: { kind: "none" } };
  }
  if (targetThread !== null) {
    return {
      state: transition.state,
      action: { kind: "open-thread", shareId: transition.shareIdToPresent, thread: targetThread },
    };
  }
  return {
    state: transition.state,
    action: {
      kind: "open-draft",
      shareId: transition.shareIdToPresent,
      ...(share.destination !== undefined ? { destination: share.destination } : {}),
    },
  };
}
