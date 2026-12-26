// Ids are stored in client settings, so never rename one.
export const TIMELINE_MINIMAP_MESSAGE_KINDS = [
  "user",
  "agent",
  "automation",
  "guest",
  "t3code",
] as const;

export type TimelineMinimapMessageKind = (typeof TIMELINE_MINIMAP_MESSAGE_KINDS)[number];
export type TimelineMinimapVisibility = Readonly<Record<TimelineMinimapMessageKind, boolean>>;

export function resolveTimelineMinimapVisibility(
  items: Readonly<Record<string, boolean>>,
): TimelineMinimapVisibility {
  return Object.fromEntries(
    TIMELINE_MINIMAP_MESSAGE_KINDS.map((kind) => [
      kind,
      Object.hasOwn(items, kind) ? (items[kind] ?? true) : true,
    ]),
  ) as Record<TimelineMinimapMessageKind, boolean>;
}

/** Stores only hidden kinds, so new kinds stay shown by default. */
export function setTimelineMinimapItem(
  items: Readonly<Record<string, boolean>>,
  kind: TimelineMinimapMessageKind,
  visible: boolean,
): Record<string, boolean> {
  const { [kind]: _previous, ...rest } = items;
  return visible ? rest : { ...rest, [kind]: false };
}

export function isDefaultTimelineMinimapVisibility(visibility: TimelineMinimapVisibility): boolean {
  return TIMELINE_MINIMAP_MESSAGE_KINDS.every((kind) => visibility[kind]);
}
