import * as Schema from "effect/Schema";

export class VibeAppServerRequestError extends Schema.TaggedError<VibeAppServerRequestError>()(
  "VibeAppServerRequestError",
  {
    method: Schema.String,
    code: Schema.String,
    detail: Schema.String,
    data: Schema.optional(Schema.Unknown),
  },
) {
  override get message(): string {
    return `${this.method} failed (${this.code}): ${this.detail}`;
  }
}

export class VibeAppServerProtocolError extends Schema.TaggedError<VibeAppServerProtocolError>()(
  "VibeAppServerProtocolError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `vibe-app-server protocol error: ${this.detail}`;
  }
}

export class VibeAppServerTerminatedError extends Schema.TaggedError<VibeAppServerTerminatedError>()(
  "VibeAppServerTerminatedError",
  {
    exitCode: Schema.NullOr(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `vibe-app-server exited (code ${this.exitCode ?? "unknown"}).`;
  }
}

export type VibeAppServerError =
  | VibeAppServerRequestError
  | VibeAppServerProtocolError
  | VibeAppServerTerminatedError;
