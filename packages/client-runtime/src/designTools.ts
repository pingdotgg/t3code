import type {
  ExecutionEnvironmentPlatform,
  McpServerConfig,
  McpServerTransport,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { msg } from "gt-i18n";

export const DESIGN_TOOL_PRESETS = [
  {
    name: "paper-hosted",
    title: msg("Paper hosted"),
    transport: { type: "http", url: "https://mcp.paper.design", headers: [] },
  },
  {
    name: "paper-desktop",
    title: msg("Paper Desktop"),
    app: "Paper Desktop",
    transport: { type: "stdio", command: "paper", args: ["mcp"], env: [] },
  },
  { name: "pen", title: msg("Pen"), app: "Pen", args: ["--app", "desktop"] },
] as const;

export type DesignToolPreset = (typeof DESIGN_TOOL_PRESETS)[number];

export const DESIGN_TOOL_SEARCH_TERMS = [
  ...DESIGN_TOOL_PRESETS.map((preset) => preset.title),
  "Pencil",
  "MCP",
];

export const DESIGN_TOOL_STATUS = {
  missing: msg("Not added"),
  enabled: msg("On", { $context: "design tool enabled" }),
  disabled: msg("Off", { $context: "design tool disabled" }),
  custom: msg("Configured by you"),
} as const;

export function designToolTransport(
  preset: DesignToolPreset,
  { os, arch }: ExecutionEnvironmentPlatform,
): McpServerTransport | null {
  if (preset.name !== "pen") return preset.transport;
  if (os === "unknown" || arch === "other") return null;
  const suffix = os === "windows" ? ".exe" : "";
  return {
    type: "stdio",
    command: `mcp-server-${os}-${arch}${suffix}`,
    args: preset.args,
    env: [],
  };
}

export function designToolStatus(
  saved: McpServerConfig | undefined,
  transport: McpServerTransport | null,
): keyof typeof DESIGN_TOOL_STATUS {
  if (!saved) return "missing";
  if (!Equal.equals(saved.transport, transport)) return "custom";
  return saved.enabled ? "enabled" : "disabled";
}

export function designToolDescription(
  preset: DesignToolPreset,
  transport: McpServerTransport | null,
  environment: string,
  status: keyof typeof DESIGN_TOOL_STATUS,
) {
  if (status === "custom") return msg("Environment: {environment}", { environment });
  if (transport === null)
    return msg("Pen isn’t available for {environment}’s platform.", { environment });
  if (preset.name === "paper-hosted" || transport.type === "http") {
    return msg(
      "Connect from {environment} to Paper’s hosted service. Paper Desktop can stay closed.",
      { environment },
    );
  }
  return msg(
    "Open {app} with a design file on {environment}. Make {command} available on that machine’s PATH.",
    {
      app: preset.app,
      command: transport.command,
      environment,
    },
  );
}

export function designToolNextStep(preset: DesignToolPreset) {
  return preset.name === "paper-hosted"
    ? msg("Start a thread and ask the agent to use Paper. Sign in from the thread when prompted.")
    : msg("Start a thread and ask the agent to use {app}.", { app: preset.app });
}
