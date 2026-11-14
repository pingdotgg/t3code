import * as Effect from "effect/Effect";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import { runAcpMcpCliFastPath } from "../mcp/AcpMcpStdioBridge.ts";

/**
 * `t3 acp-mcp-bridge` — internal stdio MCP server that ACP agents spawn.
 *
 * The T2 server injects this command (with per-session endpoint and
 * credential environment variables) into `session/new` so every ACP agent
 * reaches the t3-code toolkit through ACP's required stdio MCP transport.
 * The credential stays in the environment, never on the command line.
 */
export const acpMcpBridgeCommand = Command.make("acp-mcp-bridge").pipe(
  Command.withDescription("Bridge T2 Code's MCP endpoint to stdio for ACP agents."),
  Command.unlisted,
  Command.withHandler(() => Effect.promise(() => runAcpMcpCliFastPath("acp-mcp-bridge", []))),
);

export const acpMcpCallCommand = Command.make("acp-mcp-call", {
  tool: Argument.String("tool"),
  argumentsJson: Argument.String("arguments-json"),
}).pipe(
  Command.withDescription("Call one T2 Code MCP tool from an ACP agent terminal."),
  Command.unlisted,
  Command.withHandler(({ tool, argumentsJson }) =>
    Effect.promise(() => runAcpMcpCliFastPath("acp-mcp-call", [tool, argumentsJson])),
  ),
);
