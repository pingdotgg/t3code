import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const CodexCliOpenInput = Schema.Struct({
  threadId: ThreadId,
  /** A terminal id no other terminal of the thread uses. */
  terminalId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  /** The project or worktree folder. Codex is trusted for exactly this folder. */
  cwd: TrimmedNonEmptyString,
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  providerInstanceId: ProviderInstanceId,
});
export type CodexCliOpenInput = typeof CodexCliOpenInput.Type;

export const CodexCliStopInput = Schema.Struct({
  threadId: ThreadId,
  terminalId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type CodexCliStopInput = typeof CodexCliStopInput.Type;

export const CodexCliStopResult = Schema.Struct({
  stopped: Schema.Boolean,
  residualPids: Schema.Array(Schema.Number),
});
export type CodexCliStopResult = typeof CodexCliStopResult.Type;

export const CodexCliStatusInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  terminalId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
});
export type CodexCliStatusInput = typeof CodexCliStatusInput.Type;

export const CodexCliSessionState = Schema.Literals(["starting", "running", "stopping"]);
export type CodexCliSessionState = typeof CodexCliSessionState.Type;

export const CodexCliSessionStatus = Schema.Struct({
  threadId: ThreadId,
  terminalId: Schema.String,
  cwd: Schema.String,
  providerInstanceId: ProviderInstanceId,
  state: CodexCliSessionState,
  appServerPid: Schema.NullOr(Schema.Number),
  terminalPid: Schema.NullOr(Schema.Number),
});
export type CodexCliSessionStatus = typeof CodexCliSessionStatus.Type;

export const CodexCliStatusResult = Schema.Struct({
  sessions: Schema.Array(CodexCliSessionStatus),
});
export type CodexCliStatusResult = typeof CodexCliStatusResult.Type;

export class CodexCliError extends Schema.TaggedError<CodexCliError>()("CodexCliError", {
  reason: Schema.Literals([
    "provider_unavailable",
    "config_failed",
    "unsafe_path",
    "launch_failed",
    "delete_guard_untrusted",
    "sandbox_not_ready",
    "terminal_failed",
    "stopped",
  ]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}
