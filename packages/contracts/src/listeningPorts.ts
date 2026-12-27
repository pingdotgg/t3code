import * as Schema from "effect/Schema";
import { IsoDateTime, PositiveInt, ProjectId, ThreadId } from "./baseSchemas.ts";

const Port = PositiveInt.check(Schema.isLessThan(65536));
export const ListeningPortEntry = Schema.Struct({
  port: Port,
  host: Schema.String,
  url: Schema.String,
  pid: PositiveInt,
  processName: Schema.String,
  commandLine: Schema.NullOr(Schema.String),
  cwd: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(ProjectId),
  threadId: Schema.NullOr(ThreadId),
  worktreePath: Schema.NullOr(Schema.String),
  ownedByTerminal: Schema.Boolean,
  startedAt: Schema.NullOr(IsoDateTime),
});
export type ListeningPortEntry = typeof ListeningPortEntry.Type;

export const ListListeningPortsInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
});
export type ListListeningPortsInput = typeof ListListeningPortsInput.Type;

export const KillPortInput = Schema.Struct({
  port: Port,
  pid: PositiveInt,
  startedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  processName: Schema.optionalKey(Schema.String),
});
export type KillPortInput = typeof KillPortInput.Type;

export class ListeningPortsError extends Schema.TaggedError<ListeningPortsError>()(
  "ListeningPortsError",
  {
    message: Schema.String,
  },
) {}
