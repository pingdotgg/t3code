import type { ToolActivityIcon, ToolActivitySource } from "@dume/contracts/providerRuntime";
import {
  isDumeMcpServerName,
  resolveDumeMcpToolDefinition,
} from "@dume/shared/dumeMcpToolPresentation";

export function normalizeMcpText(value: unknown, maxLength = 160): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/\s+/gu, " ");
  return text.length > 0 && text.length <= maxLength ? text : undefined;
}

export function normalizeMcpHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.href.length <= 4096
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function mcpToolPresentation(input: {
  readonly toolName?: unknown;
  readonly serverName?: unknown;
  readonly title?: unknown;
  readonly serverDisplayName?: unknown;
  readonly iconUrl?: unknown;
  readonly iconUrlDark?: unknown;
  readonly source?: unknown;
}): {
  readonly title?: string;
  readonly toolIcon?: ToolActivityIcon;
  readonly toolSource?: ToolActivitySource;
} {
  const source =
    typeof input.source === "object" && input.source !== null ? input.source : undefined;
  const qualified =
    typeof input.toolName === "string" ? /^mcp__(.+?)__(.+)$/i.exec(input.toolName) : null;
  const server = normalizeMcpText(input.serverName ?? qualified?.[1] ?? input.serverDisplayName);
  const tool = normalizeMcpText(qualified?.[2] ?? input.toolName);
  if (server && tool && resolveDumeMcpToolDefinition(`${server}.${tool}`)) return {};
  const title =
    normalizeMcpText(input.title) ??
    (server && tool ? normalizeMcpText(tool.replace(/[_-]+/gu, " ")) : undefined);
  // Dum-E's own tools are never a third-party integration, even ones the summary registry lacks.
  if (!server || isDumeMcpServerName(server)) return title ? { title } : {};
  const name =
    normalizeMcpText(input.serverDisplayName) ??
    normalizeMcpText(source && Reflect.get(source, "name")) ??
    normalizeMcpText(server.replace(/[_-]+/gu, " ")) ??
    server;
  const logoUrl =
    normalizeMcpHttpUrl(input.iconUrl) ??
    normalizeMcpHttpUrl(source && Reflect.get(source, "logoUrl"));
  const logoUrlDark =
    normalizeMcpHttpUrl(input.iconUrlDark) ??
    normalizeMcpHttpUrl(source && Reflect.get(source, "logoUrlDark"));
  const icon = logoUrl
    ? { _tag: "themed-logo" as const, logoUrl, ...(logoUrlDark ? { logoUrlDark } : {}) }
    : undefined;
  return {
    ...(title ? { title } : {}),
    ...(icon ? { toolIcon: icon } : {}),
    toolSource: {
      key: `mcp:${server.toLowerCase()}`,
      name,
      kind: "integration",
      ...(icon ? { icon } : {}),
    },
  };
}

const STREAMED_TOOL_FIELD_PATTERN =
  /(?:[{,]\s*)"(file_path|notebook_path|path|filename|fileName|command|cmd|script|pattern|glob|query|url)"\s*:\s*"((?:[^"\\]|\\.)*)"/gu;
export const STREAMED_TOOL_JSON_SCAN_LIMIT = 2048;

function isTopLevelJsonOffset(source: string, offset: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i <= offset; i += 1) {
    const ch = source[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
  }
  return !inString && depth === 1;
}

export function extractStreamedToolField(partialJson: string): Record<string, string> | null {
  for (const match of partialJson.matchAll(STREAMED_TOOL_FIELD_PATTERN)) {
    if (!isTopLevelJsonOffset(partialJson, match.index)) continue;
    try {
      const value = JSON.parse(`"${match[2]}"`);
      if (typeof value === "string" && value.trim().length > 0) return { [match[1]!]: value };
    } catch {
      // Incomplete escape; wait for the full tool frame.
    }
  }
  return null;
}
