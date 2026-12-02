import type { McpServerConfig, McpServerTransport } from "@t3tools/contracts";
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
] as const;

export type DesignToolPreset = (typeof DESIGN_TOOL_PRESETS)[number];

export const PEN_DESIGN_TOOL = {
  title: msg("Pen"),
  heading: msg("Pen sets up supported coding agents."),
  docsUrl: "https://docs.pen.dev/getting-started/ai-integration#connect-an-external-mcp-client",
} as const;

export const DESIGN_TOOL_SEARCH_TERMS = [
  ...DESIGN_TOOL_PRESETS.map((preset) => preset.title),
  PEN_DESIGN_TOOL.title,
  "Pencil",
  "MCP",
];

export const DESIGN_TOOL_STATUS = {
  missing: msg("Not added"),
  enabled: msg("On", { $context: "design tool enabled" }),
  disabled: msg("Off", { $context: "design tool disabled" }),
  custom: msg("Configured by you"),
} as const;

export function designToolStatus(
  saved: McpServerConfig | undefined,
  transport: McpServerTransport,
): keyof typeof DESIGN_TOOL_STATUS {
  if (!saved) return "missing";
  if (!Equal.equals(saved.transport, transport)) return "custom";
  return saved.enabled ? "enabled" : "disabled";
}

export function designToolDescription(
  preset: DesignToolPreset,
  environment: string,
  status: keyof typeof DESIGN_TOOL_STATUS,
) {
  if (status === "custom") return msg("Environment: {environment}", { environment });
  if (preset.name === "paper-hosted") {
    return msg(
      "Connect from {environment} to Paper’s hosted service. Paper Desktop can stay closed.",
      { environment },
    );
  }
  return msg("Keep {app} open with a design file on the machine for {environment}.", {
    app: preset.app,
    environment,
  });
}

export function designToolNextStep(preset: DesignToolPreset) {
  return preset.name === "paper-hosted"
    ? msg("Start a thread and ask the agent to use Paper. Sign in from the thread when prompted.")
    : msg("Start a thread and ask the agent to use {app}.", { app: preset.app });
}

export function penDesignToolInstructions(environment: string) {
  return {
    setup: msg("In Pen on the machine for {environment}, open {menu} and turn on your agent.", {
      environment,
      menu: "Settings → MCP",
    }),
    nextStep: msg(
      "With a {extension} file open in Pen, start a thread on {environment} and ask the agent to use Pen.",
      { extension: ".pen", environment },
    ),
  };
}
