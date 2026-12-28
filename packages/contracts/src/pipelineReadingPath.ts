import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, ProjectId, ThreadId } from "./baseSchemas.ts";

const Key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1500));
const RepoPath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const GitRef = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[^-\s\u0000-\u001f][^\u0000-\u001f]*$/),
);
const Revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const GitHubReadingRepo = Schema.String.check(
  Schema.isMaxLength(201),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/),
);
export const ReadingTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("local"),
    projectId: ProjectId,
    repoPath: RepoPath,
    baseRef: Schema.optionalKey(GitRef),
    headRef: Schema.optionalKey(GitRef),
  }),
  Schema.Struct({
    kind: Schema.Literal("pr"),
    projectId: Schema.optionalKey(ProjectId),
    repoSlug: GitHubReadingRepo,
    pullNumber: PositiveInt,
  }),
]);
export type ReadingTarget = typeof ReadingTarget.Type;

export const ReadingTargetsQuery = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
});
export const ReadingTargetChoice = Schema.Struct({
  target: ReadingTarget,
  title: Schema.String,
  branch: Schema.optionalKey(Schema.String),
});
export type ReadingTargetChoice = typeof ReadingTargetChoice.Type;

export const ReadingRows = Schema.Array(
  Schema.Struct({
    t: Schema.Literals(["ctx", "add", "del"]),
    code: Schema.String,
    n: Schema.optionalKey(PositiveInt),
    old: Schema.optionalKey(PositiveInt),
    noNewline: Schema.optionalKey(Schema.Literal(true)),
  }),
);
export type ReadingRow = (typeof ReadingRows.Type)[number];

const ReviewNode = Schema.Struct({
  label: Schema.String,
  path: Schema.String,
  side: Schema.Literals(["base", "head"]),
  line: PositiveInt,
  end: PositiveInt,
  change: Schema.Literals(["added", "modified", "context"]),
  rows: ReadingRows,
  rev: Revision,
});
export type ReviewNode = typeof ReviewNode.Type;

const Relation = Schema.Literals(["calls", "called-before", "same-symbol", "tested-by"]);
export type TreeSpec = {
  readonly n: string;
  readonly relation?: typeof Relation.Type;
  readonly ref?: true;
  readonly c: readonly TreeSpec[];
};
const Tree: Schema.Codec<TreeSpec> = Schema.Struct({
  n: Schema.String,
  relation: Schema.optionalKey(Relation),
  ref: Schema.optionalKey(Schema.Literal(true)),
  c: Schema.Array(Schema.suspend((): Schema.Codec<TreeSpec> => Tree)),
});
const Slice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  tests: Schema.Array(Schema.String),
  roots: Schema.Array(Tree),
});
export type Slice = typeof Slice.Type;

const FileEntry = Schema.Struct({
  path: Schema.String,
  oldPath: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["added", "modified", "deleted", "renamed"]),
  add: NonNegativeInt,
  del: NonNegativeInt,
  nodeIds: Schema.Array(Schema.String),
});
export type FileEntry = typeof FileEntry.Type;

const OutsideReason = Schema.Literals([
  "standalone",
  "no-symbol",
  "metadata",
  "binary",
  "large",
  "restricted",
]);
export type OutsideReason = typeof OutsideReason.Type;

export const ReadingVersion = Schema.Struct({
  sha: Revision,
  baseSha: Schema.String,
  files: Schema.Array(FileEntry),
  nodes: Schema.Record(Schema.String, ReviewNode),
  slices: Schema.Array(Slice),
  outside: Schema.Array(
    Schema.Struct({ id: Schema.String, path: Schema.String, why: OutsideReason }),
  ),
});
export type ReadingVersion = typeof ReadingVersion.Type;
export const ReadMap = Schema.Record(Schema.String, Revision);
export type ReadMap = typeof ReadMap.Type;

export const ReadingPathSnapshot = Schema.Struct({
  targetKey: Key,
  title: Schema.String,
  baseRef: Schema.String,
  headRef: Schema.String,
  headSha: Schema.String,
  observedSha: Schema.String,
  diffBehind: Schema.Boolean,
  version: ReadingVersion,
  read: ReadMap,
});
export type ReadingPathSnapshot = typeof ReadingPathSnapshot.Type;

export const ReadingMarkInput = Schema.Struct({
  targetKey: Key,
  sha: Revision,
  nodeIds: Schema.Array(Revision).check(Schema.isMinLength(1), Schema.isMaxLength(10_000)),
  read: Schema.Boolean,
});
export const ReadingFileQuery = Schema.Struct({ targetKey: Key, sha: Revision, path: RepoPath });

export class ReadingPathInvalid extends Schema.TaggedError<ReadingPathInvalid>()(
  "ReadingPathInvalid",
  { code: Schema.Literals(["project", "repository", "reference", "file", "node"]) },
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
