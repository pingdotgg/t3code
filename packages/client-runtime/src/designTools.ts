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
  enabled: msg({ context: "design tool enabled" })`On`,
  disabled: msg({ context: "design tool disabled" })`Off`,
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
  if (status === "custom") return msg`Environment: ${{ environment }}`;
  if (preset.name === "paper-hosted") {
    return msg`Connect from ${{ environment }} to Paper’s hosted service. Paper Desktop can stay closed.`;
  }
  return msg`Keep ${{ app: preset.app }} open with a design file on the machine for ${{ environment }}.`;
}

export function designToolNextStep(preset: DesignToolPreset) {
  return preset.name === "paper-hosted"
    ? msg("Start a thread and ask the agent to use Paper. Sign in from the thread when prompted.")
    : msg`Start a thread and ask the agent to use ${{ app: preset.app }}.`;
}

export function penDesignToolInstructions(environment: string) {
  return {
    setup: msg`In Pen on the machine for ${{ environment }}, open ${{ menu: "Settings → MCP" }} and turn on your agent.`,
    nextStep: msg`With a ${{ extension: ".pen" }} file open in Pen, start a thread on ${{ environment }} and ask the agent to use Pen.`,
  };
}
