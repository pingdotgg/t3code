import { A2UI_MAX_SURFACES_PER_CALL, isA2uiRecord } from "./protocol.ts";

/** Key of the surface references a tool call's output carries. */
export const A2UI_OUTPUT_KEY = "a2uiSurfaces";

const MCP_SURFACE_KEY_PREFIX = "mcp:";

export interface A2uiSurfaceReference {
  /** The server's key for the surface in this thread. */
  readonly surfaceKey: string;
  readonly surfaceId: string;
  readonly generation: number;
  /** Only the call that created a surface shows it; later calls only update it in place. */
  readonly created: boolean;
  /** Set for a surface another MCP server's tool sent. */
  readonly mcp?: { readonly server: string; readonly tool: string };
  /** Named from a running call's input, before its result says which generation it made. */
  readonly pending?: true;
}

/** Third-party surfaces live under their server's name, so one server cannot reach another's. */
export const mcpSurfaceKey = (server: string, surfaceId: string) =>
  `${MCP_SURFACE_KEY_PREFIX}${server}/${surfaceId}`;

const isMcpSurfaceKey = (surfaceKey: string) => surfaceKey.startsWith(MCP_SURFACE_KEY_PREFIX);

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
