import * as Schema from "effect/Schema";

export class DesktopRuntimeError extends Schema.TaggedError<DesktopRuntimeError>()(
  "DesktopRuntimeError",
  {
    reason: Schema.Literals([
      "unsupported_platform",
      "git_unavailable",
      "uv_unavailable",
      "install_failed",
      "spawn_failed",
      "startup_timeout",
      "not_running",
      "unknown_tool",
      "call_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
