import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Command, Flag } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";

import {
  type ContainerPathMapRule,
  ensureOutsideSharedHome,
  isUnder,
  loadContainerPathMap,
  mapStoredPath,
  rewriteContainerPath,
} from "./containerMigrationPaths.ts";
import {
  attachmentThreadLookup,
  errorMessage,
  hasNonEmptyWal,
  nonEmptyWalMessage,
  readMigrationHistory,
  runProcess,
} from "./containerMigrationShared.ts";
import {
  COPY_SCRIPT,
  PROBE_SCRIPT,
  type ListingDifferences,
  ListingEntry,
  type Inventory,
  type VolumeTreeEntry,
  buildDockerRunArgs,
  byPath,
  compareListings,
  compareText,
  findCaseCollisions,
  hashFile,
  inventoriesMatch,
  parseInventory,
  probeDigest,
  walkMacEntries,
} from "./containerVolumeListing.ts";
import {
  countLegacySourceThreads,
  findContainerWorktreeRecords,
  immutableDatabaseUri,
  selectImportFamilies,
  unlockedPrunableRecordMessage,
} from "./import-container-threads.ts";

const VOLUME_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const DEFAULT_IMAGE = "busybox:1.37";
const DEFAULT_VOLUME_MOUNT = "/mnt/t3-state";
const DATABASE_RELATIVE_PATH = "userdata/statev2.sqlite";
const DATABASE_FILE_NAMES = ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm"];
const ATTACHMENTS_RELATIVE_PATH = "userdata/attachments";
const RUNTIME_STATE_RELATIVE_PATH = "userdata/server-runtime.json";
const WORKTREES_RELATIVE_PATH = "worktrees";
const MANIFEST_FILE = "manifest.json";
const REPORT_LIST_LIMIT = 20;

// Deleting the volume loses every file verify cannot show is on the Mac. Only paths T3 rebuilds or
// downloads again on its own are exempt; logs, settings, secrets and anything user-written are not.
const REGENERABLE_VOLUME_PATHS = [
  {
    path: "userdata/server-runtime.json",
    reason: "the last server's pid, port and origin, rewritten on every start",
  },
  {
    path: "caches",
    reason:
      "the server's cache folder (provider status, npm, pull-request reads, downloaded tools, checkout clones), refilled on demand",
  },
  {
    path: "runtime/versions",
    reason:
      "downloaded t3 runtime binaries, one folder per version, installed again from the release",
  },
  { path: ".pnpm-store", reason: "pnpm's content store, refilled by install" },
  {
    path: "tools/chrome-headless-shell",
    reason: "the server's headless browser download, fetched again when needed",
  },
  {
    path: "ssh-launch",
    reason: "the old SSH launcher's per-launch state, meaningless once the environment is gone",
  },
  {
    path: "userdata/provider-processes",
    reason: "pid tracking for provider processes, which do not outlive the container",
  },
] as const;

export class ContainerVolumeDockerError extends Schema.TaggedError<ContainerVolumeDockerError>()(
  "ContainerVolumeDockerError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `Docker failed: ${this.detail}`;
  }
}

export class ContainerVolumeInvalidInputError extends Schema.TaggedError<ContainerVolumeInvalidInputError>()(
  "ContainerVolumeInvalidInputError",
  { field: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Invalid ${this.field}: ${this.reason}`;
  }
}

export class ContainerVolumeMissingError extends Schema.TaggedError<ContainerVolumeMissingError>()(
  "ContainerVolumeMissingError",
  { volume: Schema.String },
) {
  override get message(): string {
    return `Docker has no volume named '${this.volume}'. Nothing was copied.`;
  }
}

export class ContainerVolumeStagingNotEmptyError extends Schema.TaggedError<ContainerVolumeStagingNotEmptyError>()(
  "ContainerVolumeStagingNotEmptyError",
  { path: Schema.String },
) {
  override get message(): string {
    return `Refusing staging folder '${this.path}': it exists and is not empty. Pass a new or empty folder.`;
  }
}

export class ContainerVolumeSnapshotFailedError extends Schema.TaggedError<ContainerVolumeSnapshotFailedError>()(
  "ContainerVolumeSnapshotFailedError",
  { volume: Schema.String, attempts: Schema.Number, reasons: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Could not take a consistent snapshot of '${this.volume}' in ${this.attempts} attempt(s). If the volume's container is running, stop its T3 and try again.\n${this.reasons.map((reason) => `  - ${reason}`).join("\n")}`;
  }
}

export class ContainerVolumeCaseCollisionError extends Schema.TaggedError<ContainerVolumeCaseCollisionError>()(
  "ContainerVolumeCaseCollisionError",
  { volume: Schema.String, pairs: Schema.Array(Schema.String) },
) {
  override get message(): string {
    const shown = this.pairs.slice(0, REPORT_LIST_LIMIT).map((pair) => `\n  - ${pair}`);
    const more =
      this.pairs.length > REPORT_LIST_LIMIT
        ? `\n  - and ${this.pairs.length - REPORT_LIST_LIMIT} more`
        : "";
    return `'${this.volume}' holds paths whose names differ only in letter case. The staging folder's disk ignores case, so they cannot be copied side by side, and retrying will not help. Nothing was staged. A default Mac disk, where worktrees are copied out to, ignores case too. Delete or rename one path of each pair inside the volume (often build output), then snapshot again:${shown.join("")}${more}`;
  }
}

export class ContainerVolumeManifestMissingError extends Schema.TaggedError<ContainerVolumeManifestMissingError>()(
  "ContainerVolumeManifestMissingError",
  { staging: Schema.String },
) {
  override get message(): string {
    return `'${this.staging}' has no readable ${MANIFEST_FILE}, so it is not a finished snapshot.`;
  }
}

export class ContainerVolumeReportExistsError extends Schema.TaggedError<ContainerVolumeReportExistsError>()(
  "ContainerVolumeReportExistsError",
  { path: Schema.String },
) {
  override get message(): string {
    return `Refusing report '${this.path}': the file already exists and is never overwritten.`;
  }
}

export class ContainerVolumeUnsupportedEntryError extends Schema.TaggedError<ContainerVolumeUnsupportedEntryError>()(
  "ContainerVolumeUnsupportedEntryError",
  { path: Schema.String },
) {
  override get message(): string {
    return `'${this.path}' is not a file, folder or symlink and cannot be copied.`;
  }
}

export class ContainerVolumeCopyMismatchError extends Schema.TaggedError<ContainerVolumeCopyMismatchError>()(
  "ContainerVolumeCopyMismatchError",
  { target: Schema.String, differences: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The copy at '${this.target}' does not match the snapshot. It was left in place for you to inspect:\n${this.differences.map((line) => `  - ${line}`).join("\n")}`;
  }
}

const WorktreeCopyStatus = Schema.Literals([
  "copy",
  "already-copied",
  "conflict",
  "unmapped",
  "blocked",
]);
type WorktreeCopyStatus = typeof WorktreeCopyStatus.Type;

const WorktreeCopyResult = Schema.Struct({
  staged: Schema.String,
  target: Schema.UndefinedOr(Schema.String),
  status: WorktreeCopyStatus,
  detail: Schema.Array(Schema.String),
});

export class ContainerVolumeWorktreesBlockedError extends Schema.TaggedError<ContainerVolumeWorktreesBlockedError>()(
  "ContainerVolumeWorktreesBlockedError",
  {
    volume: Schema.String,
    conflict: Schema.Number,
    unmapped: Schema.Number,
    blocked: Schema.Number,
    unlockedRecords: Schema.Array(Schema.String),
    results: Schema.Array(WorktreeCopyResult),
  },
) {
  override get message(): string {
    return `Worktrees of '${this.volume}' are not ready to copy: ${this.conflict} conflict(s), ${this.unmapped} unmapped, ${this.blocked} blocked, ${this.unlockedRecords.length} unlocked prunable worktree record(s).${this.unlockedRecords.map((line) => `\n  - ${line}`).join("")}`;
  }
}

export class ContainerVolumeVerifyFailedError extends Schema.TaggedError<ContainerVolumeVerifyFailedError>()(
  "ContainerVolumeVerifyFailedError",
  { volume: Schema.String, state: Schema.String },
) {
  override get message(): string {
    return `Volume '${this.volume}' is not safe to remove: ${this.state}.`;
  }
}

class ContainerVolumeAttemptFailed extends Schema.TaggedError<ContainerVolumeAttemptFailed>()(
  "ContainerVolumeAttemptFailed",
  { reason: Schema.String },
) {}

const isAttemptFailed = Schema.is(ContainerVolumeAttemptFailed);
const isCaseCollision = Schema.is(ContainerVolumeCaseCollisionError);

export type DockerRunner = (
  args: ReadonlyArray<string>,
) => Effect.Effect<
  { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
  ContainerVolumeDockerError
>;

export interface ContainerVolumeOptions {
  readonly sharedHome?: string | undefined;
  readonly docker?: DockerRunner | undefined;
  readonly retryDelay?: Duration.Input | undefined;
}

const makeDockerRunner = Effect.fn("containerVolume.makeDockerRunner")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run: DockerRunner = (args) =>
    runProcess("docker", args).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError((cause) => new ContainerVolumeDockerError({ detail: errorMessage(cause) })),
    );
  return run;
});

const ContainerVolumeManifestWorktree = Schema.Struct({
  repo: Schema.String,
  dir: Schema.String,
  containerPath: Schema.String,
  entries: Schema.Array(ListingEntry),
  entryCount: Schema.Number,
  totalBytes: Schema.Number,
});

export const ContainerVolumeManifest = Schema.Struct({
  version: Schema.Literal(1),
  volume: Schema.String,
  image: Schema.String,
  volumeMount: Schema.String,
  createdAt: Schema.String,
  attempts: Schema.Number,
  state: Schema.Literals(["nothing-to-migrate", "snapshotted"]),
  source: Schema.Struct({
    t3Version: Schema.NullOr(Schema.String),
    migrationLevel: Schema.NullOr(Schema.Struct({ id: Schema.Number, name: Schema.String })),
  }),
  database: Schema.NullOr(
    Schema.Struct({
      raw: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          sizeBytes: Schema.Number,
          mtimeSec: Schema.Number,
          sha256: Schema.String,
        }),
      ),
      staged: Schema.Struct({
        path: Schema.String,
        sizeBytes: Schema.Number,
        sha256: Schema.String,
      }),
      integrity: Schema.Literal("ok"),
    }),
  ),
  otherDatabases: Schema.Array(Schema.String),
  attachments: Schema.Array(
    Schema.Struct({ path: Schema.String, sizeBytes: Schema.Number, sha256: Schema.String }),
  ),
  worktrees: Schema.Array(ContainerVolumeManifestWorktree),
  strayWorktreeEntries: Schema.Array(Schema.String),
  probeDigest: Schema.String,
});
export type ContainerVolumeManifest = typeof ContainerVolumeManifest.Type;

const encodeManifest = Schema.encodeEffect(fromJsonStringPretty(ContainerVolumeManifest));
const decodeManifest = Schema.decodeEffect(Schema.fromJsonString(ContainerVolumeManifest));

const ThreadFailureReason = Schema.Literals([
  "missing",
  "deleted-on-mac",
  "wrong-project",
  "wrong-worktree-path",
  "unmapped-source-path",
  "fewer-messages",
]);
type ThreadFailureReason = typeof ThreadFailureReason.Type;

export const ContainerVolumeVerifyState = Schema.Literals([
  "COMPLETE",
  "NOTHING-TO-MIGRATE",
  "ACCEPTED-ORPHANS",
  "INCOMPLETE",
  "HAS-ORPHANS",
  "VOLUME-CHANGED",
  "VOLUME-MISSING",
  "BLOCKED",
]);
export type ContainerVolumeVerifyState = typeof ContainerVolumeVerifyState.Type;

const PathSummary = Schema.Struct({ count: Schema.Number, paths: Schema.Array(Schema.String) });

export const ContainerVolumeVerifyReport = Schema.Struct({
  volume: Schema.String,
  state: ContainerVolumeVerifyState,
  checkedAt: Schema.String,
  manifestCreatedAt: Schema.String,
  threads: Schema.Struct({
    expected: Schema.Number,
    ok: Schema.Number,
    failed: Schema.Array(
      Schema.Struct({
        threadId: Schema.String,
        reason: ThreadFailureReason,
        detail: Schema.String,
      }),
    ),
    skipped: Schema.Array(Schema.Struct({ reason: Schema.String, count: Schema.Number })),
  }),
  worktrees: Schema.Array(
    Schema.Struct({
      containerPath: Schema.String,
      target: Schema.NullOr(Schema.String),
      status: Schema.Literals(["ok", "unmapped", "target-missing", "differs"]),
      missing: PathSummary,
      changed: PathSummary,
      modifiedAfterCopy: PathSummary,
      extra: PathSummary,
    }),
  ),
  attachments: Schema.Struct({
    checked: Schema.Boolean,
    expected: Schema.Number,
    ok: Schema.Number,
    missing: Schema.Array(Schema.String),
  }),
  volumeChanges: Schema.optional(
    Schema.Struct({
      added: Schema.Array(Schema.String),
      removed: Schema.Array(Schema.String),
      changed: Schema.Array(Schema.String),
    }),
  ),
  orphans: Schema.NullOr(Schema.Array(Schema.String)),
  problems: Schema.Array(
    Schema.Struct({
      severity: Schema.Literals(["error", "warning"]),
      code: Schema.String,
      message: Schema.String,
    }),
  ),
});
export type ContainerVolumeVerifyReport = typeof ContainerVolumeVerifyReport.Type;

const encodeReport = Schema.encodeEffect(fromJsonStringPretty(ContainerVolumeVerifyReport));
const decodeRuntimeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ serverVersion: Schema.optional(Schema.String) })),
);

const describeFailure = (cause: unknown): string => {
  const messages: Array<string> = [];
  let current: unknown = cause;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    messages.push(errorMessage(current));
    current = (current as { cause?: unknown }).cause;
  }
  return messages.join(": ");
};

const firstPaths = (paths: ReadonlyArray<string>): { count: number; paths: Array<string> } => ({
  count: paths.length,
  paths: paths.slice(0, REPORT_LIST_LIMIT),
});

// `docker run -v <name>:/v` silently creates a volume that does not exist, so every path checks
// with `volume inspect` before it ever reaches `run`.
const volumeExists = Effect.fn("containerVolume.volumeExists")(function* (
  docker: DockerRunner,
  volume: string,
) {
  const result = yield* docker(["volume", "inspect", volume]);
  if (result.exitCode === 0) return true;
  if (/no such volume/i.test(result.stderr)) return false;
  return yield* new ContainerVolumeDockerError({
    detail: `docker volume inspect exited ${result.exitCode}: ${result.stderr.slice(-400)}`,
  });
});

const runVolumeScript = Effect.fn("containerVolume.runScript")(function* (
  docker: DockerRunner,
  input: {
    readonly volume: string;
    readonly image: string;
    readonly script: string;
    readonly outDir?: string | undefined;
  },
) {
  const result = yield* docker(buildDockerRunArgs(input));
  if (result.exitCode !== 0 && /unable to find image|no such image/i.test(result.stderr)) {
    return yield* new ContainerVolumeDockerError({
      detail: `the image '${input.image}' is not available locally and this tool never pulls. Run 'docker pull ${input.image}', or pass --image with any local image that has sh, find, stat -c, sha256sum, readlink and cp.`,
    });
  }
  return result;
});

const loadManifest = Effect.fn("containerVolume.loadManifest")(function* (staging: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(staging, MANIFEST_FILE)).pipe(
    Effect.flatMap(decodeManifest),
    Effect.mapError(() => new ContainerVolumeManifestMissingError({ staging })),
  );
});

const groupWorktrees = (entries: ReadonlyArray<ListingEntry>, volumeMount: string) => {
  const roots = new Map<string, { repo: string; dir: string; entries: Array<ListingEntry> }>();
  const stray: Array<string> = [];
  for (const entry of entries) {
    if (!entry.path.startsWith(`${WORKTREES_RELATIVE_PATH}/`)) continue;
    const segments = entry.path.split("/");
    const repo = segments[1] as string;
    if (segments.length === 2) {
      if (entry.type !== "Directory") stray.push(entry.path);
    } else if (segments.length === 3) {
      if (entry.type === "Directory") {
        roots.set(`${repo}/${segments[2]}`, { repo, dir: segments[2] as string, entries: [] });
      } else {
        stray.push(entry.path);
      }
    }
  }
  for (const entry of entries) {
    const segments = entry.path.split("/");
    if (segments[0] !== WORKTREES_RELATIVE_PATH || segments.length < 4) continue;
    roots
      .get(`${segments[1]}/${segments[2]}`)
      ?.entries.push({ ...entry, path: segments.slice(3).join("/") });
  }
  const worktrees = [...roots.values()]
    .sort((left, right) => compareText(`${left.repo}/${left.dir}`, `${right.repo}/${right.dir}`))
    .map((root) => ({
      repo: root.repo,
      dir: root.dir,
      containerPath: `${volumeMount}/${WORKTREES_RELATIVE_PATH}/${root.repo}/${root.dir}`,
      entries: root.entries,
      entryCount: root.entries.length,
      totalBytes: root.entries.reduce(
        (total, entry) => total + (entry.type === "File" ? entry.sizeBytes : 0),
        0,
      ),
    }));
  return { worktrees, stray: stray.sort() };
};

const manifestEntriesByPath = (manifest: ContainerVolumeManifest) => {
  const known = new Map<
    string,
    { readonly type: ListingEntry["type"] | null; readonly sizeBytes: number | null }
  >();
  known.set(WORKTREES_RELATIVE_PATH, { type: null, sizeBytes: null });
  known.set(ATTACHMENTS_RELATIVE_PATH, { type: null, sizeBytes: null });
  known.set(RUNTIME_STATE_RELATIVE_PATH, { type: null, sizeBytes: null });
  for (const worktree of manifest.worktrees) {
    known.set(`${WORKTREES_RELATIVE_PATH}/${worktree.repo}`, {
      type: "Directory",
      sizeBytes: null,
    });
    const root = `${WORKTREES_RELATIVE_PATH}/${worktree.repo}/${worktree.dir}`;
    known.set(root, { type: "Directory", sizeBytes: null });
    for (const entry of worktree.entries) {
      known.set(`${root}/${entry.path}`, {
        type: entry.type,
        sizeBytes: entry.type === "File" ? entry.sizeBytes : null,
      });
    }
  }
  for (const stray of manifest.strayWorktreeEntries) {
    known.set(stray, { type: null, sizeBytes: null });
  }
  for (const attachment of manifest.attachments) {
    known.set(`${ATTACHMENTS_RELATIVE_PATH}/${attachment.path}`, {
      type: "File",
      sizeBytes: attachment.sizeBytes,
    });
  }
  for (const raw of manifest.database?.raw ?? []) {
    known.set(`userdata/${raw.name}`, { type: "File", sizeBytes: raw.sizeBytes });
  }
  return known;
};

const diffProbeAgainstManifest = (
  manifest: ContainerVolumeManifest,
  probe: Inventory,
  otherDatabases: ReadonlyArray<string>,
) => {
  const known = manifestEntriesByPath(manifest);
  const probed = new Map(probe.entries.map((entry) => [entry.path, entry]));
  const added: Array<string> = [];
  const removed: Array<string> = [];
  const changed: Array<string> = [];
  for (const entry of probe.entries) {
    const expected = known.get(entry.path);
    if (expected === undefined) added.push(entry.path);
    else if (
      (expected.type !== null && expected.type !== entry.type) ||
      (expected.sizeBytes !== null &&
        entry.type === "File" &&
        expected.sizeBytes !== entry.sizeBytes)
    ) {
      changed.push(entry.path);
    }
  }
  for (const [knownPath, expected] of known) {
    if (!probed.has(knownPath) && (expected.type !== null || knownPath.startsWith("worktrees/"))) {
      removed.push(knownPath);
    }
  }
  for (const hash of probe.hashes) {
    const raw = manifest.database?.raw.find(
      (candidate) => `userdata/${candidate.name}` === hash.path,
    );
    if (raw !== undefined && raw.sha256 !== hash.sha256 && !changed.includes(hash.path)) {
      changed.push(hash.path);
    }
    if (raw === undefined && !added.includes(hash.path)) added.push(hash.path);
  }
  for (const other of otherDatabases) {
    if (!manifest.otherDatabases.includes(other)) added.push(other);
  }
  for (const other of manifest.otherDatabases) {
    if (!otherDatabases.includes(other)) removed.push(other);
  }
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
};

const volumeFilesOf = (probe: {
  readonly before: Inventory;
  readonly tree: ReadonlyArray<VolumeTreeEntry>;
}): ReadonlyArray<VolumeTreeEntry> => [
  ...probe.tree,
  ...probe.before.entries
    .filter(
      (entry) =>
        isUnder(entry.path, WORKTREES_RELATIVE_PATH) ||
        isUnder(entry.path, ATTACHMENTS_RELATIVE_PATH),
    )
    .map((entry) => ({ path: entry.path, type: entry.type, sizeBytes: entry.sizeBytes })),
];

const listOrphans = (input: {
  readonly manifest: ContainerVolumeManifest;
  readonly files: ReadonlyArray<VolumeTreeEntry>;
  readonly attachmentsOnMac: ReadonlySet<string>;
}): Array<string> => {
  const worktreeRoots = input.manifest.worktrees.map(
    (worktree) => `${WORKTREES_RELATIVE_PATH}/${worktree.repo}/${worktree.dir}`,
  );
  const stray = new Set(input.manifest.strayWorktreeEntries);
  const databaseFiles = new Set(
    input.manifest.database === null ? [] : DATABASE_FILE_NAMES.map((name) => `userdata/${name}`),
  );
  const attachmentPrefix = `${ATTACHMENTS_RELATIVE_PATH}/`;
  const accounted = (file: VolumeTreeEntry) =>
    file.type === "Directory" ||
    REGENERABLE_VOLUME_PATHS.some((rule) => isUnder(file.path, rule.path)) ||
    databaseFiles.has(file.path) ||
    stray.has(file.path) ||
    worktreeRoots.some((root) => isUnder(file.path, root)) ||
    (file.path.startsWith(attachmentPrefix) &&
      input.attachmentsOnMac.has(file.path.slice(attachmentPrefix.length)));
  return input.files
    .filter((file) => !accounted(file))
    .map((file) => file.path)
    .sort();
};

const inspectCopiedDatabase = Effect.fn("containerVolume.inspectCopiedDatabase")(function* (input: {
  readonly attemptDir: string;
  readonly vacuumTarget: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "container-volume-" });
  for (const name of DATABASE_FILE_NAMES) {
    const copied = path.join(input.attemptDir, "userdata", name);
    if (yield* fs.exists(copied)) yield* fs.copyFile(copied, path.join(scratch, name));
  }
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Record<string, unknown>>`PRAGMA integrity_check`;
    const verdict = rows.length === 1 ? Object.values(rows[0] as Record<string, unknown>)[0] : null;
    if (verdict !== "ok") {
      return yield* new ContainerVolumeAttemptFailed({
        reason: `the copied database failed its integrity check (${rows.length} row(s), first: ${String(verdict)})`,
      });
    }
    const latest = (yield* readMigrationHistory("main").pipe(Effect.orElseSucceed(() => []))).at(
      -1,
    );
    // One self-contained file with no -wal, which is the layout the importer reads.
    yield* sql`VACUUM INTO ${input.vacuumTarget}`;
    return latest === undefined
      ? null
      : { id: Number(latest.migration_id), name: String(latest.name) };
  }).pipe(
    Effect.provide(
      NodeSqliteClient.layer({ filename: path.join(scratch, DATABASE_FILE_NAMES[0] as string) }),
    ),
  );
});

const describeCaseCollisions = (collisions: ReturnType<typeof findCaseCollisions>) =>
  collisions.map(([first, second]) => `${first} <-> ${second}`);

// Asks the disk instead of writing a probe file, so a dry run leaves the target untouched.
const ignoresLetterCase = Effect.fn("containerVolume.ignoresLetterCase")(function* (
  folder: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(folder);
  while (true) {
    const name = path.basename(current);
    const upper = name.toUpperCase();
    const swapped = upper === name ? name.toLowerCase() : upper;
    const original = yield* fs.stat(current).pipe(Effect.option);
    if (swapped !== name && Option.isSome(original)) {
      const other = yield* fs.stat(path.join(path.dirname(current), swapped)).pipe(Effect.option);
      return (
        Option.isSome(other) &&
        other.value.dev === original.value.dev &&
        Option.getOrUndefined(other.value.ino) === Option.getOrUndefined(original.value.ino)
      );
    }
    const parent = path.dirname(current);
    if (parent === current) return true;
    current = parent;
  }
});

const checkAttempt = Effect.fn("containerVolume.checkAttempt")(function* (input: {
  readonly volume: string;
  readonly foldsCase: boolean;
  readonly stdout: string;
  readonly outDir: string;
}) {
  const path = yield* Path.Path;
  const parsed = yield* parseInventory(input.stdout);
  const collisions = input.foldsCase ? findCaseCollisions(parsed.before.entries) : [];
  if (collisions.length > 0) {
    return yield* new ContainerVolumeCaseCollisionError({
      volume: input.volume,
      pairs: describeCaseCollisions(collisions),
    });
  }
  if (!inventoriesMatch(parsed.before, parsed.after)) {
    return yield* new ContainerVolumeAttemptFailed({
      reason: "the volume changed while it was being copied",
    });
  }
  for (const prefix of [
    ATTACHMENTS_RELATIVE_PATH,
    RUNTIME_STATE_RELATIVE_PATH,
    WORKTREES_RELATIVE_PATH,
  ]) {
    const expected = parsed.before.entries.filter((entry) => isUnder(entry.path, prefix));
    const actual = yield* walkMacEntries(input.outDir, prefix);
    const differences = compareListings(expected, actual, {});
    const first = [...differences.missing, ...differences.changed, ...differences.extra][0];
    if (first !== undefined) {
      return yield* new ContainerVolumeAttemptFailed({
        reason: `the copy of '${prefix}' differs from the volume at '${first}'`,
      });
    }
  }
  for (const hash of parsed.before.hashes) {
    const copied = yield* hashFile(path.join(input.outDir, hash.path));
    if (copied !== hash.sha256) {
      return yield* new ContainerVolumeAttemptFailed({
        reason: `the copy of '${hash.path}' has a different sha256 than the volume's file`,
      });
    }
  }
  let migrationLevel: { id: number; name: string } | null = null;
  const vacuumTarget = path.join(input.outDir, "staged.sqlite");
  if (parsed.before.hashes.length > 0) {
    if (!parsed.before.hashes.some((hash) => hash.path === DATABASE_RELATIVE_PATH)) {
      return yield* new ContainerVolumeAttemptFailed({
        reason: "the volume has a -wal or -shm file but no statev2.sqlite",
      });
    }
    migrationLevel = yield* inspectCopiedDatabase({ attemptDir: input.outDir, vacuumTarget });
  }
  return { parsed, migrationLevel, vacuumTarget };
});

export const snapshotContainerVolume = Effect.fn("snapshotContainerVolume")(function* (
  input: {
    readonly volume: string;
    readonly to: string;
    readonly image: string;
    readonly volumeMount: string;
    readonly attempts: number;
  },
  options: ContainerVolumeOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (!VOLUME_NAME_PATTERN.test(input.volume)) {
    return yield* new ContainerVolumeInvalidInputError({
      field: "--volume",
      reason: `'${input.volume}' is not a Docker volume name (letters, digits, '_', '.', '-')`,
    });
  }
  if (!Number.isInteger(input.attempts) || input.attempts < 1) {
    return yield* new ContainerVolumeInvalidInputError({
      field: "--attempts",
      reason: "must be at least 1",
    });
  }
  yield* ensureOutsideSharedHome(input.to, { role: "staging", sharedHome: options.sharedHome });
  if (yield* fs.exists(input.to)) {
    const present = yield* fs.readDirectory(input.to).pipe(Effect.orElseSucceed(() => ["?"]));
    if (present.length > 0) {
      return yield* new ContainerVolumeStagingNotEmptyError({ path: input.to });
    }
  }

  const docker = options.docker ?? (yield* makeDockerRunner());
  if (!(yield* volumeExists(docker, input.volume))) {
    return yield* new ContainerVolumeMissingError({ volume: input.volume });
  }
  yield* fs.makeDirectory(input.to, { recursive: true, mode: 0o700 });
  const foldsCase = yield* ignoresLetterCase(input.to);

  // A running container's T3 may write while the files are copied one by one, so a copy can tear.
  // An attempt only counts when the volume looked the same before and after.
  const reasons: Array<string> = [];
  let success:
    | (Effect.Success<ReturnType<typeof checkAttempt>> & {
        readonly attemptDir: string;
        readonly attempt: number;
      })
    | undefined;
  for (let attempt = 1; attempt <= input.attempts; attempt += 1) {
    const attemptDir = path.join(input.to, `.attempt-${attempt}`);
    yield* fs.makeDirectory(attemptDir, { mode: 0o700 });
    const outDir = yield* fs.realPath(attemptDir);
    const removeAttempt = fs.remove(attemptDir, { recursive: true, force: true });
    const outcome = yield* Effect.gen(function* () {
      const result = yield* runVolumeScript(docker, {
        volume: input.volume,
        image: input.image,
        script: COPY_SCRIPT,
        outDir,
      });
      if (result.exitCode !== 0) {
        return yield* new ContainerVolumeAttemptFailed({
          reason: `docker exited ${result.exitCode}: ${result.stderr.slice(-400)}`,
        });
      }
      return yield* checkAttempt({
        volume: input.volume,
        foldsCase,
        stdout: result.stdout,
        outDir,
      }).pipe(
        Effect.mapError((cause) =>
          isAttemptFailed(cause) || isCaseCollision(cause)
            ? cause
            : new ContainerVolumeAttemptFailed({ reason: describeFailure(cause) }),
        ),
      );
    }).pipe(
      Effect.catchTags({ ContainerVolumeAttemptFailed: (failure) => Effect.succeed(failure) }),
      Effect.onError(() => removeAttempt.pipe(Effect.ignore)),
    );
    if (!isAttemptFailed(outcome)) {
      success = { ...outcome, attemptDir, attempt };
      break;
    }
    yield* removeAttempt;
    reasons.push(`attempt ${attempt}: ${outcome.reason}`);
    yield* Console.log(`Attempt ${attempt} of ${input.attempts} failed: ${outcome.reason}`);
    if (attempt < input.attempts) yield* Effect.sleep(options.retryDelay ?? "2 seconds");
  }
  if (success === undefined) {
    return yield* new ContainerVolumeSnapshotFailedError({
      volume: input.volume,
      attempts: input.attempts,
      reasons,
    });
  }

  const { attemptDir, parsed, migrationLevel, vacuumTarget } = success;
  const hasDatabase = parsed.before.hashes.length > 0;
  yield* fs.makeDirectory(path.join(input.to, "userdata"), { recursive: true });
  if (hasDatabase) {
    yield* fs.rename(vacuumTarget, path.join(input.to, DATABASE_RELATIVE_PATH));
    yield* fs.chmod(path.join(input.to, DATABASE_RELATIVE_PATH), 0o600);
  }
  for (const relative of [
    ATTACHMENTS_RELATIVE_PATH,
    RUNTIME_STATE_RELATIVE_PATH,
    WORKTREES_RELATIVE_PATH,
  ]) {
    const present = yield* fs.lstat(path.join(attemptDir, relative)).pipe(Effect.option);
    if (Option.isSome(present)) {
      yield* fs.rename(path.join(attemptDir, relative), path.join(input.to, relative));
    }
  }
  yield* fs.remove(attemptDir, { recursive: true });

  const stagedDatabase = hasDatabase
    ? {
        path: DATABASE_RELATIVE_PATH,
        sizeBytes: Number((yield* fs.stat(path.join(input.to, DATABASE_RELATIVE_PATH))).size),
        sha256: yield* hashFile(path.join(input.to, DATABASE_RELATIVE_PATH)),
      }
    : null;
  const raw = parsed.before.hashes.map((hash) => {
    const entry = parsed.before.entries.find((candidate) => candidate.path === hash.path);
    return {
      name: path.basename(hash.path),
      sizeBytes: entry?.sizeBytes ?? 0,
      mtimeSec: entry?.mtimeSec ?? 0,
      sha256: hash.sha256,
    };
  });
  const attachmentFiles = parsed.before.entries.filter(
    (entry) => entry.type === "File" && entry.path.startsWith(`${ATTACHMENTS_RELATIVE_PATH}/`),
  );
  const attachments = yield* Effect.forEach(
    attachmentFiles,
    (entry) =>
      hashFile(path.join(input.to, entry.path)).pipe(
        Effect.map((sha256) => ({
          path: entry.path.slice(ATTACHMENTS_RELATIVE_PATH.length + 1),
          sizeBytes: entry.sizeBytes,
          sha256,
        })),
      ),
    { concurrency: 8 },
  );
  const { worktrees, stray } = groupWorktrees(parsed.before.entries, input.volumeMount);
  const t3Version = yield* fs.readFileString(path.join(input.to, RUNTIME_STATE_RELATIVE_PATH)).pipe(
    Effect.flatMap(decodeRuntimeState),
    Effect.map((state) => state.serverVersion ?? null),
    Effect.orElseSucceed(() => null),
  );
  const nothing =
    !hasDatabase &&
    parsed.otherDatabases.length === 0 &&
    attachments.length === 0 &&
    worktrees.length === 0 &&
    stray.length === 0;

  const manifest: ContainerVolumeManifest = {
    version: 1,
    volume: input.volume,
    image: input.image,
    volumeMount: input.volumeMount,
    createdAt: DateTime.formatIso(yield* DateTime.now),
    attempts: success.attempt,
    state: nothing ? "nothing-to-migrate" : "snapshotted",
    source: { t3Version, migrationLevel },
    database: stagedDatabase === null ? null : { raw, staged: stagedDatabase, integrity: "ok" },
    otherDatabases: [...parsed.otherDatabases],
    attachments: attachments.sort(byPath),
    worktrees,
    strayWorktreeEntries: stray,
    probeDigest: probeDigest(parsed.before, parsed.otherDatabases),
  };
  const manifestPath = path.join(input.to, MANIFEST_FILE);
  yield* fs.writeFileString(manifestPath, yield* encodeManifest(manifest), {
    flag: "wx",
    mode: 0o600,
  });
  yield* fs.chmod(manifestPath, 0o600);

  yield* Console.log(formatSnapshotSummary(manifest));
  return manifest;
}, Effect.scoped);

const formatSnapshotSummary = (manifest: ContainerVolumeManifest): string => {
  const lines = [`Volume ${manifest.volume} (image ${manifest.image})`];
  lines.push(
    `  Source T3 version: ${manifest.source.t3Version ?? "unknown"}; migration level: ${manifest.source.migrationLevel === null ? "unknown" : `${manifest.source.migrationLevel.id} ${manifest.source.migrationLevel.name}`}`,
  );
  if (manifest.database !== null) {
    const rawBytes = manifest.database.raw.reduce((total, file) => total + file.sizeBytes, 0);
    lines.push(
      `  Database: ${formatBytes(rawBytes)} raw, ${formatBytes(manifest.database.staged.sizeBytes)} staged, integrity ${manifest.database.integrity}`,
    );
  }
  const attachmentBytes = manifest.attachments.reduce((total, file) => total + file.sizeBytes, 0);
  lines.push(`  Attachments: ${manifest.attachments.length} (${formatBytes(attachmentBytes)})`);
  for (const worktree of manifest.worktrees) {
    lines.push(
      `  Worktree ${worktree.repo}/${worktree.dir}: ${worktree.entryCount} entries, ${formatBytes(worktree.totalBytes)} (${worktree.containerPath})`,
    );
  }
  for (const other of manifest.otherDatabases) {
    lines.push(`  WARNING: other database '${other}' is not imported by this tool`);
  }
  for (const stray of manifest.strayWorktreeEntries) {
    lines.push(`  WARNING: stray entry '${stray}' is not inside a <repo>/<dir> worktree`);
  }
  lines.push(`  Attempts used: ${manifest.attempts}`);
  lines.push(
    manifest.state === "nothing-to-migrate"
      ? `VOLUME ${manifest.volume} NOTHING-TO-MIGRATE`
      : `VOLUME ${manifest.volume} SNAPSHOTTED db=${manifest.database === null ? "no" : "yes"} worktrees=${manifest.worktrees.length} attachments=${manifest.attachments.length}`,
  );
  return lines.join("\n");
};

const inspectWorktreeTarget = Effect.fn("containerVolume.inspectWorktreeTarget")(function* (
  manifest: ContainerVolumeManifest,
  worktree: ContainerVolumeManifest["worktrees"][number],
  rules: ReadonlyArray<ContainerPathMapRule>,
) {
  const fs = yield* FileSystem.FileSystem;
  const target = rewriteContainerPath(rules, worktree.containerPath)?.rewritten;
  if (target === undefined) return { kind: "unmapped" as const };
  const info = yield* fs.lstat(target).pipe(Effect.option);
  if (Option.isNone(info)) return { kind: "absent" as const, target };
  if (info.value.type !== "Directory") {
    return {
      kind: "present" as const,
      target,
      differences: {
        missing: [],
        changed: [target],
        modifiedAfterCopy: [],
        extra: [],
      } satisfies ListingDifferences,
    };
  }
  const actual = yield* walkMacEntries(target, "");
  return {
    kind: "present" as const,
    target,
    differences: compareListings(worktree.entries, actual, {
      createdAtSec: Math.floor(Date.parse(manifest.createdAt) / 1000),
      rootGitFileExempt: true,
    }),
  };
});

const GITDIR_POINTER = /^gitdir:\s*(.+?)\/\.git\/worktrees\/[^/]+\s*$/;

const deriveMacRepoRoots = Effect.fn("containerVolume.deriveMacRepoRoots")(function* (
  staging: string,
  manifest: ContainerVolumeManifest,
  rules: ReadonlyArray<ContainerPathMapRule>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const roots = new Set<string>();
  for (const worktree of manifest.worktrees) {
    const gitPath = path.join(
      staging,
      WORKTREES_RELATIVE_PATH,
      worktree.repo,
      worktree.dir,
      ".git",
    );
    const info = yield* fs.lstat(gitPath).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") continue;
    const text = yield* fs.readFileString(gitPath).pipe(Effect.orElseSucceed(() => ""));
    const pointer = GITDIR_POINTER.exec(text.trim())?.[1];
    if (pointer === undefined) continue;
    const repoRoot = path.resolve(worktree.containerPath, pointer);
    const mapped = mapStoredPath(rules, repoRoot)?.rewritten;
    if (mapped !== undefined && (yield* fs.exists(mapped))) roots.add(mapped);
  }
  return [...roots].sort();
});

const copyWorktreeTree = Effect.fn("containerVolume.copyWorktreeTree")(function* (
  source: string,
  target: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootInfo = yield* fs.lstat(source);
  const entries = yield* walkMacEntries(source, "");
  const directories: Array<{ readonly target: string; readonly perm: number }> = [];
  for (const entry of entries) {
    const from = path.join(source, entry.path);
    const to = path.join(target, entry.path);
    if (entry.type === "Directory") {
      yield* fs.makeDirectory(to);
      directories.push({ target: to, perm: entry.perm });
    } else if (entry.type === "File") {
      yield* fs.copyFile(from, to);
      yield* fs.chmod(to, entry.perm);
      const info = yield* fs.lstat(from);
      const mtime = Option.getOrElse(info.mtime, () => entry.mtimeSec);
      yield* fs.utimes(to, mtime, mtime);
    } else if (entry.type === "SymbolicLink") {
      yield* fs.symlink(yield* fs.readLink(from), to);
    } else {
      return yield* new ContainerVolumeUnsupportedEntryError({ path: from });
    }
  }
  // Set last, so a read-only directory does not block writing its own contents.
  for (const directory of directories.reverse()) yield* fs.chmod(directory.target, directory.perm);
  yield* fs.chmod(target, rootInfo.mode & 0o777);
});

export const copyContainerWorktrees = Effect.fn("copyContainerWorktrees")(function* (
  input: { readonly staging: string; readonly map: string; readonly apply: boolean },
  options: ContainerVolumeOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = yield* loadManifest(input.staging);
  const rules = yield* loadContainerPathMap(input.map);

  const planned: Array<
    typeof WorktreeCopyResult.Type & { readonly worktree: (typeof manifest.worktrees)[number] }
  > = [];
  for (const worktree of manifest.worktrees) {
    const staged = path.join(input.staging, WORKTREES_RELATIVE_PATH, worktree.repo, worktree.dir);
    const mapped = rewriteContainerPath(rules, worktree.containerPath)?.rewritten;
    if (mapped !== undefined) {
      yield* ensureOutsideSharedHome(mapped, {
        role: "worktree-target",
        sharedHome: options.sharedHome,
      });
    }
    const inspected = yield* inspectWorktreeTarget(manifest, worktree, rules);
    let status: WorktreeCopyStatus;
    let detail: ReadonlyArray<string> = [];
    if (inspected.kind === "unmapped") {
      status = "unmapped";
    } else if (inspected.kind === "absent") {
      const collisions = (yield* ignoresLetterCase(inspected.target))
        ? findCaseCollisions(worktree.entries)
        : [];
      if (collisions.length === 0) {
        status = "copy";
      } else {
        status = "blocked";
        detail = [
          `${collisions.length} pair(s) of paths differ only in letter case, and the target's disk ignores case, so they cannot be copied side by side. Delete or rename one path of each pair inside the volume, then snapshot again:`,
          ...describeCaseCollisions(collisions).slice(0, 5),
        ];
      }
    } else if (
      inspected.differences.missing.length === 0 &&
      inspected.differences.changed.length === 0
    ) {
      status = "already-copied";
    } else {
      status = "conflict";
      detail = [...inspected.differences.missing, ...inspected.differences.changed].slice(0, 5);
    }
    planned.push({ staged, target: mapped, status, detail, worktree });
  }

  const roots = yield* deriveMacRepoRoots(input.staging, manifest, rules);
  const found = yield* findContainerWorktreeRecords(roots, rules);
  const unlockedRecords = found.records
    .filter((record) => !record.locked)
    .map((record) => unlockedPrunableRecordMessage(record));
  const applying = input.apply && unlockedRecords.length === 0;

  let copied = 0;
  const mismatches: Array<ContainerVolumeCopyMismatchError> = [];
  const results: Array<typeof WorktreeCopyResult.Type> = [];
  for (const { worktree, ...entry } of planned) {
    let status = entry.status;
    let detail = entry.detail;
    if (applying && status === "copy" && entry.target !== undefined) {
      const target = entry.target;
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      const created = yield* fs.makeDirectory(target).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          fs
            .exists(target)
            .pipe(
              Effect.flatMap((exists) => (exists ? Effect.succeed(false) : Effect.fail(error))),
            ),
        ),
      );
      if (!created) {
        status = "conflict";
        detail = ["the target appeared while copying; nothing was written into it"];
      } else {
        const outcome = yield* copyWorktreeTree(entry.staged, target).pipe(
          Effect.asVoid,
          Effect.catch((error) => Effect.succeed(describeFailure(error))),
        );
        const actual = yield* walkMacEntries(target, "");
        const differences = compareListings(worktree.entries, actual, {
          rootGitFileExempt: true,
        });
        const lines = [
          ...(typeof outcome === "string" ? [outcome] : []),
          ...differences.missing.map((item) => `missing: ${item}`),
          ...differences.changed.map((item) => `changed: ${item}`),
          ...differences.extra.map((item) => `extra: ${item}`),
        ];
        if (lines.length === 0) copied += 1;
        else mismatches.push(new ContainerVolumeCopyMismatchError({ target, differences: lines }));
      }
    }
    results.push({ ...entry, status, detail });
  }

  const counts: Record<WorktreeCopyStatus, number> = {
    copy: 0,
    "already-copied": 0,
    conflict: 0,
    unmapped: 0,
    blocked: 0,
  };
  for (const result of results) counts[result.status] += 1;
  const copyCandidates = planned.filter((entry) => entry.status === "copy").length;

  const lines = [`Worktrees of volume ${manifest.volume}`];
  if (results.length === 0) lines.push("No worktrees in this snapshot");
  for (const result of results) {
    lines.push(`  ${result.staged} -> ${result.target ?? "(no map rule)"}: ${result.status}`);
    for (const item of result.detail) lines.push(`      ${item}`);
  }
  for (const record of unlockedRecords) lines.push(`  BLOCKED: ${record}`);
  if (!input.apply && results.length > 0) lines.push("Dry run; pass --apply to copy");
  lines.push(
    `VOLUME ${manifest.volume} WORKTREES copy=${copyCandidates} copied=${copied} already-copied=${counts["already-copied"]} conflict=${counts.conflict} unmapped=${counts.unmapped} blocked=${counts.blocked}`,
  );
  yield* Console.log(lines.join("\n"));

  const [firstMismatch] = mismatches;
  if (firstMismatch !== undefined) return yield* firstMismatch;
  return {
    volume: manifest.volume,
    results,
    copyCandidates,
    copied,
    alreadyCopied: counts["already-copied"],
    conflict: counts.conflict,
    unmapped: counts.unmapped,
    blocked: counts.blocked,
    unlockedRecords,
  };
});

const COPY_OK_STATUSES: ReadonlySet<WorktreeCopyStatus> = new Set(["copy", "already-copied"]);

const worktreesBlocked = (result: Effect.Success<ReturnType<typeof copyContainerWorktrees>>) => {
  const notOk = result.results.filter((entry) => !COPY_OK_STATUSES.has(entry.status));
  return notOk.length === 0 && result.unlockedRecords.length === 0
    ? undefined
    : new ContainerVolumeWorktreesBlockedError({
        volume: result.volume,
        conflict: result.conflict,
        unmapped: result.unmapped,
        blocked: result.blocked,
        unlockedRecords: result.unlockedRecords,
        results: notOk,
      });
};

const checkThreads = Effect.fn("containerVolume.checkThreads")(function* (input: {
  readonly stagedDatabase: string;
  readonly macDatabase: string;
  readonly rules: ReadonlyArray<ContainerPathMapRule>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "container-volume-verify-" });
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`ATTACH DATABASE ${immutableDatabaseUri(input.stagedDatabase)} AS src`;
    yield* sql`ATTACH DATABASE ${immutableDatabaseUri(input.macDatabase)} AS mac`;

    const legacyThreads = yield* countLegacySourceThreads();
    if (legacyThreads > 0) {
      return {
        legacyThreads,
        expectedIds: [] as Array<string>,
        failed: [] as Array<{ threadId: string; reason: ThreadFailureReason; detail: string }>,
        skipped: [] as Array<{ reason: string; count: number }>,
      };
    }
    const families = yield* selectImportFamilies();
    const expected = new Set(families.importThreadIds);

    // Only columns that exist since migration 055 are read, so an older source still works.
    const rows = yield* sql<{
      thread_id: string;
      src_root: string | null;
      src_worktree: string | null;
      src_messages: number;
      mac_thread: string | null;
      mac_deleted_at: string | null;
      mac_payload_deleted_at: string | null;
      mac_worktree: string | null;
      mac_project: string | null;
      mac_project_deleted_at: string | null;
      mac_root: string | null;
      mac_messages: number | null;
    }>`
      SELECT s.thread_id AS thread_id,
        sp.workspace_root AS src_root,
        json_extract(s.payload_json, '$.worktreePath') AS src_worktree,
        (SELECT COUNT(*) FROM src.orchestration_v2_projection_messages m WHERE m.thread_id = s.thread_id) AS src_messages,
        t.thread_id AS mac_thread,
        t.deleted_at AS mac_deleted_at,
        json_extract(t.payload_json, '$.deletedAt') AS mac_payload_deleted_at,
        json_extract(t.payload_json, '$.worktreePath') AS mac_worktree,
        mp.project_id AS mac_project,
        mp.deleted_at AS mac_project_deleted_at,
        mp.workspace_root AS mac_root,
        (SELECT COUNT(*) FROM mac.orchestration_v2_projection_messages m WHERE m.thread_id = t.thread_id) AS mac_messages
      FROM src.orchestration_v2_projection_threads s
      LEFT JOIN src.projection_projects sp ON sp.project_id = s.project_id
      LEFT JOIN mac.orchestration_v2_projection_threads t ON t.thread_id = s.thread_id
      LEFT JOIN mac.projection_projects mp ON mp.project_id = t.project_id
      ORDER BY s.thread_id`;

    const failed: Array<{ threadId: string; reason: ThreadFailureReason; detail: string }> = [];
    for (const row of rows) {
      if (!expected.has(row.thread_id)) continue;
      const fail = (reason: ThreadFailureReason, detail: string) =>
        failed.push({ threadId: row.thread_id, reason, detail });

      const root = row.src_root === null ? undefined : mapStoredPath(input.rules, row.src_root);
      const worktree =
        row.src_worktree === null ? null : mapStoredPath(input.rules, String(row.src_worktree));
      if (root === undefined || worktree === undefined) {
        fail(
          "unmapped-source-path",
          `no map rule for ${root === undefined ? `the project root '${row.src_root}'` : `the worktree '${row.src_worktree}'`}`,
        );
      } else if (row.mac_thread === null) {
        fail("missing", "no thread with this id on the Mac");
      } else if (row.mac_deleted_at !== null || row.mac_payload_deleted_at !== null) {
        fail("deleted-on-mac", "the Mac thread is deleted");
      } else if (
        row.mac_project === null ||
        row.mac_project_deleted_at !== null ||
        row.mac_root !== root.rewritten
      ) {
        fail(
          "wrong-project",
          `expected a live project at '${root.rewritten}', found ${row.mac_project === null ? "none" : `'${row.mac_root}'${row.mac_project_deleted_at === null ? "" : " (deleted)"}`}`,
        );
      } else if ((row.mac_worktree ?? null) !== (worktree === null ? null : worktree.rewritten)) {
        fail(
          "wrong-worktree-path",
          `expected '${worktree === null ? "none" : worktree.rewritten}', found '${row.mac_worktree ?? "none"}'`,
        );
      } else if (Number(row.mac_messages ?? 0) < Number(row.src_messages)) {
        fail(
          "fewer-messages",
          `${row.mac_messages ?? 0} on the Mac, ${row.src_messages} in the volume`,
        );
      }
    }

    const skippedByReason = new Map<string, number>();
    for (const skipped of families.skipped) {
      skippedByReason.set(skipped.reason, (skippedByReason.get(skipped.reason) ?? 0) + 1);
    }
    return {
      legacyThreads: 0,
      expectedIds: families.importThreadIds,
      failed,
      skipped: [...skippedByReason].map(([reason, count]) => ({ reason, count })),
    };
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: path.join(scratch, "verify.sqlite") })),
  );
});

export const verifyContainerVolume = Effect.fn("verifyContainerVolume")(function* (
  input: {
    readonly staging: string;
    readonly db?: string | undefined;
    readonly map?: string | undefined;
    readonly macAttachments?: string | undefined;
    readonly report?: string | undefined;
    readonly acceptOrphans?: boolean | undefined;
  },
  options: ContainerVolumeOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (input.db !== undefined) {
    yield* ensureOutsideSharedHome(input.db, { role: "db", sharedHome: options.sharedHome });
  }
  if (input.report !== undefined) {
    yield* ensureOutsideSharedHome(input.report, {
      role: "report",
      sharedHome: options.sharedHome,
    });
    if (yield* fs.exists(input.report)) {
      return yield* new ContainerVolumeReportExistsError({ path: input.report });
    }
  }
  const manifest = yield* loadManifest(input.staging);
  const docker = options.docker ?? (yield* makeDockerRunner());

  const verdict: { state: ContainerVolumeVerifyState | undefined } = { state: undefined };
  const problems: Array<{ severity: "error" | "warning"; code: string; message: string }> = [];
  const decide = (state: ContainerVolumeVerifyState, code: string, message: string) => {
    verdict.state ??= state;
    problems.push({ severity: "error", code, message });
  };
  const warn = (code: string, message: string) =>
    problems.push({ severity: "warning", code, message });

  let volumeChanges: ContainerVolumeVerifyReport["volumeChanges"];
  let volumeFiles: ReadonlyArray<VolumeTreeEntry> | undefined;
  let orphans: ContainerVolumeVerifyReport["orphans"] = null;
  let threads: ContainerVolumeVerifyReport["threads"] = {
    expected: 0,
    ok: 0,
    failed: [],
    skipped: [],
  };
  const worktreeReports: Array<ContainerVolumeVerifyReport["worktrees"][number]> = [];
  let attachments: ContainerVolumeVerifyReport["attachments"] = {
    checked: false,
    expected: 0,
    ok: 0,
    missing: [],
  };

  let stagedTrusted = true;
  if (manifest.database !== null) {
    const stagedHash = yield* hashFile(
      path.join(input.staging, manifest.database.staged.path),
    ).pipe(Effect.option);
    if (Option.isNone(stagedHash) || stagedHash.value !== manifest.database.staged.sha256) {
      stagedTrusted = false;
      decide(
        "BLOCKED",
        "staged-database-changed",
        "The staged database no longer matches the manifest's sha256; it was replaced or edited.",
      );
    }
  }

  if (!(yield* volumeExists(docker, manifest.volume))) {
    decide("VOLUME-MISSING", "volume-missing", `Docker has no volume named '${manifest.volume}'.`);
  } else {
    const probe = yield* runVolumeScript(docker, {
      volume: manifest.volume,
      image: manifest.image,
      script: PROBE_SCRIPT,
    });
    if (probe.exitCode !== 0) {
      decide(
        "BLOCKED",
        "probe-failed",
        `Could not list the volume (docker exited ${probe.exitCode}): ${probe.stderr.slice(-400)}`,
      );
    } else {
      const parsed = yield* parseInventory(probe.stdout);
      if (!parsed.treeRootListed) {
        // A cut-short listing would otherwise read as a volume with no orphans.
        decide("BLOCKED", "probe-failed", "The volume listing has no entry for the volume root.");
      } else {
        volumeFiles = volumeFilesOf(parsed);
      }
      if (probeDigest(parsed.before, parsed.otherDatabases) !== manifest.probeDigest) {
        volumeChanges = diffProbeAgainstManifest(manifest, parsed.before, parsed.otherDatabases);
        decide(
          "VOLUME-CHANGED",
          "volume-changed",
          `The volume changed after the snapshot (added ${volumeChanges.added.length}, removed ${volumeChanges.removed.length}, changed ${volumeChanges.changed.length}). Stop that container's T3, then run snapshot again into a new folder. A volume with a database needs a new import too.`,
        );
      }
    }
  }

  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const finish = Effect.fn("containerVolume.finishVerify")(function* () {
    const state = verdict.state ?? "COMPLETE";
    const report: ContainerVolumeVerifyReport = {
      volume: manifest.volume,
      state,
      checkedAt,
      manifestCreatedAt: manifest.createdAt,
      threads,
      worktrees: worktreeReports,
      attachments,
      ...(volumeChanges === undefined ? {} : { volumeChanges }),
      orphans,
      problems,
    };
    yield* Console.log(formatVerifySummary(report, manifest));
    if (input.report !== undefined) {
      yield* fs.writeFileString(input.report, yield* encodeReport(report), {
        flag: "wx",
        mode: 0o600,
      });
      yield* fs.chmod(input.report, 0o600);
    }
    return report;
  });

  if (
    manifest.state === "nothing-to-migrate" &&
    manifest.attachments.length === 0 &&
    (volumeFiles === undefined ||
      listOrphans({ manifest, files: volumeFiles, attachmentsOnMac: new Set() }).length === 0)
  ) {
    verdict.state ??= "NOTHING-TO-MIGRATE";
    orphans = volumeFiles === undefined ? null : [];
    attachments = { checked: true, expected: 0, ok: 0, missing: [] };
    return yield* finish();
  }

  if (manifest.database === null && manifest.otherDatabases.length > 0) {
    decide(
      "BLOCKED",
      "other-databases",
      `The volume holds only databases this tool cannot import: ${manifest.otherDatabases.join(", ")}.`,
    );
  }
  if (manifest.strayWorktreeEntries.length > 0) {
    decide(
      "BLOCKED",
      "stray-worktree-entries",
      `Entries under worktrees/ are not inside a <repo>/<dir> folder: ${manifest.strayWorktreeEntries.join(", ")}.`,
    );
  }
  const needsMap = manifest.database !== null || manifest.worktrees.length > 0;
  if (manifest.database !== null && input.db === undefined) {
    decide("BLOCKED", "missing-db", "--db is required: the snapshot holds a database.");
  }
  if (needsMap && input.map === undefined) {
    decide(
      "BLOCKED",
      "missing-map",
      "--map is required: the snapshot holds a database or worktrees.",
    );
  }
  if (manifest.attachments.length > 0 && input.macAttachments === undefined) {
    decide(
      "BLOCKED",
      "missing-mac-attachments",
      `--mac-attachments is required: the snapshot holds ${manifest.attachments.length} attachment(s), and deleting the volume loses any that were not copied.`,
    );
  }
  let macDatabaseReady = false;
  if (manifest.database !== null && input.db !== undefined) {
    if (yield* hasNonEmptyWal(input.db)) {
      decide("BLOCKED", "wal-present", nonEmptyWalMessage(input.db));
    } else if (!(yield* fs.exists(input.db))) {
      decide("BLOCKED", "db-missing", `The --db file '${input.db}' does not exist.`);
    } else {
      macDatabaseReady = true;
    }
  }
  const rules = input.map === undefined ? undefined : yield* loadContainerPathMap(input.map);

  let expectedThreadIds: ReadonlyArray<string> = [];
  if (
    manifest.database !== null &&
    stagedTrusted &&
    macDatabaseReady &&
    input.db !== undefined &&
    rules !== undefined
  ) {
    const checked = yield* checkThreads({
      stagedDatabase: path.join(input.staging, manifest.database.staged.path),
      macDatabase: input.db,
      rules,
    });
    if (checked.legacyThreads > 0) {
      decide(
        "BLOCKED",
        "legacy-threads",
        `The staged database has ${checked.legacyThreads} V1 thread(s) the server has not imported yet; start the container's T3 once, then snapshot again.`,
      );
    } else {
      expectedThreadIds = checked.expectedIds;
      threads = {
        expected: checked.expectedIds.length,
        ok: checked.expectedIds.length - checked.failed.length,
        failed: checked.failed,
        skipped: checked.skipped,
      };
      if (checked.failed.length > 0) {
        decide(
          "INCOMPLETE",
          "threads-missing",
          `${checked.failed.length} of ${checked.expectedIds.length} threads are not on the Mac as expected.`,
        );
      }
    }
  }

  if (rules !== undefined) {
    for (const worktree of manifest.worktrees) {
      const inspected = yield* inspectWorktreeTarget(manifest, worktree, rules);
      const differences: ListingDifferences =
        inspected.kind === "present"
          ? inspected.differences
          : { missing: [], changed: [], modifiedAfterCopy: [], extra: [] };
      const status =
        inspected.kind === "unmapped"
          ? "unmapped"
          : inspected.kind === "absent"
            ? "target-missing"
            : differences.missing.length > 0 || differences.changed.length > 0
              ? "differs"
              : "ok";
      worktreeReports.push({
        containerPath: worktree.containerPath,
        target: inspected.kind === "unmapped" ? null : inspected.target,
        status,
        missing: firstPaths(differences.missing),
        changed: firstPaths(differences.changed),
        modifiedAfterCopy: firstPaths(differences.modifiedAfterCopy),
        extra: firstPaths(differences.extra),
      });
      if (status !== "ok") {
        decide(
          "INCOMPLETE",
          `worktree-${status}`,
          `Worktree ${worktree.containerPath} is not fully on the Mac (${status}${differences.missing[0] === undefined ? "" : `; missing ${differences.missing[0]}`}${differences.changed[0] === undefined ? "" : `; changed ${differences.changed[0]}`}).`,
        );
      }
    }
    const roots = yield* deriveMacRepoRoots(input.staging, manifest, rules);
    const found = yield* findContainerWorktreeRecords(roots, rules);
    for (const record of found.records) {
      if (!record.locked)
        warn("unlocked-prunable-worktree-record", unlockedPrunableRecordMessage(record));
    }
  }

  const attachmentsOnMac = new Set<string>();
  if (manifest.attachments.length === 0) {
    attachments = { checked: true, expected: 0, ok: 0, missing: [] };
  } else if (input.macAttachments !== undefined) {
    const macAttachments = input.macAttachments;
    const threadOfAttachment = attachmentThreadLookup(expectedThreadIds);
    const checked = yield* Effect.forEach(
      manifest.attachments,
      (attachment) =>
        Effect.gen(function* () {
          const macFile = path.join(macAttachments, attachment.path);
          const found = yield* fs.lstat(macFile).pipe(Effect.option);
          const sameSize =
            Option.isSome(found) &&
            found.value.type === "File" &&
            Number(found.value.size) === attachment.sizeBytes;
          const sha256 = sameSize ? yield* hashFile(macFile).pipe(Effect.option) : Option.none();
          return {
            path: attachment.path,
            onMac: Option.getOrUndefined(sha256) === attachment.sha256,
          };
        }),
      { concurrency: 8 },
    );
    const missing: Array<string> = [];
    for (const attachment of checked) {
      if (attachment.onMac) attachmentsOnMac.add(attachment.path);
      else missing.push(attachment.path);
    }
    attachments = {
      checked: true,
      expected: manifest.attachments.length,
      ok: attachmentsOnMac.size,
      missing,
    };
    const threadMissing = missing.filter((item) => threadOfAttachment(item) !== undefined);
    if (threadMissing.length > 0) {
      decide(
        "INCOMPLETE",
        "attachments-missing",
        `${threadMissing.length} attachment(s) of imported threads are missing from '${input.macAttachments}' or differ in size or sha256.`,
      );
    }
  }

  if (volumeFiles !== undefined) {
    orphans = listOrphans({ manifest, files: volumeFiles, attachmentsOnMac });
    if (orphans.length > 0 && input.acceptOrphans === true) {
      verdict.state ??= "ACCEPTED-ORPHANS";
      warn(
        "orphans-accepted",
        `${orphans.length} file(s) in the volume are not on the Mac and were accepted with --accept-orphans; deleting the volume loses them.`,
      );
    } else if (orphans.length > 0) {
      decide(
        "HAS-ORPHANS",
        "orphans",
        `${orphans.length} file(s) in the volume are not on the Mac and are not known to be regenerable. Copy out what you need, or review the list in --report and pass --accept-orphans.`,
      );
    }
  }
  return yield* finish();
}, Effect.scoped);

const groupByTopFolder = (paths: ReadonlyArray<string>) => {
  const groups = new Map<string, Array<string>>();
  for (const item of paths) {
    const slash = item.indexOf("/");
    const folder = slash === -1 ? "(volume root)" : `${item.slice(0, slash)}/`;
    const group = groups.get(folder);
    if (group === undefined) groups.set(folder, [item]);
    else group.push(item);
  }
  return [...groups].sort(([left], [right]) => compareText(left, right));
};

const formatVerifySummary = (
  report: ContainerVolumeVerifyReport,
  manifest: ContainerVolumeManifest,
): string => {
  const lines = [`Verify volume ${report.volume}: ${report.state}`];
  for (const failure of report.threads.failed.slice(0, REPORT_LIST_LIMIT)) {
    lines.push(`  thread ${failure.threadId}: ${failure.reason} (${failure.detail})`);
  }
  if (report.threads.failed.length > REPORT_LIST_LIMIT) {
    lines.push(`  ... ${report.threads.failed.length} threads fail in total; see --report`);
  }
  for (const skipped of report.threads.skipped) {
    lines.push(`  skipped ${skipped.count} thread(s): ${skipped.reason}`);
  }
  for (const worktree of report.worktrees) {
    if (worktree.status === "ok") continue;
    lines.push(
      `  worktree ${worktree.containerPath} -> ${worktree.target ?? "(no map rule)"}: ${worktree.status}`,
    );
    for (const item of worktree.missing.paths.slice(0, 5)) lines.push(`      missing ${item}`);
    for (const item of worktree.changed.paths.slice(0, 5)) lines.push(`      changed ${item}`);
  }
  for (const item of report.worktrees.flatMap((worktree) => worktree.modifiedAfterCopy.paths)) {
    lines.push(`  modified after copy: ${item}`);
  }
  for (const item of report.attachments.missing.slice(0, REPORT_LIST_LIMIT)) {
    lines.push(`  attachment missing: ${item}`);
  }
  if (report.volumeChanges !== undefined) {
    for (const [label, paths] of [
      ["added", report.volumeChanges.added],
      ["removed", report.volumeChanges.removed],
      ["changed", report.volumeChanges.changed],
    ] as const) {
      for (const item of paths.slice(0, REPORT_LIST_LIMIT))
        lines.push(`  volume ${label}: ${item}`);
    }
  }
  for (const [folder, paths] of groupByTopFolder(report.orphans ?? [])) {
    lines.push(
      `  ${report.state === "ACCEPTED-ORPHANS" ? "accepted orphans" : "orphans"} in ${folder}: ${paths.length} (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", ..." : ""})`,
    );
  }
  for (const problem of report.problems) {
    lines.push(`  ${problem.severity.toUpperCase()} [${problem.code}] ${problem.message}`);
  }
  const worktreesOk = report.worktrees.filter((worktree) => worktree.status === "ok").length;
  const worktreesExpected = report.state === "NOTHING-TO-MIGRATE" ? 0 : manifest.worktrees.length;
  const attachmentsText = report.attachments.checked
    ? `${report.attachments.ok}/${report.attachments.expected}`
    : "unchecked";
  lines.push(
    `VOLUME ${report.volume} ${report.state} threads=${report.threads.ok}/${report.threads.expected} worktrees=${worktreesOk}/${worktreesExpected} attachments=${attachmentsText}`,
  );
  return lines.join("\n");
};

const snapshotCommand = Command.make(
  "snapshot",
  {
    volume: Flag.String("volume").pipe(
      Flag.withDescription("The Docker volume to copy, such as dev-t3-<id>."),
    ),
    to: Flag.String("to").pipe(
      Flag.withDescription("A new or empty staging folder on this machine, outside ~/.t3."),
    ),
    image: Flag.String("image").pipe(
      Flag.withDefault(DEFAULT_IMAGE),
      Flag.withDescription("A local image with sh, find, stat -c, sha256sum, readlink and cp."),
    ),
    volumeMount: Flag.String("volume-mount").pipe(
      Flag.withDefault(DEFAULT_VOLUME_MOUNT),
      Flag.withDescription("Where the volume was mounted inside its container."),
    ),
    attempts: Flag.Int("attempts").pipe(
      Flag.withDefault(3),
      Flag.withDescription("How many times to retry when the volume changes during the copy."),
    ),
  },
  (config) => snapshotContainerVolume(config).pipe(Effect.asVoid),
).pipe(
  Command.withDescription(
    "Copy a volume's T3 database, attachments and worktrees to a staging folder, reading the volume read-only.",
  ),
);

const copyWorktreesCommand = Command.make(
  "copy-worktrees",
  {
    staging: Flag.String("staging").pipe(Flag.withDescription("A finished snapshot folder.")),
    map: Flag.String("map").pipe(
      Flag.withDescription("The path map JSON used for this volume's import."),
    ),
    apply: Flag.Boolean("apply").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Copy the worktrees. Without it nothing is written."),
    ),
  },
  (config) =>
    Effect.gen(function* () {
      const blocked = worktreesBlocked(yield* copyContainerWorktrees(config));
      if (blocked !== undefined) return yield* blocked;
    }),
).pipe(
  Command.withDescription(
    "Copy a snapshot's volume-only worktrees to their Mac paths. Never overwrites.",
  ),
);

const verifyCommand = Command.make(
  "verify",
  {
    staging: Flag.String("staging").pipe(Flag.withDescription("A finished snapshot folder.")),
    db: Flag.String("db").pipe(
      Flag.optional,
      Flag.withDescription(
        "A copy of the Mac's statev2.sqlite. Required when the snapshot holds a database.",
      ),
    ),
    map: Flag.String("map").pipe(
      Flag.optional,
      Flag.withDescription("The path map JSON used for this volume's import."),
    ),
    macAttachments: Flag.String("mac-attachments").pipe(
      Flag.optional,
      Flag.withDescription(
        "The Mac's attachments folder, to check the volume's attachments are there.",
      ),
    ),
    report: Flag.String("report").pipe(
      Flag.optional,
      Flag.withDescription("Write a JSON report here. Never overwrites an existing file."),
    ),
    acceptOrphans: Flag.Boolean("accept-orphans").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Pass after reviewing the report: let files that are not on the Mac be lost with the volume.",
      ),
    ),
  },
  ({ staging, db, map, macAttachments, report, acceptOrphans }) =>
    Effect.gen(function* () {
      const result = yield* verifyContainerVolume({
        staging,
        db: Option.getOrUndefined(db),
        map: Option.getOrUndefined(map),
        macAttachments: Option.getOrUndefined(macAttachments),
        report: Option.getOrUndefined(report),
        acceptOrphans,
      });
      if (
        result.state !== "COMPLETE" &&
        result.state !== "NOTHING-TO-MIGRATE" &&
        result.state !== "ACCEPTED-ORPHANS"
      ) {
        return yield* new ContainerVolumeVerifyFailedError({
          volume: result.volume,
          state: result.state,
        });
      }
    }),
).pipe(
  Command.withDescription(
    "Report whether every thread, volume-only worktree, attachment and other file of a snapshot's volume made it to the Mac. Exits 0 only when it is safe to remove the volume.",
  ),
);

export const containerVolumeCommand = Command.make("container-volume").pipe(
  Command.withDescription(
    "Snapshot a container's T3 volume, copy out its worktrees, and verify it.",
  ),
  Command.withSubcommands([snapshotCommand, copyWorktreesCommand, verifyCommand]),
);

if (import.meta.main) {
  Command.run(containerVolumeCommand, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}
