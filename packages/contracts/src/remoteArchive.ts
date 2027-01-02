import * as Schema from "effect/Schema";

import { IsoDateTime } from "./baseSchemas.ts";

export class RemoteArchiveError extends Schema.TaggedError<RemoteArchiveError>()(
  "RemoteArchiveError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export const RemoteArchiveProtocol = Schema.Literals(["webdav", "sftp", "ftp", "smb"]);
export type RemoteArchiveProtocol = typeof RemoteArchiveProtocol.Type;

export const RemoteArchiveOffloadedInfo = Schema.Struct({
  protocol: RemoteArchiveProtocol,
  location: Schema.String,
  sizeBytes: Schema.Number,
  checksum: Schema.String,
  uploadedAt: IsoDateTime,
});
export type RemoteArchiveOffloadedInfo = typeof RemoteArchiveOffloadedInfo.Type;

export const RemoteArchiveState = Schema.Union([
  Schema.Struct({ state: Schema.Literal("offloading") }),
  Schema.Struct({ state: Schema.Literal("restoring") }),
  Schema.Struct({
    state: Schema.Literal("failed"),
    operation: Schema.Literals(["offload", "restore"]),
    error: Schema.String,
    failedAt: IsoDateTime,
    previous: Schema.optional(RemoteArchiveOffloadedInfo),
  }),
  Schema.Struct({ state: Schema.Literal("offloaded"), ...RemoteArchiveOffloadedInfo.fields }),
]);
export type RemoteArchiveState = typeof RemoteArchiveState.Type;
