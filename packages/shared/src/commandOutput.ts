import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

type CommandExecutionItem = Extract<OrchestrationV2TurnItem, { type: "command_execution" }>;

// Only nightlies 20261003.2610 to 20261004.2644 stored raw Claude Bash envelopes; rows carry no
// build stamp, so start time is the only discriminator. The cutoff leaves nightly laggards four days.
const CLAUDE_RAW_BASH_RESULT_CUTOFF = DateTime.makeUnsafe("2026-10-08T00:00:00Z");

const decodeClaudeBashResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ stdout: Schema.String, stderr: Schema.String, interrupted: Schema.Boolean }),
  ),
);

function storesRawClaudeBashResult(item: CommandExecutionItem): boolean {
  return (
    item.nativeItemRef?.driver === "claudeAgent" &&
    DateTime.isLessThan(item.startedAt ?? item.updatedAt, CLAUDE_RAW_BASH_RESULT_CUTOFF)
  );
}

// Antigravity's terminal fallback wraps both shell output and acp-mcp-call results.
const ANTIGRAVITY_OUTPUT_HEADER =
  /^(?:Created At: [^\r\n]+\r?\n)?(?:Completed At: [^\r\n]+\r?\n)?(?:Duration: [^\r\n]+\r?\n)?Command exited with code (-?\d+)\.\r?\n\r?\n(?:Command output:\r?\n|No output from the command\.\s*$)/u;

export function antigravityTerminalOutput(output: string, exitCode?: number): string | undefined {
  const header = ANTIGRAVITY_OUTPUT_HEADER.exec(output);
  // Keep a failure visible if the item has no separate exit code to show.
  if (!header || Number(header[1]) !== (exitCode ?? 0)) return undefined;
  return output.slice(header[0].length);
}

/** Preserve the command's own bytes, including when the program prints JSON. */
export function commandItemOutput(item: CommandExecutionItem): string | undefined {
  const output = item.output;
  if (output === undefined) return output;
  if (item.nativeItemRef?.driver === "antigravity") {
    return antigravityTerminalOutput(output, item.exitCode) ?? output;
  }
  if (!storesRawClaudeBashResult(item)) return output;
  if (!output.trimStart().startsWith('{"stdout"')) return output;
  const parsed = decodeClaudeBashResult(output);
  if (Option.isNone(parsed)) return output;
  const out = parsed.value.stdout.trim().length > 0 ? parsed.value.stdout : "";
  const err = parsed.value.stderr.trim().length > 0 ? parsed.value.stderr : "";
  return out.length > 0 && err.length > 0 && !out.endsWith("\n") ? `${out}\n${err}` : out + err;
}
