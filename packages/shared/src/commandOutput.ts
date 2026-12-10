import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TERMINAL_OUTPUT_TAIL_CHARS } from "./terminalOutput.ts";

/** Ceiling for persisted command_execution output, matching WireProjection and CommandOutputHub (256 KiB). */
const MAX_PERSISTED_COMMAND_OUTPUT_CHARS = TERMINAL_OUTPUT_TAIL_CHARS * 4;

/** Keeps the tail of command output within the persistence ceiling without splitting surrogates or ANSI escapes. */
export function boundPersistedCommandOutput(output: string): string {
  if (output.length <= MAX_PERSISTED_COMMAND_OUTPUT_CHARS) return output;
  let start = output.length - MAX_PERSISTED_COMMAND_OUTPUT_CHARS;
  const firstUnit = output.charCodeAt(start);
  if (firstUnit >= 0xdc00 && firstUnit <= 0xdfff) start += 1;
  const sliced = output.slice(start);
  const newline = sliced.indexOf("\n");
  if (newline !== -1 && sliced.length - (newline + 1) >= TERMINAL_OUTPUT_TAIL_CHARS) {
    return sliced.slice(newline + 1);
  }
  return sliced;
}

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

/** The output a command row shows: the stored bytes, except early Claude rows' raw Bash envelopes. */
export function commandItemOutput(item: CommandExecutionItem): string | undefined {
  const output = item.output;
  if (output === undefined || !storesRawClaudeBashResult(item)) return output;
  if (!output.trimStart().startsWith('{"stdout"')) return output;
  const parsed = decodeClaudeBashResult(output);
  if (Option.isNone(parsed)) return output;
  const out = parsed.value.stdout.trim().length > 0 ? parsed.value.stdout : "";
  const err = parsed.value.stderr.trim().length > 0 ? parsed.value.stderr : "";
  return out.length > 0 && err.length > 0 && !out.endsWith("\n") ? `${out}\n${err}` : out + err;
}
