/**
 * A context-agent tab of a thread's right panel: the thread's Goal board, or one board agent's
 * conversation. The panel's thread is the one whose Goal it shows, so the surface names only what.
 */
export type ContextAgentSurface = ContextAgentBoardSurface | ContextAgentAgentSurface;

/** The thread's Goal board: one per thread, opened from the Goal line or the Card agents block. */
export type ContextAgentBoardSurface = {
  id: typeof CONTEXT_AGENT_BOARD_SURFACE_ID;
  kind: "context-agent";
};

/** One board agent's conversation. */
export type ContextAgentAgentSurface = {
  id: `context-agent:agent:${string}`;
  kind: "context-agent";
  /** The engine's subagent id, as the board's agents carry it. */
  subagentId: string;
  /** What the Card agents block called the agent when it was opened. */
  title: string;
};

export type ContextAgentSurfaceTarget = Pick<ContextAgentAgentSurface, "subagentId" | "title">;

const CONTEXT_AGENT_BOARD_SURFACE_ID = "context-agent:board";

export const contextAgentBoardSurface: ContextAgentBoardSurface = {
  id: CONTEXT_AGENT_BOARD_SURFACE_ID,
  kind: "context-agent",
};

export function isContextAgentBoardSurface(
  surface: ContextAgentSurface,
): surface is ContextAgentBoardSurface {
  return surface.id === CONTEXT_AGENT_BOARD_SURFACE_ID;
}

/** One tab per agent, so opening it again focuses it. */
export function contextAgentSurface(target: ContextAgentSurfaceTarget): ContextAgentAgentSurface {
  return {
    id: `context-agent:agent:${encodeURIComponent(target.subagentId)}`,
    kind: "context-agent",
    subagentId: target.subagentId,
    title: target.title,
  };
}

/** A saved context-agent surface with its id rebuilt, or null when its fields are not usable. */
export function decodeContextAgentSurface(surface: object): ContextAgentSurface | null {
  const { id, subagentId, title } = surface as Record<string, unknown>;
  if (id === CONTEXT_AGENT_BOARD_SURFACE_ID) return contextAgentBoardSurface;
  if (typeof subagentId !== "string" || subagentId === "" || typeof title !== "string") {
    return null;
  }
  return contextAgentSurface({ subagentId, title });
}
