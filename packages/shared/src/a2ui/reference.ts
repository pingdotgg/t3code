import { A2UI_MAX_SURFACES_PER_CALL, isA2uiRecord } from "./protocol.ts";

/** Key of the surface references a tool call's output carries. */
export const A2UI_OUTPUT_KEY = "a2uiSurfaces";

const MCP_SURFACE_KEY_PREFIX = "mcp:";

export interface A2uiSurfaceReference {
  /** The server's key for the surface in this thread. */
  readonly surfaceKey: string;
  readonly surfaceId: string;
  readonly generation: number;
  /** The creating call shows the surface; later calls update it in place (see `a2uiCardFilter`). */
  readonly created: boolean;
  /** Set for a surface another MCP server's tool sent. */
  readonly mcp?: { readonly server: string; readonly tool: string };
  /** Named from a running call's input, before its result says which generation it made. */
  readonly pending?: true;
}

/** Third-party surfaces live under their server's name, so one server cannot reach another's. */
export const mcpSurfaceKey = (server: string, surfaceId: string) =>
  `${MCP_SURFACE_KEY_PREFIX}${server}/${surfaceId}`;

export const isMcpSurfaceKey = (surfaceKey: string) =>
  surfaceKey.startsWith(MCP_SURFACE_KEY_PREFIX);

/**
 * Which references in timeline order get a card: one per surface generation, at the creating call,
 * or at the first loaded update when the creating call is outside the loaded history.
 */
export function a2uiCardFilter(shownBefore: Iterable<A2uiSurfaceReference> = []) {
  const shown = new Set<string>();
  const show = (surface: A2uiSurfaceReference): boolean => {
    if (surface.pending === true) return true;
    const key = `${surface.surfaceKey}\u0000${surface.generation}`;
    if (!surface.created && shown.has(key)) return false;
    shown.add(key);
    return true;
  };
  for (const surface of shownBefore) show(surface);
  return show;
}

const boundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

export function readA2uiSurfaceReferences(
  value: unknown,
): ReadonlyArray<A2uiSurfaceReference> | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > A2UI_MAX_SURFACES_PER_CALL) {
    return undefined;
  }
  const references: A2uiSurfaceReference[] = [];
  for (const entry of value) {
    if (!isA2uiRecord(entry)) return undefined;
    const { surfaceKey, surfaceId, generation, created, mcp } = entry;
    if (
      !boundedString(surfaceKey, 512) ||
      !boundedString(surfaceId, 256) ||
      !Number.isSafeInteger(generation) ||
      (generation as number) < 0 ||
      typeof created !== "boolean"
    ) {
      return undefined;
    }
    const origin =
      isA2uiRecord(mcp) && boundedString(mcp.server, 256) && boundedString(mcp.tool, 256)
        ? { server: mcp.server, tool: mcp.tool }
        : undefined;
    // A third-party key must be its own server's, and a T3 key never looks like one.
    if (
      origin === undefined
        ? isMcpSurfaceKey(surfaceKey)
        : surfaceKey !== mcpSurfaceKey(origin.server, surfaceId)
    ) {
      return undefined;
    }
    references.push({
      surfaceKey,
      surfaceId,
      generation: generation as number,
      created,
      ...(origin === undefined ? {} : { mcp: origin }),
    });
  }
  return references;
}
