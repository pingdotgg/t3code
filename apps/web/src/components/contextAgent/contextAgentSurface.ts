/**
 * A context-agent board agent's conversation as a right panel tab. The panel's thread is the one
 * whose Goal runs the agent, so the surface only names the agent.
 */
export type ContextAgentSurface = {
  id: `context-agent:agent:${string}`;
  kind: "context-agent";
  /** The engine's subagent id, as the board's agents carry it. */
  subagentId: string;
  /** What the Card agents block called the agent when it was opened. */
  title: string;
};

export type ContextAgentSurfaceTarget = Pick<ContextAgentSurface, "subagentId" | "title">;

/** One tab per agent, so opening it again focuses it. */
export function contextAgentSurface(target: ContextAgentSurfaceTarget): ContextAgentSurface {
  return {
    id: `context-agent:agent:${encodeURIComponent(target.subagentId)}`,
    kind: "context-agent",
    subagentId: target.subagentId,
    title: target.title,
  };
}

/** A saved context-agent surface with its id rebuilt, or null when its fields are not usable. */
export function decodeContextAgentSurface(surface: object): ContextAgentSurface | null {
  const { subagentId, title } = surface as Record<string, unknown>;
  if (typeof subagentId !== "string" || subagentId === "" || typeof title !== "string") {
    return null;
  }
  return contextAgentSurface({ subagentId, title });
}
