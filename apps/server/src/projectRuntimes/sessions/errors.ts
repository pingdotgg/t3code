import {
  PROJECT_RUNTIME_EXEC_FAILED_CODE,
  PROJECT_RUNTIME_PROVIDER_UNSUPPORTED_CODE,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export class RuntimeProviderUnsupportedError extends Schema.TaggedError<RuntimeProviderUnsupportedError>()(
  "RuntimeProviderUnsupportedError",
  { providerLabel: Schema.String, runtimeDisplayName: Schema.String },
) {
  /** A getter, not a field, so the wire shape matches the other runtime errors. */
  get code(): string {
    return PROJECT_RUNTIME_PROVIDER_UNSUPPORTED_CODE;
  }

  override get message(): string {
    return `${this.providerLabel} can't run in ${this.runtimeDisplayName}. Only Claude and Codex run in a runtime. Pick Claude or Codex for this thread, or set the project's Run in to Host.`;
  }
}

export class RuntimeExecFailedError extends Schema.TaggedError<RuntimeExecFailedError>()(
  "RuntimeExecFailedError",
  {
    runtimeDisplayName: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  get code(): string {
    return PROJECT_RUNTIME_EXEC_FAILED_CODE;
  }

  override get message(): string {
    return `${this.runtimeDisplayName} couldn't run the agent: ${this.reason.replace(/[.\s]+$/u, "")}. Check the runtime in Settings → Runtimes, then Retry.`;
  }
}
