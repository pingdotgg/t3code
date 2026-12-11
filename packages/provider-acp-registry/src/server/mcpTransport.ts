import type { AcpRegistrySettings } from "../settings.ts";

// codex-acp 1.2.0 and pi-acp drop injected HTTP MCP servers, so they stay on the stdio bridge.
const BROKEN_HTTP_MCP_AGENT_IDS = new Set(["codex-acp", "pi-acp"]);
const BROKEN_HTTP_MCP_EXECUTABLES = /^(?:codex-acp|pi-acp)(?:\.(?:exe|cmd|bat))?$/iu;
const BROKEN_HTTP_MCP_ARG_PATTERNS = [/(?:^|[\\/])(?:codex-acp|pi-acp)(?:[\\/@]|$)/iu];

/**
 * Whether an ACP registry or local agent may receive T3's MCP endpoint and user HTTP
 * MCP servers over ACP HTTP when it advertises `mcpCapabilities.http`.
 */
export function prefersHttpMcpTransport(settings: AcpRegistrySettings): boolean {
  if (
    settings.source === "registry" &&
    BROKEN_HTTP_MCP_AGENT_IDS.has(settings.agentId.toLowerCase())
  ) {
    return false;
  }
  const executable = settings.commandPath.split(/[\\/]/u).pop() ?? "";
  if (BROKEN_HTTP_MCP_EXECUTABLES.test(executable)) {
    return false;
  }
  if (
    settings.source === "local" &&
    settings.commandArgs.some((argument) =>
      BROKEN_HTTP_MCP_ARG_PATTERNS.some((pattern) => pattern.test(argument)),
    )
  ) {
    return false;
  }
  return true;
}
