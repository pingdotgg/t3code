import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { StudioAppId } from "@t3tools/contracts/studio";

import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import {
  shareStudioTab,
  studioScopeSharedWith,
  studioShareCandidates,
  studioTabOfScope,
  stopSharingStudioTab,
} from "./studioSharing";
import { openStudioTab, studioSurfaceScope } from "./studioTabs";

/** Studio's Labs setting for a thread's environment, read outside React (shortcuts). */
export function isStudioEnabledForThread(threadRef: ScopedThreadRef): boolean {
  return (
    appAtomRegistry.get(environmentPresentations.serverConfigsAtom).get(threadRef.environmentId)
      ?.settings.studioEnabled === true
  );
}

/** Shows a Studio tab beside a thread, switched to `appId` when given; see `openStudioTab`. */
export function openStudioForThread(threadRef: ScopedThreadRef, appId?: StudioAppId): void {
  void openStudioTab(threadRef, appId === undefined ? {} : { appId });
}

/** What the palette offers for sharing the Studio tab a thread's panel has selected. */
export type StudioSharePaletteEntry =
  | { readonly kind: "share"; readonly target: ScopedThreadRef; readonly title: string }
  | { readonly kind: "stop"; readonly target: ScopedThreadRef; readonly title: string }
  | { readonly kind: "leave"; readonly ownerTitle: string };

/**
 * Sharing entries for the Studio tab selected in `threadRef`'s panel: the owner shares it or stops
 * sharing it, a thread it is shared with can take it out of its panel. Empty without one.
 */
export function studioSharePaletteEntries(threadRef: ScopedThreadRef): {
  readonly scope: string | null;
  readonly entries: ReadonlyArray<StudioSharePaletteEntry>;
} {
  const host = rightPanelHostRef(threadRef);
  const { byThreadKey } = useRightPanelStore.getState();
  const panel = selectThreadRightPanelState(byThreadKey, host);
  const surface = panel.surfaces.find((candidate) => candidate.id === panel.activeSurfaceId);
  if (surface?.kind !== "studio") return { scope: null, entries: [] };
  const scope = studioSurfaceScope(host, surface);
  const tab = studioTabOfScope(scope);
  if (tab === null) return { scope: null, entries: [] };
  const titleOf = (ref: ScopedThreadRef) => readThreadShell(ref)?.title ?? ref.threadId;
  if (surface.owner) {
    return { scope, entries: [{ kind: "leave", ownerTitle: titleOf(tab.owner) }] };
  }
  const sharedWith = studioScopeSharedWith(byThreadKey, scope);
  return {
    scope,
    entries: [
      ...studioShareCandidates(tab.owner, sharedWith).map((shell): StudioSharePaletteEntry => ({
        kind: "share",
        target: { environmentId: shell.environmentId, threadId: shell.id },
        title: shell.title,
      })),
      ...sharedWith.map((target): StudioSharePaletteEntry => ({
        kind: "stop",
        target,
        title: titleOf(target),
      })),
    ],
  };
}

/** Runs a palette sharing entry for the tab at `scope`, as seen from `threadRef`'s panel. */
export function runStudioSharePaletteEntry(
  threadRef: ScopedThreadRef,
  scope: string,
  entry: StudioSharePaletteEntry,
): void {
  if (entry.kind === "share") shareStudioTab(scope, entry.target);
  else if (entry.kind === "stop") stopSharingStudioTab(scope, entry.target);
  else stopSharingStudioTab(scope, rightPanelHostRef(threadRef));
}
