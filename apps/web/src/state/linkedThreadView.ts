import { useAtom, useAtomSet, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  connectLinkedEnvironment,
  type LinkedThreadOpen,
  resolveLinkedThreadOpen,
} from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { TurnItemSource } from "../components/chat/timelineRowContext";
import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { connectPairing, reachesEnvironment } from "../connection/onboarding";
import { openLinkedThreadRead } from "../lib/sideChatPane";
import type { LinkedThreadSurface } from "../linkedThreadSurface";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { buildThreadRouteParams } from "../threadRoutes";
import { readEnvironment, useEnvironmentConnected, useEnvironmentLabel } from "./environments";
import { peerLinkEnvironment, useLinkedEnvironments } from "./peerLinks";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

/**
 * Whether this client opens a thread on `environmentId` directly, or read-only through
 * `viaEnvironmentId`, which links there. A saved environment whose link is gone opens directly.
 */
export function useLinkedThreadOpen(
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId | null,
): Exclude<LinkedThreadOpen, "unavailable"> {
  const saved = useEnvironmentLabel(environmentId) !== null;
  const connected = useEnvironmentConnected(environmentId);
  const asks = environmentId !== null && environmentId !== viaEnvironmentId && !connected;
  const links = useLinkedEnvironments(asks ? viaEnvironmentId : null, environmentId ?? undefined);
  if (environmentId === null) return "direct";
  const resolved = resolveLinkedThreadOpen({
    environmentId,
    viaEnvironmentId,
    own: saved ? { connected } : undefined,
    linked: links.has(environmentId),
  });
  return resolved === "direct" ? "direct" : "linked";
}

/**
 * How a click opens a thread `panelRef` says is on a linked environment: in place when this client
 * is connected there, else read-only through `panelRef`'s environment, in its right panel or on
 * the main screen as the click asks.
 */
export function useLinkedThreadOpener(
  panelRef: ScopedThreadRef,
  thread:
    | {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly label: string;
      }
    | undefined,
  title: string | null,
): {
  readonly mode: Exclude<LinkedThreadOpen, "unavailable">;
  readonly open: (intent: SideThreadOpenIntent) => void;
} | null {
  const navigate = useNavigate();
  const viaEnvironmentId = panelRef.environmentId;
  const ownLabel = useEnvironmentLabel(thread?.environmentId ?? null);
  const mode = useLinkedThreadOpen(viaEnvironmentId, thread?.environmentId ?? null);
  if (thread === undefined) return null;
  return {
    mode,
    open: (intent) => {
      if (mode === "linked") {
        openLinkedThreadRead({
          panelRef,
          target: {
            viaEnvironmentId,
            environmentId: thread.environmentId,
            threadId: thread.threadId,
            label: ownLabel ?? thread.label,
            title,
          },
          intent,
          navigate,
        });
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.threadId)),
      });
    },
  };
}

/**
 * `useLinkedThreadOpen` for a link that never asked whether `viaEnvironmentId` links to the thread's
 * environment, such as the name of a message's sender: it asks when the link is clicked.
 * "unavailable" does not say a link was removed: a thread that came from there needed none back.
 */
export async function readLinkedThreadOpen(
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
): Promise<LinkedThreadOpen> {
  if (environmentId === viaEnvironmentId) return "direct";
  const own = readEnvironment(environmentId);
  if (own?.connection.phase === "connected") return "direct";
  // Unanswered, the read-only view says why.
  if (own === null && readEnvironment(viaEnvironmentId)?.connection.phase !== "connected") {
    return "linked";
  }
  peerLinkEnvironment.refreshNamesLacking(appAtomRegistry, viaEnvironmentId, [environmentId]);
  const names = await executeAtomQuery(
    appAtomRegistry,
    peerLinkEnvironment.names({ environmentId: viaEnvironmentId, input: {} }),
    { label: "linked thread open", reportFailure: false },
  );
  if (names._tag !== "Success") return own === null ? "linked" : "direct";
  return resolveLinkedThreadOpen({
    environmentId,
    viaEnvironmentId,
    own: own === null ? undefined : { connected: false },
    linked: names.value.links.some((link) => link.environmentId === environmentId),
  });
}

type TabKey = readonly [
  /** Null on the main screen, where no tab shows the title. */
  panelEnvironmentId: EnvironmentId | null,
  panelThreadId: ThreadId | null,
  surfaceId: string,
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
];

const targetOf = (
  surface: Pick<LinkedThreadSurface, "viaEnvironmentId" | "environmentId" | "threadId">,
) => ({
  environmentId: surface.viaEnvironmentId,
  input: { environmentId: surface.environmentId, threadId: surface.threadId },
});

/**
 * One tab's stream, and the write that keeps the tab's title to the thread's own. An atom read
 * runs during render, where React warns about updating the tab bar, so the write stays out of it.
 */
const tabView = Atom.family((key: string) => {
  const [panelEnvironmentId, panelThreadId, surfaceId, viaEnvironmentId, environmentId, threadId] =
    JSON.parse(key) as TabKey;
  const panelRef =
    panelEnvironmentId === null || panelThreadId === null
      ? null
      : scopeThreadRef(panelEnvironmentId, panelThreadId);
  const view = peerLinkEnvironment.threadView(
    targetOf({ viaEnvironmentId, environmentId, threadId }),
  );
  return {
    view,
    syncTitle(live: Atom.Type<typeof view>) {
      const title = AsyncResult.getOrElse(live, () => null)?.thread.projection?.thread.title;
      if (title && panelRef !== null) {
        useRightPanelStore.getState().setLinkedThreadTitle(panelRef, surfaceId, title);
      }
    },
  };
});

const inactiveView = Atom.make(AsyncResult.initial<never, never>(false));

/**
 * The thread of `surface`, streamed through the environment that links to it, for the tab in
 * `panelRef`'s panel or, with null, the main screen. The stream runs only while `visible`; what
 * it last showed stays.
 */
export function useLinkedThreadView(
  panelRef: ScopedThreadRef | null,
  surface: Pick<LinkedThreadSurface, "id" | "viaEnvironmentId" | "environmentId" | "threadId">,
  visible: boolean,
) {
  const key: TabKey = [
    panelRef?.environmentId ?? null,
    panelRef?.threadId ?? null,
    surface.id,
    surface.viaEnvironmentId,
    surface.environmentId,
    surface.threadId,
  ];
  const tab = tabView(JSON.stringify(key));
  const live = useEnvironmentQuery(visible ? tab.view : null);
  useAtomSubscribe(visible && panelRef !== null ? tab.view : inactiveView, tab.syncTitle, {
    immediate: true,
  });
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(targetOf(surface)));
  return {
    view,
    /** `view` is what was kept: this stream has not answered yet. */
    syncing: !live.isSuccess && live.failure === null,
    /** Why the stream is not running: it ended, or it waits to ask again. */
    error: live.failure ?? view?.error ?? null,
    /** Asks again now. */
    retry: live.refresh,
  };
}

/** A linked environment the add-environment dialog opens for, with what is known about it filled in. */
export interface AddEnvironmentPrefill {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly host: string | null;
}

export const addEnvironmentPrefillAtom = Atom.make<AddEnvironmentPrefill | null>(null).pipe(
  Atom.withLabel("add-environment-prefill"),
);

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" | "connecting" }
  | { readonly phase: "unreachable"; readonly label: string }
  /** The user pairs with a code of their own; `prefill` reopens the dialog for it. */
  | { readonly phase: "manual"; readonly prefill: AddEnvironmentPrefill };

// Kept like the tab's reads, so the tab still says what happened after a visit to Settings.
const linkedEnvironmentConnectAtom = Atom.family((key: string) =>
  Atom.make<LinkedEnvironmentConnectState>({ phase: "idle" }).pipe(
    Atom.setIdleTTL(5 * 60_000),
    Atom.withLabel(`linked-environment-connect:${key}`),
  ),
);

/**
 * Connects this client to the environment `surface`'s thread lives in. One step when the linking
 * environment can get a pairing for this client: the thread then opens there, in place of the
 * read-only view. Otherwise the add-environment dialog opens for that machine. `panelRef` is the
 * thread whose panel shows the read, or null on the main screen.
 */
export function useConnectLinkedEnvironment(
  panelRef: ScopedThreadRef | null,
  surface: LinkedThreadSurface,
) {
  const navigate = useNavigate();
  const router = useRouter();
  const setPrefill = useAtomSet(addEnvironmentPrefillAtom);
  const mayPair = useAtomValue(
    peerLinkEnvironment.pairClient.permissionAtom(surface.viaEnvironmentId),
  );
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairing, quiet);
  const [state, setState] = useAtom(
    linkedEnvironmentConnectAtom(
      `${panelRef === null ? "main" : scopedThreadKey(panelRef)}:${surface.id}`,
    ),
  );
  const addWithCode = (prefill: AddEnvironmentPrefill) => {
    setPrefill(prefill);
    void navigate({ to: "/settings/connections" });
  };
  /** `unasked` leaves a pairing code to the notice's button instead of opening Settings. */
  const connect = async (options?: { readonly unasked?: boolean }) => {
    setState({ phase: "connecting" });
    const startedOn = router.state.location.href;
    let tabClosed = false;
    // A tab can close and reopen with the same ID while pairing is in flight.
    const stopWatchingTab =
      panelRef === null
        ? undefined
        : useRightPanelStore.subscribe((state) => {
            const { surfaces } = selectThreadRightPanelState(state.byThreadKey, panelRef);
            if (!surfaces.some((tab) => tab.id === surface.id)) tabClosed = true;
          });
    // Pairing takes a moment; a user who has gone elsewhere since is not moved again.
    const stayed = () =>
      !tabClosed &&
      router.state.location.href === startedOn &&
      (panelRef === null ||
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panelRef)?.id ===
          surface.id);
    const outcome = await connectLinkedEnvironment({
      label: surface.label,
      requestPairing: async () => {
        // Without it the linking environment refuses; the user can still pair by hand.
        if (!mayPair) return null;
        const result = await requestPairing({
          environmentId: surface.viaEnvironmentId,
          input: { environmentId: surface.environmentId },
        });
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await reaches({ host, environmentId: surface.environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await pair({
          host,
          pairingCode,
          expectedEnvironmentId: surface.environmentId,
        });
        return result._tag === "Success";
      },
    }).finally(stopWatchingTab);
    if (outcome.type === "unreachable") {
      setState({ phase: "unreachable", label: outcome.label });
      return outcome;
    }
    if (outcome.type === "connected") {
      setState({ phase: "idle" });
      if (tabClosed) return outcome;
      const shouldNavigate = stayed();
      // The thread opens where every thread on a connected environment does, so its tab is done.
      if (panelRef !== null) useRightPanelStore.getState().closeSurface(panelRef, surface.id);
      if (!shouldNavigate) return outcome;
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(surface.environmentId, surface.threadId)),
        // The read-only page has nothing left to go back to.
        replace: panelRef === null,
      });
      return outcome;
    }
    const prefill = {
      environmentId: surface.environmentId,
      label: outcome.label,
      host: outcome.host,
    };
    setState({ phase: "manual", prefill });
    if (stayed() && options?.unasked !== true) addWithCode(prefill);
    return outcome;
  };
  return { state, connect, addWithCode };
}

/** Where a linked thread's expanded rows read an item in full: through the linking environment. */
export const linkedThreadItemSource = (
  target: Pick<LinkedThreadSurface, "viaEnvironmentId" | "environmentId">,
): TurnItemSource => ({
  detail: (input) =>
    peerLinkEnvironment.threadItem({
      environmentId: target.viaEnvironmentId,
      input: { environmentId: target.environmentId, ...input },
    }),
});
