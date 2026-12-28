import type { RightPanelSurface, StudioSurface, ThreadRightPanelState } from "./rightPanelStore";

/**
 * A Studio tab belongs to the thread whose panel created it. Sharing puts a copy, a surface with
 * the same id that names its `owner`, in another thread's panel; both show the one running app.
 * The copies are the only record of sharing, so closing one stops sharing with that thread.
 */
type PanelsByThreadKey = Readonly<Record<string, ThreadRightPanelState>>;

const isStudio = (surface: RightPanelSurface): surface is StudioSurface =>
  surface.kind === "studio";

/** Whether the owner's panel still holds the tab a copy shows. */
const ownerHolds = (byThreadKey: PanelsByThreadKey, surface: StudioSurface): boolean =>
  surface.owner === undefined ||
  (byThreadKey[surface.owner]?.surfaces.some(
    (candidate) => candidate.id === surface.id && isStudio(candidate) && !candidate.owner,
  ) ??
    false);

/** Keys of the threads whose panels show a copy of `ownerKey`'s tab `surfaceId`. */
export function studioTabSharedWith(
  byThreadKey: PanelsByThreadKey,
  ownerKey: string,
  surfaceId: string,
): string[] {
  return Object.entries(byThreadKey).flatMap(([threadKey, panel]) =>
    panel.surfaces.some(
      (surface) => surface.id === surfaceId && isStudio(surface) && surface.owner === ownerKey,
    )
      ? [threadKey]
      : [],
  );
}

/** Copies whose owner closed the tab, by the panel that shows them. */
export function danglingStudioCopies(
  byThreadKey: PanelsByThreadKey,
): ReadonlyMap<string, ReadonlySet<string>> {
  const dangling = new Map<string, Set<string>>();
  for (const [threadKey, panel] of Object.entries(byThreadKey)) {
    for (const surface of panel.surfaces) {
      if (!isStudio(surface) || ownerHolds(byThreadKey, surface)) continue;
      const ids = dangling.get(threadKey) ?? new Set<string>();
      ids.add(surface.id);
      dangling.set(threadKey, ids);
    }
  }
  return dangling;
}

/** The saved `owner` of a Studio surface, kept only when it names another thread. */
export function decodeStudioSurfaceOwner(surface: object, panelKey: string): string | undefined {
  const { owner } = surface as { readonly owner?: unknown };
  return typeof owner === "string" && owner !== "" && owner !== panelKey ? owner : undefined;
}
