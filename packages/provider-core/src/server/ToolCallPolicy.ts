import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/**
 * One tool call about to run, in Claude Code's PreToolUse hook input, for every provider:
 * `tool_name` uses Claude Code's names (Bash, Read, Edit, Write, WebFetch, mcp__<server>__<tool>),
 * so one set of guards reads every provider's calls.
 */
export interface ToolCallCheck {
  readonly thread_id: string;
  readonly provider: string;
  readonly session_id: string;
  readonly cwd: string | undefined;
  readonly tool_name: string;
  readonly tool_input: unknown;
  readonly transcript_path?: string | undefined;
  readonly [field: string]: unknown;
}

export type ToolCallVerdict =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string };

/**
 * Checks a tool call before a provider runs it. Adapters read it with `Effect.serviceOption`, so
 * a server without guards runs every call as before.
 */
export class ToolCallPolicy extends Context.Service<
  ToolCallPolicy,
  {
    readonly check: (input: ToolCallCheck) => Effect.Effect<ToolCallVerdict>;
    readonly enabled: boolean;
  }
>()("@t3tools/provider-core/server/ToolCallPolicy") {}
