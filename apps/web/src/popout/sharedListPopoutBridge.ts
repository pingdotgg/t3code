import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  IssueListEntry,
  PullRequestAction,
  PullRequestListEntry,
  PullRequestSummary,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

import type { PullRequestTabStatusSeed } from "~/components/RightPanelTabs";
import type { IssueSurface, PullRequestSurface, RightPanelSurface } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export interface SharedListPopoutBridge {
  readonly pullRequestStatusSeeds?: Readonly<Record<string, PullRequestTabStatusSeed>>;
  readonly refreshToken?: number;
  readonly getPullRequestListEntry?: (surface: PullRequestSurface) => PullRequestListEntry | null;
  readonly getIssueListEntry?: (surface: IssueSurface) => IssueListEntry | null;
  readonly onPullRequestActed?: (
    surface: PullRequestSurface,
    action?: PullRequestAction,
    phase?: "sent" | "done" | "failed",
    reply?: PullRequestSummary,
  ) => void;
  readonly onGuideShown?: () => void;
  readonly syncSurfaceInUrl?: (surface: RightPanelSurface | null) => void;
}

const sharedListPopoutBridgeByKeyAtom = Atom.make<Readonly<Record<string, SharedListPopoutBridge>>>(
  {},
).pipe(Atom.keepAlive);

export function useRegisterSharedListPopoutBridge(
  panelRef: ScopedThreadRef | null,
  bridge: SharedListPopoutBridge | null,
): void {
  const key = panelRef ? scopedThreadKey(panelRef) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs mounted list-page callbacks and list seeds to the popped-out shared right panel
  useEffect(() => {
    if (!key || !bridge) return;
    appAtomRegistry.update(sharedListPopoutBridgeByKeyAtom, (current) => ({
      ...current,
      [key]: bridge,
    }));
  }, [key, bridge]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes this list page's popout bridge on unmount
  useEffect(() => {
    if (!key) return;
    return () => {
      appAtomRegistry.update(sharedListPopoutBridgeByKeyAtom, (current) => {
        if (!(key in current)) return current;
        const next: Record<string, SharedListPopoutBridge> = { ...current };
        delete next[key];
        return next;
      });
    };
  }, [key]);
}

export function useSharedListPopoutBridge(
  panelRef: ScopedThreadRef,
): SharedListPopoutBridge | null {
  const key = scopedThreadKey(panelRef);
  return useAtomValue(sharedListPopoutBridgeByKeyAtom, (record) => record[key] ?? null);
}
