import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

// The `factory-status` workflow writes this document (factory/workflows). A field or section that
// is absent has not been collected yet, so a page never shows "none" for "not known".

const { optionalKey, NullOr, Literals } = Schema;
const Text = Schema.String;
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** Milliseconds since 1970, up to the last moment a `Date` can hold. */
const Instant = Count.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
/** An address the page may open or show. */
const Link = Schema.String.check(Schema.isPattern(/^https:\/\/[^\s/]/));
/** A short hash that names a row between readings. Orca's and T3's own ids never enter the file. */
const RowKey = Schema.String;
const Wave = NullOr(Count);

const ErrorCategory = Literals([
  "not-installed",
  "not-configured",
  "bad-config",
  "needs-sign-in",
  "timeout",
  "too-large",
  "bad-output",
  "failed",
]);

const SourceHealth = Schema.Struct({
  ok: Schema.Boolean,
  at: Instant,
  errorCategory: NullOr(ErrorCategory),
});
export type SourceHealth = typeof SourceHealth.Type;

const CrewState = Literals([
  "live",
  "capped",
  "needs-sign-in",
  "needs-top-up",
  "not-installed",
  "off-team",
  "error",
]);

const Agent = Schema.Struct({
  key: RowKey,
  kind: Literals(["chat", "terminal", "unknown"]),
  crew: NullOr(Text),
  model: optionalKey(Text),
  state: Literals(["working", "blocked", "waiting", "done", "unknown"]),
  project: NullOr(Text),
  worktree: NullOr(Text),
  title: Text,
  lastAssistantMessage: NullOr(Schema.String.check(Schema.isMaxLength(280))),
  updatedAt: Instant,
  /** The agent this one works for: a teammate's lead, or a subagent's caller. */
  parentKey: optionalKey(RowKey),
});

const Round = Schema.Struct({
  number: Count,
  kind: Literals(["build", "fix", "rescue"]),
  crew: Text,
  model: NullOr(Text),
  outcome: NullOr(Text),
});

const Worker = Schema.Struct({
  key: RowKey,
  /** Orca's own word for the state; `stage` is the board column it falls in. */
  state: Text,
  stage: Literals([
    "queued",
    "building",
    "in-review",
    "needs-you",
    "merged",
    "done",
    "failed",
    "stopped",
    "unknown",
  ]),
  liveness: Literals(["live", "exited", "unverifiable", "unknown"]),
  /** Why a worker needs attention: failed, exited, unverifiable, or stalled after 30 minutes. */
  flag: NullOr(Literals(["failed", "exited", "unverifiable", "stalled"])),
  attention: Schema.Array(Text),
  project: NullOr(Text),
  worktree: NullOr(Text),
  crew: NullOr(Text),
  model: NullOr(Text),
  branch: optionalKey(Text),
  runKey: optionalKey(RowKey),
  seat: optionalKey(Text),
  startedAt: optionalKey(Instant),
  updatedAt: optionalKey(Instant),
  lastMessage: optionalKey(Text),
  routing: optionalKey(Schema.Struct({ reason: Text, capacityAtStart: Text })),
  rounds: optionalKey(Schema.Array(Round)),
});

const Run = Schema.Struct({ key: RowKey, objective: Text, wave: Wave });

const Crew = Schema.Struct({
  id: Text,
  name: Text,
  state: CrewState,
  detail: Text,
  checkedAt: Instant,
  resetsAt: NullOr(Instant),
  /** Sanitized Usage summaries when the collector has them for this crew. */
  usage: optionalKey(Text),
  limits: optionalKey(Text),
});

const PullRequest = Schema.Struct({
  number: Count,
  title: Text,
  state: Literals(["open", "merged"]),
  draft: Schema.Boolean,
  branch: Text,
  wave: Wave,
  createdAt: Instant,
  mergedAt: NullOr(Instant),
  builderFamily: optionalKey(NullOr(Text)),
  reviewerFamily: optionalKey(NullOr(Text)),
  sameFamily: optionalKey(NullOr(Schema.Boolean)),
  touchesSpine: optionalKey(Schema.Boolean),
  ci: optionalKey(Literals(["passing", "failing", "pending", "none"])),
  localCheck: optionalKey(Literals(["pass", "fail", "pending"])),
  gates: optionalKey(
    Schema.Struct({
      verdict: Literals(["pass", "fail", "pending"]),
      security: Literals(["pass", "block", "pending", "not-needed"]),
      design: Literals(["pass", "fail", "pending", "not-needed"]),
      qa: Literals(["pass", "fail", "pending", "not-needed"]),
    }),
  ),
});

const Project = Schema.Struct({
  key: Text,
  name: Text,
  repo: Text,
  source: SourceHealth,
  pullRequests: Schema.Array(PullRequest),
  /** Every merge of the last 14 days, counted before `pullRequests` is cut to size. */
  mergesByDay: Schema.Array(Schema.Struct({ day: Text, count: Count })),
  knownFindings: optionalKey(Count),
  links: optionalKey(Schema.Struct({ guide: Link, board: Link, spec: Link })),
  files: optionalKey(
    Schema.Struct({
      guide: Schema.Struct({ name: Literals(["CLAUDE.md"]), exists: Schema.Boolean }),
      board: Schema.Struct({ name: Literals(["BOARD.md"]), exists: Schema.Boolean }),
      spec: Schema.Struct({ name: Literals(["SPEC.md"]), exists: Schema.Boolean }),
    }),
  ),
});

const Foreman = Schema.Struct({ project: Text, agentKey: NullOr(RowKey) });

const Seat = Schema.Struct({
  id: Text,
  name: Text,
  /** Null while idle or uncollected, so the page shows "Not collected yet" rather than a guess. */
  crew: NullOr(Text),
  model: NullOr(Text),
  agentKey: NullOr(RowKey),
  workerKey: NullOr(RowKey),
  reviewsWaiting: optionalKey(Count),
});

const MergeQueue = Schema.Struct({
  state: Literals(["moving", "stopped"]),
  stoppedBecause: NullOr(Text),
  entries: Schema.Array(Schema.Struct({ project: Text, number: Count })),
  omitted: optionalKey(Count),
});

const Migration = Schema.Struct({
  project: Text,
  name: Text,
  backedUpAt: NullOr(Instant),
  appliedAt: NullOr(Instant),
  verifiedAt: NullOr(Instant),
});

const NeedsYou = Schema.Struct({
  key: RowKey,
  kind: Literals(["blind-pick", "decision", "sign-in", "top-up", "blocked"]),
  title: Text,
  project: NullOr(Text),
  since: Instant,
  /** Empty when it is answered elsewhere, at `url`. */
  choices: Schema.Array(Text),
  url: NullOr(Link),
});

const Shots = Schema.Struct({ w1440: Link, w768: Link, w390: Link });

const BakeOff = Schema.Struct({
  key: RowKey,
  project: Text,
  title: Text,
  briefUrl: Link,
  builds: Schema.Struct({ done: Count, total: Count }),
  judged: Count,
  pairs: Schema.Array(
    Schema.Struct({
      direction: Text,
      a: Shots,
      b: Shots,
      pick: NullOr(Literals(["a", "b"])),
    }),
  ),
  overallPick: NullOr(Text),
  /** Which skill built which side. The writer leaves it null until every pick is in. */
  revealedKey: NullOr(Schema.Array(Schema.Struct({ direction: Text, a: Text, b: Text }))),
});

const Spec = Schema.Struct({
  project: Text,
  title: Text,
  path: Text,
  updatedAt: Instant,
  state: Literals(["draft", "sent"]),
});

const Mac = Schema.Struct({
  label: Text,
  snapshotAt: NullOr(Instant),
  kitCommit: NullOr(Text),
  installDone: NullOr(Schema.Boolean),
  installVersion: optionalKey(NullOr(Text)),
  crewsSignedIn: NullOr(Schema.Array(Text)),
  orcaVersion: NullOr(Text),
  errorCategories: optionalKey(
    Schema.Struct({
      kitCommit: NullOr(ErrorCategory),
      installDone: NullOr(ErrorCategory),
      installVersion: NullOr(ErrorCategory),
      crewsSignedIn: NullOr(ErrorCategory),
      orcaVersion: NullOr(ErrorCategory),
    }),
  ),
});

/** Another Mac's last snapshot. A fact the snapshot did not report is null, never false or empty. */
const OtherMac = Schema.Struct({
  label: Text,
  snapshotAt: NullOr(Instant),
  /** Milliseconds from publishing to this Mac reading it, so no clock but one is compared. */
  ageMs: NullOr(Count),
  kitCommit: NullOr(Text),
  installDone: NullOr(Schema.Boolean),
  crewsSignedIn: NullOr(Schema.Array(Text)),
  orcaVersion: NullOr(Text),
});

const FactoryStatus = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  /** Set only on made-up data, such as the committed fixture. */
  synthetic: optionalKey(Schema.Boolean),
  /** A name the owner chose for this Mac, never its hostname. */
  mac: Schema.Struct({ label: Text }),
  capturedAt: Instant,
  sources: Schema.Struct({
    agents: SourceHealth,
    workers: SourceHealth,
    runs: SourceHealth,
    crews: SourceHealth,
    pullRequests: SourceHealth,
  }),
  /** Rows left out to keep the file small, so a count is never shown as the whole. */
  omitted: Schema.Struct({
    agents: Count,
    workers: Count,
    runs: Count,
    pullRequests: Count,
    macs: optionalKey(Count),
  }),
  agents: Schema.Array(Agent),
  workers: Schema.Array(Worker),
  runs: Schema.Array(Run),
  crews: Schema.Array(Crew),
  projects: Schema.Array(Project),
  foremen: optionalKey(Schema.Array(Foreman)),
  seats: optionalKey(Schema.Array(Seat)),
  mergeQueue: optionalKey(MergeQueue),
  migrations: optionalKey(Schema.Array(Migration)),
  runner: optionalKey(
    Schema.Struct({ state: Literals(["online", "busy", "offline"]), checkedAt: Instant }),
  ),
  needsYou: optionalKey(Schema.Array(NeedsYou)),
  bakeOffs: optionalKey(Schema.Array(BakeOff)),
  specs: optionalKey(Schema.Array(Spec)),
  macs: optionalKey(Schema.Array(Mac)),
  /** The other Macs' last published snapshots, read-only. */
  otherMacs: optionalKey(Schema.Array(OtherMac)),
  /** Snapshots cut to keep the document small, and files on the branch this Mac does not list. */
  otherMacsOmitted: optionalKey(Count),
  otherMacsUnlisted: optionalKey(Count),
  /** Reads in a row that failed, which lengthens the wait before the next one. */
  otherMacsFailures: optionalKey(Count),
  /** When the other Macs were last read from GitHub, and whether it worked. */
  otherMacsSource: optionalKey(SourceHealth),
});
export type FactoryStatus = typeof FactoryStatus.Type;

const decode = Schema.decodeUnknownResult(Schema.fromJsonString(FactoryStatus), { errors: "all" });
const issuesOf = SchemaIssue.makeFormatterStandardSchemaV1();

/** The document in `text`, or the paths that do not fit. The values there stay out of the error. */
export const decodeFactoryStatus = (
  text: string,
): Result.Result<FactoryStatus, ReadonlyArray<string>> =>
  Result.mapError(decode(text), ({ issue }) =>
    issuesOf(issue).issues.map(({ path }) =>
      path === undefined || path.length === 0
        ? "document"
        : path.map((part) => String(typeof part === "object" ? part.key : part)).join("."),
    ),
  );
