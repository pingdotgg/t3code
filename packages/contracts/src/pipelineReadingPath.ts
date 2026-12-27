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
