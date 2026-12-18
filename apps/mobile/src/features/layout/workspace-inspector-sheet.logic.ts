import type { InspectorContent } from "./inspector-panes";

const BOT_MISSION_PANE_KEY = "mission";

function isBotMissionInspector(content: Pick<InspectorContent, "active" | "panes"> | undefined) {
  return (
    content?.active === BOT_MISSION_PANE_KEY ||
    content?.panes.some((pane) => pane.key === BOT_MISSION_PANE_KEY) === true
  );
}

/**
 * Android sizes a formSheet's container to its largest detent and offsets it to the initial one,
 * so a drawer pinned to the container's bottom can land below the visible sheet. The Bot mission
 * pane uses one large detent on Android so the container and visible sheet have the same height.
 */
export function workspaceInspectorSheetDetents(
  content: Pick<InspectorContent, "active" | "panes"> | undefined,
  platform: string,
): number[] {
  if (platform === "android" && isBotMissionInspector(content)) return [0.9];
  return [0.6, platform === "ios" ? 1 : 0.95];
}
