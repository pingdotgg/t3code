import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, ProjectId, ThreadId } from "./baseSchemas.ts";

const RepoPath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export class ReadingPathInvalid extends Schema.TaggedError<ReadingPathInvalid>()(
  "ReadingPathInvalid",
  { code: Schema.Literals(["project", "repository", "reference", "file"]) },
  { httpApiStatus: 400 },
) {}

export class ReadingPathConflict extends Schema.TaggedError<ReadingPathConflict>()(
  "ReadingPathConflict",
  {},
  { httpApiStatus: 409 },
) {}

export class ReadingPathUnavailable extends Schema.TaggedError<ReadingPathUnavailable>()(
  "ReadingPathUnavailable",
  { code: Schema.Literals(["git", "github", "workspace", "limit"]) },
  { httpApiStatus: 422 },
) {}

export const WorkspaceRequest = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optionalKey(ThreadId),
  service: Schema.optionalKey(RepoPath),
  pullNumber: Schema.optionalKey(PositiveInt),
  revision: Schema.optionalKey(Schema.String),
});
const WorkspaceChange = Schema.Struct({
  path: RepoPath,
  oldPath: Schema.optionalKey(RepoPath),
  status: Schema.Literals(["A", "M", "D", "R"]),
  add: NonNegativeInt,
  del: NonNegativeInt,
});
export const WorkspaceSnapshot = Schema.Struct({
  services: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      branch: Schema.String,
      pullNumber: Schema.optionalKey(PositiveInt),
    }),
  ),
  active: Schema.String,
  branch: Schema.String,
  baseRef: Schema.String,
  mergeBase: Schema.String,
  head: Schema.String,
  pull: Schema.NullOr(Schema.Struct({ number: PositiveInt, title: Schema.String })),
  files: Schema.Array(RepoPath),
  changes: Schema.Array(WorkspaceChange),
  snapshot: Revision,
});
export type WorkspaceSnapshot = typeof WorkspaceSnapshot.Type;

const context = { projectId: ProjectId, snapshot: Revision };
export const DocumentRequest = Schema.Struct({ ...context, path: RepoPath });
const Words = Schema.Array(
  Schema.Struct({
    line: PositiveInt,
    from: NonNegativeInt,
    to: NonNegativeInt,
  }),
);
export const WorkbenchDocument = Schema.Struct({
  head: Schema.String,
  base: Schema.String,
  hunks: Schema.Array(
    Schema.Struct({
      first: PositiveInt,
      oldFirst: PositiveInt,
      added: NonNegativeInt,
      removed: NonNegativeInt,
      additions: Words,
      deletions: Words,
    }),
  ),
});
export type WorkbenchDocument = typeof WorkbenchDocument.Type;
export const InspectRequest = Schema.Struct({
  ...context,
  path: RepoPath,
  line: PositiveInt,
  column: PositiveInt,
  operation: Schema.Literals(["hover", "definition", "references", "vision"]),
});
export const SearchRequest = Schema.Struct({
  ...context,
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(180)),
  changed: Schema.Boolean,
});
const Location = Schema.Struct({
  path: RepoPath,
  line: PositiveInt,
  column: PositiveInt,
  snippet: Schema.String,
  imported: Schema.Boolean,
  kind: Schema.optionalKey(
    Schema.Literals(["import", "export", "write", "read", "call", "comment", "type"]),
  ),
  inTests: Schema.optionalKey(Schema.Boolean),
});
export type CodeLocation = typeof Location.Type;
export const SearchResults = Schema.Array(Location);
export const Inspection = Schema.Struct({
  name: Schema.String,
  signature: Schema.String,
  symbolKind: Schema.optionalKey(Schema.String),
  titleSignature: Schema.optionalKey(Schema.String),
  declarationPath: Schema.optionalKey(RepoPath),
  documentation: Schema.String,
  definition: Schema.NullOr(Location),
  references: SearchResults,
  vision: Schema.Array(
    Schema.Struct({
      line: PositiveInt,
      column: PositiveInt,
      count: NonNegativeInt,
      name: Schema.String,
      author: Schema.optionalKey(Schema.String),
    }),
  ),
  engine: Schema.Literals(["TypeScript", "Index"]),
});
export type Inspection = typeof Inspection.Type;
