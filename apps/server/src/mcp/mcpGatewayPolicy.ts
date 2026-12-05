import type { ServerSettings, ThreadToolOverrides, ProjectId } from "@t3tools/contracts";

import type { McpGatewayUpstream } from "./McpGateway.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

/** Key order can differ between a read and a copy; values can't. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry as Record<string, unknown>).toSorted(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
      : entry,
  );

/**
 * Whether current settings still give a thread this server, configured exactly as it was routed with. Routes and sign-ins are recorded when a session is
 * prepared; settings and the thread's switches may have changed since.
 */
export const gatewayStillAllows = (
  settings: ServerSettings,
  thread: {
    readonly projectId: ProjectId | null;
    readonly toolOverrides?: ThreadToolOverrides | undefined;
  } | null,
  upstream: McpGatewayUpstream,
): boolean => {
  if (!settings.mcpGatewayEnabled || thread === null) return false;
  const server = resolveAgentTools(settings, thread.projectId, thread.toolOverrides).servers.find(
    (candidate) => candidate.name === upstream.name,
  );
  if (server?.transport.type !== "http") return false;
  // The whole effective configuration, secrets included: a rotated or removed header or client
  // secret ends the route just as a new address does, so a route never outlives its credentials.
  return canonical(server.transport) === canonical(upstream.transport);
};

/**
 * The server the gateway would route this thread to under current settings, for one its session
 * doesn't route yet, such as one an agent just added. Undefined when the gateway wouldn't.
 */
export const gatewayCandidate = (
  settings: ServerSettings,
  thread: Parameters<typeof gatewayStillAllows>[1],
  name: string,
): McpGatewayUpstream | undefined => {
  if (!settings.mcpGatewayEnabled || thread === null) return undefined;
  const server = resolveAgentTools(settings, thread.projectId, thread.toolOverrides).servers.find(
    (candidate) => candidate.name === name,
  );
  return server?.transport.type === "http" &&
    parseCredentialDestination(server.transport.url) !== undefined
    ? { name: server.name, transport: server.transport }
    : undefined;
};
