import type { ServerSettings, ThreadToolOverrides, ProjectId } from "@t3tools/contracts";

import type { McpGatewayUpstream } from "./McpGateway.ts";
import { REFERENCE } from "./mcpEnvironmentReferences.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `value` is `template` with each `${NAME}` filled in, one name always the same text. */
const fillsTemplate = (template: string, value: string) => {
  if (!template.includes("${")) return template === value;
  const names: Array<string> = [];
  let pattern = "^";
  let last = 0;
  for (const match of template.matchAll(REFERENCE)) {
    pattern += escapeRegExp(template.slice(last, match.index));
    const seen = names.indexOf(match[1]!);
    if (seen === -1) names.push(match[1]!);
    pattern += seen === -1 ? "([\\s\\S]*?)" : `\\${seen + 1}`;
    last = match.index + match[0].length;
  }
  return new RegExp(`${pattern}${escapeRegExp(template.slice(last))}$`).test(value);
};

/**
 * Whether a routed config is the configured one with its `${NAME}` references expanded, as a
 * session expands them. Key order can differ between a read and a copy; values can't.
 */
const expandsTo = (configured: unknown, routed: unknown): boolean => {
  if (typeof configured === "string") {
    return typeof routed === "string" && fillsTemplate(configured, routed);
  }
  if (Array.isArray(configured)) {
    return (
      Array.isArray(routed) &&
      configured.length === routed.length &&
      configured.every((entry, index) => expandsTo(entry, routed[index]))
    );
  }
  if (configured !== null && typeof configured === "object") {
    if (routed === null || typeof routed !== "object" || Array.isArray(routed)) return false;
    const left = configured as Record<string, unknown>;
    const right = routed as Record<string, unknown>;
    const keys = Object.keys(left).filter((key) => left[key] !== undefined);
    return (
      keys.length === Object.keys(right).filter((key) => right[key] !== undefined).length &&
      keys.every((key) => expandsTo(left[key], right[key]))
    );
  }
  return configured === routed;
};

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
  // Routes hold the expanded config sessions use; settings keep the `${NAME}` references.
  const { allowedTools, ...configured } = server.transport;
  const { allowedTools: routedTools, ...routed } = upstream.transport;
  return (
    JSON.stringify(allowedTools) === JSON.stringify(routedTools) && expandsTo(configured, routed)
  );
};

/**
 * The server the gateway would route this thread to under current settings, for one its session
 * doesn't route yet, such as one an agent just added. Undefined when the gateway wouldn't. Its
 * address may still hold `${NAME}` references; callers check it once they are expanded.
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
  return server?.transport.type === "http"
    ? { name: server.name, transport: server.transport }
    : undefined;
};
