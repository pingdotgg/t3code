import type { ResolvedMcpServer, ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";

import type { StdioServer } from "./StdioMcp.ts";
import type { McpGatewayUpstream } from "./McpGateway.ts";
import { REFERENCE } from "./mcpEnvironmentReferences.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const MAX_FALLBACK_ASSIGNMENT_VARS = 8;

const testTemplateAssignment = (
  template: string,
  matches: ReadonlyArray<RegExpExecArray>,
  emptyVars: ReadonlySet<string>,
  value: string,
) => {
  const capturedNames: Array<string> = [];
  // Set, such a variable is never empty: empty takes the fallback, which `emptyVars` covers.
  const withFallback = new Set(
    matches.filter((match) => match[2] !== undefined).map((match) => match[1]!),
  );
  let pattern = "^";
  let last = 0;
  for (const match of matches) {
    const index = match.index;
    const name = match[1]!;
    const fallback = match[2];
    pattern += escapeRegExp(template.slice(last, index));
    if (emptyVars.has(name)) {
      pattern += escapeRegExp(fallback ?? "");
    } else {
      const seen = capturedNames.indexOf(name);
      if (seen === -1) {
        capturedNames.push(name);
        pattern += withFallback.has(name) ? "([\\s\\S]+?)" : "([\\s\\S]*?)";
      } else {
        // Isolate backreferences so a following digit cannot fuse into an octal escape or wrong group.
        pattern += `(?:\\${seen + 1})`;
      }
    }
    last = index + match[0].length;
  }
  return new RegExp(`${pattern}${escapeRegExp(template.slice(last))}$`).test(value);
};

/** Whether `value` is `template` with each `${NAME}` filled in, one name always the same text. */
const fillsTemplate = (template: string, value: string) => {
  if (!template.includes("${")) return template === value;
  const matches = [...template.matchAll(REFERENCE)];
  if (matches.length === 0) return template === value;

  const fallbackVars: Array<string> = [];
  for (const match of matches) {
    const name = match[1]!;
    if (match[2] !== undefined && !fallbackVars.includes(name)) {
      fallbackVars.push(name);
    }
  }
  // Every variable set is always tried. Past the limit the unset combinations are not, so such
  // a route is revoked rather than kept on a looser match.
  if (testTemplateAssignment(template, matches, new Set(), value)) return true;
  if (fallbackVars.length > MAX_FALLBACK_ASSIGNMENT_VARS) return false;
  const count = 1 << fallbackVars.length;
  for (let mask = 1; mask < count; mask += 1) {
    const emptyVars = new Set<string>();
    for (let bit = 0; bit < fallbackVars.length; bit += 1) {
      if ((mask & (1 << bit)) !== 0) emptyVars.add(fallbackVars[bit]!);
    }
    if (testTemplateAssignment(template, matches, emptyVars, value)) return true;
  }
  return false;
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
 * The configuration, `${NAME}` references unexpanded, under which current settings still give a
 * thread this server exactly as it was routed; undefined when they don't. Routes and sign-ins are
 * recorded when a session is prepared; settings and the thread's switches may have changed since.
 */
export const gatewayConfiguration = (
  settings: ServerSettings,
  thread: {
    readonly projectId: ProjectId | null;
    readonly toolOverrides?: ThreadToolOverrides | undefined;
  } | null,
  upstream: McpGatewayUpstream | StdioServer,
): ResolvedMcpServer["transport"] | undefined => {
  if (thread === null) return undefined;
  const tools = resolveAgentTools(settings, thread.projectId, thread.toolOverrides);
  const server = tools.servers.find((candidate) => candidate.name === upstream.name);
  if (!server) return undefined;
  // The whole effective configuration, secrets included: a rotated or removed header or client
  // secret ends the route just as a new address does, so a route never outlives its credentials.
  // Routes hold the expanded config sessions use; settings keep the `${NAME}` references.
  return expandsTo(server.transport, upstream.transport) ? server.transport : undefined;
};

export const gatewayStillAllows = (...args: Parameters<typeof gatewayConfiguration>): boolean =>
  gatewayConfiguration(...args) !== undefined;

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
  if (thread === null) return undefined;
  const server = resolveAgentTools(settings, thread.projectId, thread.toolOverrides).servers.find(
    (candidate) => candidate.name === name,
  );
  return server?.transport.type === "http"
    ? { name: server.name, transport: server.transport }
    : undefined;
};
