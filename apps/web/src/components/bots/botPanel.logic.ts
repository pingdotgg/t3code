import type { RightPanelSurface } from "../../rightPanelStore";

/**
 * The side-panel tabs a bot's page can show. A browser always; GitHub pull requests and issues
 * (a link clicked in the conversation opens them here, as in a code thread); and, with a
 * conversation open, its subagents and side threads. Anything else (terminal, diff, files,
 * device) needs a code workspace a bot's page doesn't have.
 */
export function botPanelSurfaces(
  surfaces: ReadonlyArray<RightPanelSurface>,
  hasConversation: boolean,
): RightPanelSurface[] {
  return surfaces.filter(
    (surface) =>
      surface.kind === "preview" ||
      surface.kind === "pull-request" ||
      surface.kind === "issue" ||
      (hasConversation &&
        (surface.kind === "subagents" ||
          surface.kind === "thread" ||
          surface.kind === "linked-thread")),
  );
}
