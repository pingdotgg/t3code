// @effect-diagnostics-next-line nodeBuiltinImport:off -- a synchronous SHA-256 names an unusual lead's read checkout.
import * as NodeCrypto from "node:crypto";
import * as SecretScan from "./secretScan.ts";
import {
  readTree,
  readObjects,
  ancestors,
  readCommit,
  readFiles,
  objectHash,
  verifyTree,
} from "./objects.ts";
import {
  type KinAgentId,
  type KinMemoryItemId,
  type KinMemoryRules,
  type KinOrgId,
  MemoryItemHead,
  type MemoryItemKind,
  type MemoryItemFrontMatter,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as SqlClient from "effect/sql/SqlClient";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import * as KinLevels from "../lead/KinLevels.ts";
import { isCheckoutPath, itemFolders } from "./checkoutPaths.ts";
import { memoryGit as runMemoryGit } from "./git.ts";
import { VcsProcess } from "../../vcs/VcsProcess.ts";
import * as MemoryCache from "./MemoryCache.ts";
import { mergeMemoryFiles, uniqueMergeBase } from "./merge.ts";
import { withRuns } from "../triggers/deferralRuns.ts";
import { buildIndex, indexIsStale } from "./buildIndex.ts";
import { leadOwner, readableFiles } from "./quoteAccess.ts";
import { gitHubApp } from "../github/KinGitHubApp.ts";
import { MemoryConfig } from "./MemoryConfig.ts";
import { memoryIdentity } from "./memoryIdentity.ts";
import {
  MemoryItemError,
  memoryDateMillis as dateMillis,
  openBy,
  reviewOverdueBy,
  parseFrontMatter,
} from "./frontMatter.ts";
import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import type { WriteEpisode } from "./writeFailure.ts";

export class MemoryError extends Schema.TaggedError<MemoryError>()("MemoryError", {
  orgId: Schema.String,
  operation: Schema.String,
  cause: Schema.optional(Schema.Defect()),
  reason: Schema.optional(Schema.String),
}) {}

const failureFields = {
  orgId: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
  path: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
};

export class MemoryCheckoutInvalid extends Schema.TaggedError<MemoryCheckoutInvalid>()(
  "MemoryCheckoutInvalid",
  failureFields,
) {}
export class MemoryConfigError extends Schema.TaggedError<MemoryConfigError>()(
  "MemoryConfigError",
  failureFields,
) {}
export class MemorySyncConflict extends Schema.TaggedError<MemorySyncConflict>()(
  "MemorySyncConflict",
  failureFields,
) {}
export class MemoryQueryDecodeError extends Schema.TaggedError<MemoryQueryDecodeError>()(
  "MemoryQueryDecodeError",
  failureFields,
) {}

class MemoryChangeHeadInvalid extends Schema.TaggedError<MemoryChangeHeadInvalid>()(
  "MemoryChangeHeadInvalid",
  { orgId: Schema.String },
) {}

interface ChangedItem {
  readonly path: string;
  readonly at: number;
  readonly subject: string;
  readonly coding: boolean;
  readonly head?: MemoryItemHead;
}

type MemoryFailure =
  | MemoryError
  | MemoryCheckoutInvalid
  | MemoryConfigError
  | MemorySyncConflict
  | MemoryQueryDecodeError;

export class MemoryNotFound extends Schema.TaggedError<MemoryNotFound>()("MemoryNotFound", {
  orgId: Schema.String,
  id: Schema.String,
}) {}

export class MemoryDuplicateId extends Schema.TaggedError<MemoryDuplicateId>()(
  "MemoryDuplicateId",
  {
    orgId: Schema.String,
    id: Schema.String,
  },
) {}

export class MemoryBlobTooLarge extends Schema.TaggedError<MemoryBlobTooLarge>()(
  "MemoryBlobTooLarge",
  {
    orgId: Schema.String,
    path: Schema.String,
    size: Schema.Number,
  },
) {}

export interface MemoryPaths {
  readonly writer: string;
  readonly read: string;
}

/**
 * Whose memory a read sees. A lead at L0 reads its shadow branch, chosen from its `kin_leads`
 * level and never from tool input; any other lead, and an omitted view, read the default branch.
 * `triggers` is what deferral triggers arm from: the default branch with each lead's own shadow
 * changes laid over it, until the owner keeps or discards them after a raise.
 */
export type LeadView = { readonly lead: KinAgentId };
export type MemoryView = LeadView | "triggers";
export const shadowBranch = (agentId: string) => `kin/shadow/${agentId}`;
/**
 * The lander's record of its last merged batch: a commit whose parents are GitHub's squash and the
 * local commit whose tree that squash carries. It lives in the writer and goes when a purge reclones.
 */
export const LANDED_REF = "refs/kin/landed";
/** How far down GitHub's history a landed squash is looked for, past the owner's own commits. */
export const LANDED_SEARCH_DEPTH = 200;

export interface MemoryQuery {
  readonly text?: string;
  readonly kind?: MemoryItemKind;
  readonly status?: MemoryItemHead["status"];
  readonly dueBefore?: string;
  readonly dueAfter?: string;
  readonly reviewOverdue?: boolean;
  readonly saidBy?: string;
  readonly linksTo?: string;
  readonly excludeInvalid?: boolean;
  readonly limit?: number;
}

export const matchesMemoryText = ({ head, body }: MemoryCache.MemoryItem, needle: string) =>
  head.title.toLowerCase().includes(needle) ||
  (head.what?.toLowerCase().includes(needle) ?? false) ||
  body.toLowerCase().includes(needle);

export class MemoryRecoveryHooks extends Context.Service<
  MemoryRecoveryHooks,
  {
    readonly notify: (notice: {
      orgId: KinOrgId;
      branch: string;
      reason: string;
      conflictBranch?: string;
      /** What the owner reads, in plain words, when they must act or lost something; else only logged. */
      owner?: string;
      /** The agent whose turn a restart cut, so the owner's line names it. */
      restartOf?: KinAgentId;
    }) => Effect.Effect<void>;
    readonly writeEpisode?: WriteEpisode;
  }
>()("t3/kin/memory/Memory/MemoryRecoveryHooks") {}

export interface MemorySyncSnapshot {
  readonly head: string;
  readonly items: ReadonlyArray<MemoryCache.MemoryItem>;
  readonly duplicateIds: ReadonlySet<string>;
}

/** Sees the `triggers` view on every load and owns its own once-per-head, retry and failure handling. */
export class MemorySyncHooks extends Context.Reference<{
  readonly syncItems: (orgId: KinOrgId, snapshot: MemorySyncSnapshot) => Effect.Effect<void>;
}>("t3/kin/memory/Memory/MemorySyncHooks", {
  defaultValue: () => ({ syncItems: () => Effect.void }),
}) {}

export interface MemoryHistoryRewrite {
  /** Whether the default branch here holds memory the remote lacks; a reclone would drop it. */
  readonly unlanded: () => Effect.Effect<boolean, MemoryFailure>;
  /** Writes the durable marker, then deletes the writer and read checkouts that hold the old history. */
  readonly quarantine: (marker: string) => Effect.Effect<void, MemoryFailure>;
  /** Clones fresh, records the remote heads without preserving old anchors, rebuilds, then clears the marker. */
  readonly reclone: () => Effect.Effect<void, MemoryFailure>;
}

export class Memory extends Context.Service<
  Memory,
  {
    /** Records a successful direct push while the publisher holds the landing lock. */
    readonly rememberPublished: (
      orgId: KinOrgId,
      expected: string,
      published: string,
    ) => Effect.Effect<void, MemoryFailure>;
    readonly withWriterLock: <A, E>(
      orgId: KinOrgId,
      effect: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E>;
    /**
     * Serializes landing local commits on the remote with history rewrites. Taken before the
     * writer lock, never inside it; holding it never blocks a lead.
     */
    readonly withLandingLock: <A, E>(
      orgId: KinOrgId,
      effect: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E>;
    /**
     * Server-only, for the lander: syncs the writer with the remote under the writer lock and
     * returns both default-branch heads. `undefined` before the first clone or during a purge.
     */
    readonly landingState: (orgId: KinOrgId) => Effect.Effect<
      | {
          readonly writer: string;
          readonly local: string;
          /** Absent when the remote could not be reached. */
          readonly remote:
            | {
                readonly head: string;
                /** `local` holds memory the remote lacks (INDEX.md aside). */
                readonly pending: boolean;
                /** `local` descends from the remote head, so it can land on top of it. */
                readonly descends: boolean;
              }
            | undefined;
        }
      | undefined,
      MemoryFailure
    >;
    readonly anchor: (
      orgId: KinOrgId,
      branch: string,
      initial?: string,
    ) => Effect.Effect<string, MemoryFailure>;
    /** Server-only; never register as an agent tool. */
    readonly record: (
      orgId: KinOrgId,
      branch: string,
      previous: string,
      head: string,
    ) => Effect.Effect<void, MemoryFailure>;
    readonly recover: (orgId: KinOrgId) => Effect.Effect<void, MemoryFailure>;
    /** Server-only, for `KinPurge`: runs `body` under the writer lock with the checkout operations a history rewrite needs. */
    readonly withHistoryRewrite: <A, E>(
      orgId: KinOrgId,
      body: (rewrite: MemoryHistoryRewrite) => Effect.Effect<A, E>,
    ) => Effect.Effect<A, E>;
    /** The durable marker of an unfinished history rewrite; while present, nothing pushes old anchors. */
    readonly purgeInFlight: (orgId: KinOrgId) => Effect.Effect<string | undefined, MemoryFailure>;
    /** Bumped whenever a history rewrite drops the checkouts; work staged under an older value is stale. */
    readonly historyGeneration: (orgId: KinOrgId) => Effect.Effect<number>;
    readonly checkoutPaths: (orgId: KinOrgId) => Effect.Effect<MemoryPaths, MemoryFailure>;
    readonly ensureCheckouts: (orgId: KinOrgId) => Effect.Effect<MemoryPaths, MemoryFailure>;
    /**
     * Validates the writer and swaps in a fresh read checkout, `read`: the waking lead's own
     * (`memory-read-<lead>`) with its view. No other lead's prepare touches it.
     */
    readonly prepareWakeup: (
      orgId: KinOrgId,
      wakeupId?: string,
      view?: LeadView,
    ) => Effect.Effect<
      { head: string; rulesHead?: string; indexAsOf: DateTime.Utc; read: string },
      MemoryFailure
    >;
    /**
     * The writer's integrity check (`git fsck`) and default-branch sync with the remote, off the
     * reply path; it reads the remote before taking the writer lock. Skips an organization with no
     * clone yet.
     */
    readonly syncCheckout: (orgId: KinOrgId) => Effect.Effect<void, MemoryFailure>;
    readonly changedItems?: (
      orgId: KinOrgId,
      from: string,
      to: string,
      options: { readonly limit: number; readonly excludeSubjects: ReadonlySet<string> },
    ) => Effect.Effect<
      { readonly items: ReadonlyArray<ChangedItem>; readonly overflow: number },
      MemoryFailure | MemoryChangeHeadInvalid
    >;
    readonly readPromptSnapshot: (
      orgId: KinOrgId,
      expectedHead: string,
      view?: LeadView,
      rulesHead?: string,
    ) => Effect.Effect<
      {
        readonly rules: string;
        readonly index: string;
        /** Every item at that head, for a prompt that may carry only some of them. */
        readonly items: ReadonlyArray<MemoryItemHead>;
        /** Each of those items' bodies, by path. */
        readonly bodies: ReadonlyMap<string, string>;
      },
      MemoryFailure
    >;
    readonly standingChange: (
      orgId: KinOrgId,
      head: string,
    ) => Effect.Effect<{ readonly at: number } | undefined, MemoryFailure>;
    readonly readIndex: (orgId: KinOrgId) => Effect.Effect<string, MemoryFailure>;
    readonly readRules: (orgId: KinOrgId) => Effect.Effect<string, MemoryFailure>;
    /** Owner-client writer port; the caller holds the writer lock. */
    readonly readRulesBook: (
      orgId: KinOrgId,
      head: string,
    ) => Effect.Effect<
      {
        readonly book: KinMemoryRules;
        readonly present: boolean;
        readonly oversizedBytes?: number;
      },
      MemoryFailure
    >;
    /**
     * With `admit`, only the items it admits exist: they are judged and returned from one
     * snapshot, so what was checked is what is returned, and what it hides changes nothing.
     */
    readonly readItem: (
      orgId: KinOrgId,
      id: KinMemoryItemId,
      view?: MemoryView,
      admit?: (item: MemoryCache.MemoryItem) => boolean,
    ) => Effect.Effect<MemoryCache.MemoryItem, MemoryFailure | MemoryNotFound | MemoryDuplicateId>;
    readonly readItemQuietly: (
      orgId: KinOrgId,
      id: KinMemoryItemId,
      view?: MemoryView,
    ) => Effect.Effect<MemoryCache.MemoryItem, MemoryFailure | MemoryNotFound | MemoryDuplicateId>;
    /** Every current item with its body, without recording a read. */
    readonly items: (
      orgId: KinOrgId,
      view?: MemoryView,
    ) => Effect.Effect<ReadonlyArray<MemoryCache.MemoryItem>, MemoryFailure>;
    /**
     * The default branch's items as last loaded, or none before the first load: no lock, git,
     * trigger sync or repair, so a caller holding a database transaction may read it.
     */
    readonly snapshotItems: (
      orgId: KinOrgId,
    ) => Effect.Effect<ReadonlyArray<MemoryCache.MemoryItem> | undefined>;
    readonly query: (
      orgId: KinOrgId,
      query: MemoryQuery,
      view?: MemoryView,
    ) => Effect.Effect<
      ReadonlyArray<MemoryItemHead & { readonly duplicate: boolean }>,
      MemoryFailure
    >;
    readonly rebuildIndex: (orgId: KinOrgId) => Effect.Effect<void, MemoryFailure>;
    readonly rebuildCache: (orgId: KinOrgId) => Effect.Effect<void, MemoryFailure>;
  }
>()("t3/kin/memory/Memory") {}

const decodeHead = Schema.decodeEffect(MemoryItemHead);

/** Every folder that holds memory items; Kin writes all of them alone (`lint.ts` frees each one). */
export const folders: ReadonlyArray<string> = itemFolders;

export const maxBlobBytes = 256 * 1024;
// Well under memoryGit's 64 MiB output cap, so a large journal reads in a few `cat-file` runs.
const checkoutBatchBytes = 16 * 1024 * 1024;

interface Snapshot extends MemorySyncSnapshot {
  readonly branch: string;
  readonly files: ReadonlyMap<string, string>;
  /** Blob id of each memory file, to tell a shadow branch's own changes from inherited ones. */
  readonly blobIds: ReadonlyMap<string, string>;
  readonly rulesPresent?: boolean;
  readonly rulesBytes?: number;
  index?: string;
}

interface ParsedBlob {
  readonly frontMatter: MemoryItemFrontMatter;
  readonly body: string;
}

interface BlobCache {
  readonly blobs: Map<string, string | undefined>;
  readonly parsedBlobs: Map<string, ParsedBlob | undefined>;
  readonly mismatchWarnings: Set<string>;
}

const make = Effect.gen(function* () {
  const scanner = yield* SecretScan.KinSecretScan;
  const config = yield* MemoryConfig;
  const app = yield* gitHubApp;
  const fs = yield* FileSystem.FileSystem;
  const { notify, writeEpisode } = yield* MemoryRecoveryHooks;
  const vcs = yield* VcsProcess;
  const refresh = yield* KinRefreshObserver;
  const memoryGit = (...args: Parameters<typeof runMemoryGit>) =>
    runMemoryGit(...args).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
      Effect.provideService(MemoryConfig, config),
    );
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Scope.Scope;
  const writerLocks = new Map<KinOrgId, Semaphore.Semaphore>();
  const landingLocks = new Map<KinOrgId, Semaphore.Semaphore>();
  const remoteSyncLocks = new Map<KinOrgId, Semaphore.Semaphore>();
  const pinnedHeads = new Map<KinOrgId, string>();
  const skipWarnedHeads = new Map<KinOrgId, string>();
  const hooks = yield* MemorySyncHooks;
  const lockIn =
    (locks: Map<KinOrgId, Semaphore.Semaphore>) =>
    <A, E>(orgId: KinOrgId, effect: Effect.Effect<A, E>) => {
      let lock = locks.get(orgId);
      if (!lock) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(orgId, lock);
      }
      return lock.withPermits(1)(effect);
    };
  const withWriterLock = lockIn(writerLocks);
  const withLandingLock = lockIn(landingLocks);
  const withRemoteSyncLock = lockIn(remoteSyncLocks);
  const persistence = <A, E>(orgId: KinOrgId, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.mapError(toPersistenceSqlError("Memory.anchor")),
      Effect.mapError((cause) => new MemoryError({ orgId, operation: "anchor", cause })),
    );
  const anchor = Effect.fn("Memory.anchor")(function* (
    orgId: KinOrgId,
    branch: string,
    initial?: string,
  ) {
    return yield* persistence(
      orgId,
      sql.withTransaction(
        Effect.gen(function* () {
          if (initial !== undefined)
            yield* sql`INSERT INTO kin_memory_heads (org_id, branch, head)
        VALUES (${orgId}, ${branch}, ${initial}) ON CONFLICT DO NOTHING RETURNING head`;
          const rows = yield* sql<{
            head: string;
          }>`SELECT head FROM kin_memory_heads WHERE org_id = ${orgId} AND branch = ${branch} ORDER BY branch`;
          return rows[0]?.head;
        }),
      ),
    ).pipe(
      Effect.filterOrFail(
        (head): head is string => head !== undefined,
        () =>
          new MemoryCheckoutInvalid({
            orgId,
            operation: "anchor",
            reason: "Missing SQLite anchor",
          }),
      ),
    );
  });
  const record = Effect.fn("Memory.record")(function* (
    orgId: KinOrgId,
    branch: string,
    previous: string,
    head: string,
  ) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* persistence(
            orgId,
            sql`UPDATE kin_memory_heads SET head = ${head}
        WHERE org_id = ${orgId} AND branch = ${branch} AND head = ${previous} RETURNING head`,
          );
          if (rows.length !== 1)
            return yield* new MemoryCheckoutInvalid({
              orgId,
              operation: "record",
              reason: "Anchor changed",
            });
          // The front-matter cache follows commits to the default branch.
          if (branch === (config.defaultBranch ?? "main") && pinnedHeads.get(orgId) === previous)
            pinnedHeads.set(orgId, head);
          yield* refresh.touch(orgId, "memory");
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === "MemoryCheckoutInvalid" || cause._tag === "MemoryError"
            ? cause
            : new MemoryError({
                orgId,
                operation: "record",
                cause: toPersistenceSqlError("Memory.record")(cause),
              }),
        ),
      );
  });
  const cache = yield* MemoryCache.MemoryCache;
  const locks = new Map<KinOrgId, Semaphore.Semaphore>();
  const initializedCheckouts = new Set<KinOrgId>();
  const lastSynced = new Map<KinOrgId, number>();
  const lastAttempt = new Map<KinOrgId, number>();
  const syncFailures = new Map<KinOrgId, MemoryFailure>();
  const integrity = new Map<KinOrgId, Result.Result<void, MemoryFailure>>();
  const syncFlights = new Map<
    KinOrgId,
    {
      readonly full: boolean;
      readonly done: Deferred.Deferred<void, MemoryFailure>;
    }
  >();
  const historyGenerations = new Map<KinOrgId, number>();
  const mainBranch = config.defaultBranch ?? "main";
  // Keyed by `snapshotKey`: each branch a lead reads has its own snapshot and blob cache.
  const duplicateWarnings = new Map<string, ReadonlySet<string>>();
  const snapshots = new Map<string, Snapshot>();
  const blobCaches = new Map<string, BlobCache>();
  const snapshotKey = (orgId: KinOrgId, branch: string) => `${orgId}\u0000${branch}`;
  const triggerViews = new Map<KinOrgId, { readonly key: string; readonly snapshot: Snapshot }>();
  // The branch each read checkout holds, keyed by org and lead; its INDEX.md is only that branch's.
  const checkoutBranches = new Map<string, string>();
  const checkoutKey = (orgId: KinOrgId, view?: LeadView) => `${orgId}\u0000${view?.lead ?? ""}`;
  const forgetSnapshots = (orgId: KinOrgId) => {
    for (const cache of [snapshots, blobCaches, duplicateWarnings])
      for (const key of cache.keys()) if (key.startsWith(`${orgId}\u0000`)) cache.delete(key);
    triggerViews.delete(orgId);
  };

  const locked = <A, E>(orgId: KinOrgId, effect: Effect.Effect<A, E>) => {
    if (!config.repositories.some((entry) => entry.orgId === orgId))
      return Effect.fail(
        new MemoryConfigError({ orgId, operation: "config", reason: "Unknown organization" }),
      );
    let lock = locks.get(orgId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(orgId, lock);
    }
    return lock.withPermits(1)(effect);
  };
  const git = Effect.fn("Memory.git")(function* (
    orgId: KinOrgId,
    cwd: string,
    args: ReadonlyArray<string>,
    stdin?: string,
    onStdoutChunk?: (chunk: Uint8Array) => void,
  ) {
    return yield* memoryGit(cwd, args, stdin, {}, onStdoutChunk).pipe(
      Effect.mapError((cause) =>
        cause._tag === "MemoryGitMissingRepository"
          ? new MemoryCheckoutInvalid({
              orgId,
              operation: "git",
              reason: "Writer .git is missing or not a directory",
              path: cwd,
              cause,
            })
          : new MemoryError({ orgId, operation: "git", cause }),
      ),
    );
  });
  const advertisedHead = Effect.fn("Memory.advertisedHead")(function* (
    orgId: KinOrgId,
    writer: string,
    url: string,
    branch: string,
  ) {
    const line = (yield* git(orgId, writer, [
      "ls-remote",
      "--",
      url,
      `refs/heads/${branch}`,
    ])).trim();
    const [head, name] = line.split(/\s+/);
    if (!head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || name !== `refs/heads/${branch}`)
      return yield* new MemoryCheckoutInvalid({
        orgId,
        operation: "remote",
        reason: "Missing advertised head",
      });
    yield* git(orgId, writer, ["fetch", "--", url, head]);
    yield* readFiles(orgId, writer, head).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
    );
    return head;
  });
  const io = <A, E, R>(orgId: KinOrgId, operation: string, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new MemoryError({ orgId, operation, cause })));

  const pathsFor = Effect.fn("Memory.pathsFor")(function* (orgId: KinOrgId) {
    const repo = config.repositories.find((entry) => entry.orgId === orgId);
    const base = path.resolve(config.baseDirectory);
    if (!repo)
      return yield* new MemoryConfigError({
        orgId,
        operation: "config",
        reason: "Unknown organization",
      });
    const root = path.resolve(base, repo.path);
    const comparable = (value: string) => value.normalize("NFC").toLowerCase();
    const roots = config.repositories.map((entry) => ({
      orgId: entry.orgId,
      root: path.resolve(base, entry.path),
    }));
    if (
      roots.some((entry, index) => {
        const key = comparable(entry.root);
        return (
          !entry.root.startsWith(base + path.sep) ||
          roots.slice(index + 1).some((other) => {
            const otherKey = comparable(other.root);
            return (
              entry.orgId === other.orgId ||
              otherKey === key ||
              otherKey.startsWith(key + path.sep) ||
              key.startsWith(otherKey + path.sep)
            );
          })
        );
      })
    )
      return yield* new MemoryConfigError({
        orgId,
        operation: "config",
        reason: "Overlapping or escaping memory paths",
      });
    const writer = path.join(root, "memory");
    const read = path.join(root, "memory-read");
    for (const directory of [writer, read]) {
      let ancestor = directory;
      while (true) {
        if (yield* io(orgId, "exists", fs.exists(ancestor))) {
          const stat = yield* io(orgId, "stat", fs.lstat(ancestor));
          if (stat.type !== "Directory")
            return yield* new MemoryConfigError({
              orgId,
              operation: "config",
              reason: "Memory ancestors must be real directories",
            });
        }
        if (ancestor === base) break;
        ancestor = path.dirname(ancestor);
      }
    }
    return { repo, root, writer, read };
  });

  /** Each lead reads from its own checkout, a sibling of the shared one no-view prepare fills. */
  const readDirFor = (paths: { read: string }, view?: LeadView) => {
    if (view === undefined) return paths.read;
    const name = /^[A-Za-z0-9_-]{1,80}$/.test(view.lead)
      ? view.lead
      : NodeCrypto.createHash("sha256").update(view.lead).digest("hex").slice(0, 32);
    return path.join(path.dirname(paths.read), `memory-read-${name}`);
  };

  const markerPath = (root: string) => path.join(root, "purge-in-flight");
  /** Half-finished clones from a crash; after a purge they can hold the old history. */
  const removeStaleClones = Effect.fn("Memory.removeStaleClones")(function* (
    orgId: KinOrgId,
    root: string,
  ) {
    for (const entry of yield* io(orgId, "clones", fs.readDirectory(root)))
      if (/^memory(?:\.clone|-read\.next)-[A-Za-z0-9]+$/.test(entry))
        yield* io(
          orgId,
          "recoverClone",
          fs.remove(path.join(root, entry), { recursive: true, force: true }),
        );
  });
  const purgeInFlight = Effect.fn("Memory.purgeInFlight")(function* (orgId: KinOrgId) {
    const { root } = yield* pathsFor(orgId);
    if (!(yield* io(orgId, "purgeMarker", fs.exists(markerPath(root))))) return undefined;
    return yield* io(orgId, "purgeMarker", fs.readFileString(markerPath(root)));
  });
  const refuseDuringPurge = Effect.fn("Memory.refuseDuringPurge")(function* (
    orgId: KinOrgId,
    operation: string,
  ) {
    if ((yield* purgeInFlight(orgId)) !== undefined)
      return yield* new MemorySyncConflict({
        orgId,
        operation,
        reason: "A memory purge is in flight; old history must not be pushed",
      });
  });

  const walkAncestors = (...args: Parameters<typeof ancestors>) =>
    ancestors(...args).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
    );

  const validateWriter = Effect.fn("Memory.validateWriter")(function* (
    orgId: KinOrgId,
    paths: { writer: string; repo: { repoUrl: string } },
    checkTip = true,
    repairMissingRef = false,
  ) {
    yield* Effect.gen(function* () {
      const entry = yield* fs.lstat(path.join(paths.writer, ".git"));
      if (entry.type !== "Directory")
        return yield* new MemoryError({
          orgId,
          operation: "source",
          reason: "Writer .git must be a directory",
        });
      const branch = config.defaultBranch ?? "main";
      const expected = yield* anchor(orgId, branch);
      for (const name of ["objects", "refs"]) {
        if ((yield* fs.lstat(`${paths.writer}/.git/${name}`)).type !== "Directory")
          return yield* new MemoryCheckoutInvalid({
            orgId,
            operation: "validate",
            reason: "Invalid git directory",
          });
      }
      const ref = `refs/heads/${branch}`;
      const head = (yield* git(orgId, paths.writer, ["rev-parse", "--verify", ref]).pipe(
        Effect.catchTags({
          MemoryError: (error) =>
            repairMissingRef
              ? restoreMissingDefaultRef(orgId, paths.writer, ref, expected).pipe(
                  Effect.andThen(git(orgId, paths.writer, ["rev-parse", "--verify", ref])),
                  Effect.mapError(() => error),
                )
              : Effect.fail(error),
        }),
      )).trim();
      if (!checkTip) return;
      if (head !== expected) {
        yield* git(orgId, paths.writer, ["update-ref", `refs/heads/${branch}`, expected, head]);
        yield* notify({
          orgId,
          branch,
          reason: "Reset tampered branch to anchor; unpushed work at the replaced tip is lost",
          owner:
            "Avalon Flow's memory was changed outside Avalon Flow, so Avalon Flow put back its last saved copy. The outside changes were dropped.",
        });
      }
    }).pipe(
      Effect.mapError(
        (cause) =>
          new MemoryCheckoutInvalid({
            orgId,
            operation: "validate",
            path: paths.writer,
            reason: "Writer validation failed; manual recovery required",
            cause,
          }),
      ),
    );
  });

  const ensureCheckouts = Effect.fn("Memory.ensureCheckouts")(function* (
    orgId: KinOrgId,
    reusePin = false,
    repairMissingRef = false,
  ) {
    const paths = yield* pathsFor(orgId);
    if (reusePin && initializedCheckouts.has(orgId) && pinnedHeads.has(orgId)) {
      yield* validateWriter(orgId, paths, false);
      return { writer: paths.writer, read: paths.read };
    }
    yield* io(orgId, "mkdir", fs.makeDirectory(paths.root, { recursive: true }));
    yield* removeStaleClones(orgId, paths.root);
    if (yield* io(orgId, "exists", fs.exists(paths.writer))) {
      yield* validateWriter(orgId, paths, false, repairMissingRef);
    } else {
      // The remote can still hold the old history until the purge's push lands.
      yield* refuseDuringPurge(orgId, "clone");
      yield* io(
        orgId,
        "clone",
        Effect.gen(function* () {
          const temporary = yield* fs.makeTempDirectoryScoped({
            directory: paths.root,
            prefix: "memory.clone-",
          });
          yield* git(orgId, paths.root, [
            "clone",
            "--branch",
            config.defaultBranch ?? "main",
            "--",
            paths.repo.repoUrl,
            temporary,
          ]);
          const branch = config.defaultBranch ?? "main";
          const head = yield* advertisedHead(orgId, temporary, paths.repo.repoUrl, branch);
          const expected = yield* anchor(orgId, branch, head);
          if (expected !== head)
            return yield* new MemoryCheckoutInvalid({
              orgId,
              operation: "bootstrap",
              reason: "Existing anchor differs",
            });
          yield* git(orgId, temporary, ["update-ref", "--no-deref", remoteRef, head]);
          yield* fs.rename(temporary, paths.writer);
          lastSynced.set(orgId, yield* Clock.currentTimeMillis);
        }).pipe(Effect.scoped),
      );
    }
    initializedCheckouts.add(orgId);
    return { writer: paths.writer, read: paths.read };
  });

  const loadSnapshot = Effect.fn("Memory.loadSnapshot")(function* (
    orgId: KinOrgId,
    force: boolean,
    branch: string = mainBranch,
    explicitHead?: string,
  ) {
    // An explicit head reads that commit as pinned at prepare time, even after another lead's
    // commit moved the shared pin; it is returned uncached so branch snapshots stay current.
    const key =
      explicitHead === undefined
        ? snapshotKey(orgId, branch)
        : snapshotKey(orgId, `${branch}@${explicitHead}`);
    let head: string;
    if (explicitHead !== undefined) {
      const cached = snapshots.get(snapshotKey(orgId, branch));
      if (!force && cached?.head === explicitHead) return cached;
      if (!initializedCheckouts.has(orgId)) yield* ensureCheckouts(orgId);
      head = explicitHead;
    } else if (branch === mainBranch) {
      const pinned = pinnedHeads.get(orgId);
      // Bootstraps a missing writer, so reads before the first wake-up don't fail validation.
      if (pinned === undefined) yield* ensureCheckouts(orgId);
      head = pinned ?? (yield* anchor(orgId, mainBranch));
      pinnedHeads.set(orgId, head);
    } else head = yield* anchor(orgId, branch);
    const previous = snapshots.get(key);
    if (!force && previous?.head === head) return previous;
    // After the cache hit: its awaited checks would hold the memory lock on every read.
    const paths = yield* pathsFor(orgId);
    const blobCache = blobCaches.get(key) ?? {
      blobs: new Map<string, string | undefined>(),
      parsedBlobs: new Map<string, ParsedBlob | undefined>(),
      mismatchWarnings: new Set<string>(),
    };
    blobCaches.set(key, blobCache);
    const { blobs, parsedBlobs, mismatchWarnings } = blobCache;
    const verifiedEntries = yield* readTree(orgId, paths.writer, head).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
    );
    const sizes = new Map<string, number>();
    const blobsToSize = verifiedEntries.filter((entry) =>
      ["100644", "100755"].includes(entry.mode),
    );
    if (blobsToSize.length) {
      const headers = yield* git(
        orgId,
        paths.writer,
        ["cat-file", "--batch-check"],
        blobsToSize.map((entry) => entry.sha).join("\n") + "\n",
      );
      for (const line of headers.trim().split("\n")) {
        const [sha, type, size] = line.split(" ");
        if (sha && type === "blob" && size) sizes.set(sha, Number(size));
      }
    }
    const entries = verifiedEntries
      .filter(
        ({ relative, mode }) =>
          ["100644", "100755"].includes(mode) &&
          relative.endsWith(".md") &&
          (itemFolders.some((folder) => relative.startsWith(`${folder}/`)) ||
            ["rules.md", "INDEX.md"].includes(relative)),
      )
      .map((entry) => ({ ...entry, size: sizes.get(entry.sha) ?? Infinity }));
    const pending = [
      ...new Map(
        entries
          .filter((entry) => !blobs.has(entry.sha) && entry.size <= maxBlobBytes)
          .map((entry) => [entry.sha, entry]),
      ).values(),
    ];
    const decodeBlob = Effect.fn("Memory.decodeBlob")(function* (
      entry: (typeof entries)[number],
      bytes: Uint8Array,
    ) {
      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: (cause) =>
          new MemoryItemError({
            orgId,
            path: entry.relative,
            reason: "Blob is not valid UTF-8",
            cause,
          }),
      }).pipe(
        Effect.catchTags({
          MemoryItemError: (error) =>
            Effect.logWarning("Skipping malformed memory item", {
              orgId,
              path: entry.relative,
              errorTag: error._tag,
              reason: error.reason,
            }).pipe(Effect.as(undefined)),
        }),
      );
      blobs.set(entry.sha, text);
    });
    for (let index = 0; index < pending.length; index += 32) {
      const batch = pending.slice(index, index + 32);
      const objects = yield* readObjects(
        orgId,
        paths.writer,
        batch.map(({ sha }) => ({ sha, type: "blob" })),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(VcsProcess, vcs),
      );
      for (const [index, entry] of batch.entries()) {
        const bytes = objects[index];
        if (bytes && bytes.length <= maxBlobBytes) yield* decodeBlob(entry, bytes);
        else blobs.set(entry.sha, undefined);
      }
    }
    const items: Array<MemoryCache.MemoryItem> = [];
    const files = new Map<string, string>();
    // Entry work shares the load span; a span per blob would overwhelm traces.
    const visit = Effect.fnUntraced(function* ({ sha, relative, size }: (typeof entries)[number]) {
      if (size > maxBlobBytes && !blobs.has(sha)) {
        blobs.set(sha, undefined);
        return yield* new MemoryBlobTooLarge({ orgId, path: relative, size });
      }
      if (!blobs.has(sha))
        return yield* new MemoryError({ orgId, operation: "blob", reason: "Unreadable git blob" });
      const text = blobs.get(sha);
      if (text === undefined) return;
      files.set(relative, text);
      if (!itemFolders.some((folder) => relative.startsWith(`${folder}/`))) return;
      if (!parsedBlobs.has(sha)) {
        const parsed = yield* parseFrontMatter(orgId, relative, text, false, true).pipe(
          Effect.catchTags({
            MemoryItemError: (error) =>
              Effect.logWarning("Skipping malformed memory item", {
                orgId,
                path: relative,
                errorTag: error._tag,
                reason: error.reason,
              }).pipe(Effect.as(undefined)),
          }),
        );
        parsedBlobs.set(sha, parsed);
      }
      const parsed = parsedBlobs.get(sha);
      if (!parsed) return;
      const expectedFolder =
        parsed.frontMatter.kind === "person" ? "people" : `${parsed.frontMatter.kind}s`;
      if (!relative.startsWith(`${expectedFolder}/`)) {
        if (!mismatchWarnings.has(sha)) {
          mismatchWarnings.add(sha);
          return yield* new MemoryItemError({
            orgId,
            path: relative,
            reason: "Memory kind does not match folder",
          });
        }
        return;
      }
      const itemHead = yield* decodeHead({ ...parsed.frontMatter, orgId, path: relative });
      items.push({ head: itemHead, body: parsed.body });
    });
    for (const entry of entries) {
      yield* visit(entry).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Skipping invalid memory entry", {
            orgId,
            path: entry.relative,
            size: entry.size,
            errorTag: error._tag,
          }),
        ),
      );
    }
    const counts = new Map<string, number>();
    for (const { head } of items) counts.set(head.id, (counts.get(head.id) ?? 0) + 1);
    const duplicateIds = new Set([...counts].filter(([, count]) => count > 1).map(([id]) => id));
    for (const id of duplicateIds) {
      if (!duplicateWarnings.get(key)?.has(id))
        yield* Effect.logWarning("Duplicate memory id", { orgId, branch, id });
    }
    if (explicitHead === undefined) duplicateWarnings.set(key, duplicateIds);
    const rules = entries.find(({ relative }) => relative === "rules.md");
    const snapshot: Snapshot = {
      head,
      branch,
      items,
      files,
      rulesPresent: verifiedEntries.some(
        ({ relative }) => relative === "rules.md" || relative.startsWith("rules.md/"),
      ),
      ...(rules !== undefined && Number.isFinite(rules.size) ? { rulesBytes: rules.size } : {}),
      blobIds: new Map(entries.map((entry) => [entry.relative, entry.sha])),
      duplicateIds,
      ...(previous?.head === head && previous.index !== undefined ? { index: previous.index } : {}),
    };
    if (explicitHead === undefined) snapshots.set(key, snapshot);
    else blobCaches.delete(key);
    const reachable = new Set(entries.map((entry) => entry.sha));
    for (const cache of [blobs, parsedBlobs, mismatchWarnings]) {
      for (const sha of cache.keys()) if (!reachable.has(sha)) cache.delete(sha);
    }
    return snapshot;
  });

  // On a reader, not the writer: these run under the memory lock, so a writer queue holds it.
  const sqlRead = <A, E>(orgId: KinOrgId, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toPersistenceSqlError("Memory.view")),
      Effect.mapError((cause) => new MemoryError({ orgId, operation: "view", cause })),
    );
  /**
   * The branch `agentId` reads: its shadow branch at L0 once it has one, else the default branch.
   * During a wake-up the level is the one in the chat it answers, as the writer's is.
   */
  const leadBranch = Effect.fn("Memory.leadBranch")(function* (
    orgId: KinOrgId,
    agentId: KinAgentId,
  ) {
    const shadow = shadowBranch(agentId);
    const [row] = yield* sqlRead(
      orgId,
      sql<{ level: string; head: string | null; wakeupId: string | null }>`SELECT l.level, h.head,
          (SELECT w.wakeup_id FROM kin_wakeups w WHERE w.org_id = l.org_id
            AND w.agent_id = l.agent_id AND w.status = 'running'
            ORDER BY w.wakeup_id LIMIT 1) AS "wakeupId"
        FROM kin_leads l
        LEFT JOIN kin_memory_heads h ON h.org_id = l.org_id AND h.branch = ${shadow}
        WHERE l.org_id = ${orgId} AND l.agent_id = ${agentId} ORDER BY l.agent_id`,
    );
    if (row === undefined || row.head === null) return mainBranch;
    const level =
      row.wakeupId === null
        ? row.level
        : yield* KinLevels.wakeupLevel({ orgId, agentId, wakeupId: row.wakeupId }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.orElseSucceed(() => row.level),
          );
    return level === "L0" ? shadow : mainBranch;
  });
  /**
   * The default branch with every active lead's own shadow changes on top, so a deferral made at
   * L0 arms and stays armed after a raise until Keep or Start clean resets the shadow branch. A
   * path is the shadow's own when its blob differs from the merge base; the first lead by id wins
   * when two shadows changed the same path.
   */
  const triggerSnapshot = Effect.fn("Memory.triggerSnapshot")(function* (
    orgId: KinOrgId,
    main: Snapshot,
  ) {
    const shadows = yield* sqlRead(
      orgId,
      sql<{ branch: string; head: string }>`SELECT h.branch, h.head FROM kin_leads l
        JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id AND a.retired_at IS NULL
        JOIN kin_memory_heads h ON h.org_id = l.org_id AND h.branch = 'kin/shadow/' || l.agent_id
        WHERE l.org_id = ${orgId} AND h.head <> ${main.head}
        ORDER BY l.agent_id`,
    );
    if (shadows.length === 0) return main;
    const key = [main.head, ...shadows.map(({ branch, head }) => `${branch}=${head}`)].join(" ");
    const cached = triggerViews.get(orgId);
    if (cached?.key === key) return cached.snapshot;
    const { writer } = yield* pathsFor(orgId);
    const byPath = new Map(main.items.map((item) => [item.head.path, item]));
    const claimed = new Set<string>();
    for (const { branch, head } of shadows) {
      const base = (yield* git(orgId, writer, ["merge-base", main.head, head]).pipe(
        Effect.orElseSucceed(() => ""),
      )).trim();
      // A settled shadow branch that the default branch has since moved past adds nothing.
      if (base === head) continue;
      const shadow = yield* loadSnapshot(orgId, false, branch);
      const inherited = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)
        ? new Map(
            (yield* readTree(orgId, writer, base).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(VcsProcess, vcs),
            )).map((entry) => [entry.relative, entry.sha]),
          )
        : new Map<string, string>();
      for (const item of shadow.items) {
        const path = item.head.path;
        if (claimed.has(path) || shadow.blobIds.get(path) === inherited.get(path)) continue;
        claimed.add(path);
        byPath.set(path, item);
      }
    }
    const items = [...byPath.values()];
    const counts = new Map<string, number>();
    for (const { head } of items) counts.set(head.id, (counts.get(head.id) ?? 0) + 1);
    const snapshot: Snapshot = {
      head: key,
      branch: "triggers",
      items,
      files: main.files,
      blobIds: new Map(),
      duplicateIds: new Set([...counts].filter(([, count]) => count > 1).map(([id]) => id)),
    };
    triggerViews.set(orgId, { key, snapshot });
    return snapshot;
  });
  const load = Effect.fn("Memory.load")(function* (
    orgId: KinOrgId,
    force = false,
    view?: MemoryView,
  ) {
    const main = yield* loadSnapshot(orgId, force);
    // A shadow branch that can't be read must not take default-branch reads down with it.
    const triggers = yield* triggerSnapshot(orgId, main).pipe(Effect.result);
    if (triggers._tag === "Success") yield* hooks.syncItems(orgId, triggers.success);
    else
      yield* Effect.logWarning("Could not read shadow memory for deferral triggers", {
        orgId,
        errorTag: triggers.failure._tag,
      });
    if (view === undefined) return main;
    if (view === "triggers") return yield* Effect.fromResult(triggers);
    const branch = yield* leadBranch(orgId, view.lead);
    return branch === mainBranch ? main : yield* loadSnapshot(orgId, false, branch);
  });

  /** The branch as a wake-up pinned it, after another lead's commit moved the branch on. */
  const pinnedSnapshot = Effect.fn("Memory.pinnedSnapshot")(function* (
    orgId: KinOrgId,
    branch: string,
    head: string,
  ) {
    const mismatch = new MemoryError({
      orgId,
      operation: "promptSnapshot",
      reason: "Memory head does not match wake-up",
    });
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return yield* mismatch;
    const { writer } = yield* pathsFor(orgId);
    const known = yield* git(orgId, writer, ["cat-file", "-e", `${head}^{commit}`]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!known) return yield* mismatch;
    return yield* loadSnapshot(orgId, false, branch, head);
  });

  const query = Effect.fn("Memory.query")(function* (
    orgId: KinOrgId,
    q: MemoryQuery,
    view?: MemoryView,
  ) {
    for (const value of [q.dueBefore, q.dueAfter]) {
      if (value !== undefined && !Number.isFinite(dateMillis(value)))
        return yield* new MemoryQueryDecodeError({
          orgId,
          operation: "query",
          reason: "Invalid date bound",
        });
    }
    if (q.limit !== undefined && (!Number.isFinite(q.limit) || q.limit < 0))
      return yield* new MemoryQueryDecodeError({
        orgId,
        operation: "query",
        reason: "Limit must be finite and non-negative",
      });
    const now = yield* Clock.currentTimeMillis;
    const { items } = yield* load(orgId, false, view);
    const counts = new Map<string, number>();
    for (const { head } of items) counts.set(head.id, (counts.get(head.id) ?? 0) + 1);
    const needle = q.text?.toLowerCase();
    const matched =
      needle === undefined ? items : items.filter((item) => matchesMemoryText(item, needle));
    return matched
      .map((item) => ({ ...item.head, duplicate: (counts.get(item.head.id) ?? 0) > 1 }))
      .filter(
        (item) =>
          (q.kind === undefined || item.kind === q.kind) &&
          (q.status === undefined ||
            (q.status === "open" ? openBy(item, now) : item.status === q.status)) &&
          (!q.excludeInvalid || item.invalid_at === null) &&
          (q.dueBefore === undefined || dateMillis(item.due) <= dateMillis(q.dueBefore)) &&
          (q.dueAfter === undefined || dateMillis(item.due) >= dateMillis(q.dueAfter)) &&
          (q.reviewOverdue === undefined || reviewOverdueBy(item, now) === q.reviewOverdue) &&
          (q.saidBy === undefined || item.said_by === q.saidBy) &&
          (q.linksTo === undefined || item.links.includes(q.linksTo)),
      )
      .slice(0, q.limit === undefined ? undefined : Math.max(0, Math.floor(q.limit)));
  });

  const readItem = Effect.fn("Memory.readItem")(function* (
    orgId: KinOrgId,
    id: KinMemoryItemId,
    recordRead: boolean,
    view?: MemoryView,
    admit?: (item: MemoryCache.MemoryItem) => boolean,
  ) {
    const { items } = yield* load(orgId, false, view);
    // Quiet lookups also serve mutations, which still take ids only.
    const matches = items.filter(
      (item) =>
        (item.head.id === id || (recordRead && item.head.path === id)) && (admit?.(item) ?? true),
    );
    const item = matches[0];
    if (!item) return yield* new MemoryNotFound({ orgId, id });
    if (matches.length > 1) return yield* new MemoryDuplicateId({ orgId, id });
    const itemId = item.head.id;
    if (
      id !== itemId &&
      items.some((other) => other !== item && other.head.id === itemId && (admit?.(other) ?? true))
    )
      return yield* new MemoryDuplicateId({ orgId, id: itemId });
    if (recordRead)
      yield* cache.read(orgId, itemId).pipe(
        Effect.catchTags({
          MemoryHistoryError: () =>
            Effect.logWarning("Could not record memory read", { orgId, id: itemId }),
        }),
      );
    return item;
  });

  const rebuildIndex = Effect.fn("Memory.rebuildIndex")(function* (
    orgId: KinOrgId,
    view?: LeadView,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const snapshot = yield* load(orgId, false, view);
    const reads = yield* cache.lastReads(orgId).pipe(
      Effect.catchTags({
        MemoryHistoryError: () =>
          Effect.logWarning("Could not load memory read history", { orgId }).pipe(
            Effect.as(Object.fromEntries<number>([])),
          ),
      }),
    );
    const ownerTimeZone = yield* cache.ownerTimeZone(orgId);
    snapshot.index = buildIndex(
      snapshot.items.map(({ head }) => head),
      reads,
      now,
      ownerTimeZone,
    );
    // Only a checkout this process filled; a lead's next prepare refills its own anyway.
    if (checkoutBranches.get(checkoutKey(orgId, view)) !== snapshot.branch) return;
    const read = readDirFor(yield* pathsFor(orgId), view);
    yield* io(
      orgId,
      "writeIndex",
      Effect.gen(function* () {
        const temporary = yield* fs.makeTempFileScoped({
          directory: read,
          prefix: ".kin-index-",
        });
        yield* fs.writeFileString(temporary, snapshot.index ?? "");
        yield* fs.rename(temporary, path.join(read, "INDEX.md"));
      }).pipe(Effect.scoped),
    ).pipe(
      Effect.catchTags({
        MemoryError: (error) =>
          Effect.logWarning("Could not write memory index", {
            orgId,
            operation: error.operation,
            errorTag: error._tag,
          }),
      }),
    );
  });

  const readFile = Effect.fn("Memory.readFile")(function* (
    orgId: KinOrgId,
    name: string,
    view?: LeadView,
  ) {
    const snapshot = yield* load(orgId, false, view);
    const text =
      name === "INDEX.md" ? (snapshot.index ?? snapshot.files.get(name)) : snapshot.files.get(name);
    if (text === undefined)
      return yield* new MemoryError({
        orgId,
        operation: "read",
        reason: "Missing committed memory file",
      });
    return text;
  });

  let conflictSequence = 0;
  // Local and remote heads whose content conflict the owner already heard about.
  const conflictNotices = new Map<KinOrgId, string>();
  const preserveAfterSync = new Map<KinOrgId, string>();
  const remoteRef = "refs/kin/verified-upstream";
  const reportRemoteConflict = Effect.fn("Memory.reportRemoteConflict")(function* (
    orgId: KinOrgId,
    remote: string,
    reason: string,
  ) {
    const alreadyTold = conflictNotices.has(orgId);
    conflictNotices.set(orgId, remote);
    if (alreadyTold) return;
    yield* notify({
      orgId,
      branch: mainBranch,
      reason,
      ...(writeEpisode === undefined
        ? {
            owner:
              "Avalon Flow couldn’t combine the two copies of memory. The changes are still saved separately on this server and on GitHub. Review the differences before publishing again.",
          }
        : {}),
    });
    yield* writeEpisode?.(orgId, "online-copy", "online-conflict") ?? Effect.void;
  });
  const preserve = Effect.fn("Memory.preserve")(function* (
    orgId: KinOrgId,
    writer: string,
    url: string,
    head: string,
    wakeupId?: string,
  ) {
    yield* refuseDuringPurge(orgId, "preserve");
    const now = yield* Clock.currentTimeMillis;
    const id = wakeupId ?? `recovery-${now}-${head.slice(0, 12)}`;
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || !/^[a-zA-Z0-9_-]+$/.test(orgId))
      return yield* new MemoryCheckoutInvalid({
        orgId,
        operation: "preserve",
        reason: "Invalid wake-up id",
      });
    const existing = (yield* git(orgId, writer, [
      "ls-remote",
      "--",
      url,
      `refs/heads/kin/conflict/${orgId}/*`,
    ]))
      .split("\n")
      .flatMap((line) => {
        const [sha, ref] = line.split("\t");
        return sha === head && ref?.startsWith("refs/heads/")
          ? [ref.slice("refs/heads/".length)]
          : [];
      })
      .toSorted()[0];
    if (existing) return existing;
    const branch = `kin/conflict/${orgId}/${id}-${now.toString(36)}-${++conflictSequence}`;
    if ((yield* git(orgId, writer, ["ls-remote", "--", url, `refs/heads/${branch}`])).trim())
      return yield* new MemorySyncConflict({
        orgId,
        operation: "preserve",
        reason: "Conflict branch already exists",
      });
    yield* readFiles(orgId, writer, head).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
    );
    yield* git(orgId, writer, ["push", "--", url, `${head}:refs/heads/${branch}`]);
    return branch;
  });

  const restoreMissingDefaultRef = Effect.fn("Memory.restoreMissingDefaultRef")(function* (
    orgId: KinOrgId,
    writer: string,
    ref: string,
    head: string,
  ) {
    yield* refuseDuringPurge(orgId, "recover");
    yield* refuseUnfinishedOperation(orgId, writer);
    // Older Git can replace a dangling symbolic ref even with --no-deref and a zero expected tip.
    if (yield* git(orgId, writer, ["symbolic-ref", "--quiet", ref]).pipe(Effect.isSuccess))
      return yield* new MemoryCheckoutInvalid({
        orgId,
        operation: "recover",
        reason: "Default ref is symbolic",
      });
    yield* readFiles(orgId, writer, head).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
    );
    // A zero expected tip can only recreate an absent ref. Existing refs and the worktree stay put.
    yield* git(orgId, writer, ["update-ref", "--no-deref", ref, head, "0".repeat(head.length)]);
    yield* Effect.logInfo("Kin restored missing memory ref from its SQLite anchor", {
      orgId,
      branch: mainBranch,
    });
  });

  const recover = Effect.fn("Memory.recover")(function* (orgId: KinOrgId, reclone = false) {
    const paths = yield* pathsFor(orgId);
    yield* io(orgId, "mkdir", fs.makeDirectory(paths.root, { recursive: true }));
    const exists = yield* io(orgId, "exists", fs.exists(paths.writer));
    if (!exists && !reclone) yield* refuseDuringPurge(orgId, "clone");
    if (!exists)
      yield* git(orgId, paths.root, [
        "clone",
        "--no-checkout",
        "--",
        paths.repo.repoUrl,
        paths.writer,
      ]);
    for (const name of [".git", ".git/objects", ".git/refs"]) {
      const stat = yield* io(orgId, "recoverStructure", fs.lstat(`${paths.writer}/${name}`));
      if (stat.type !== "Directory")
        return yield* new MemoryCheckoutInvalid({
          orgId,
          operation: "recover",
          reason: "Invalid writer directory",
        });
    }
    const refs = (yield* git(orgId, paths.writer, [
      "ls-remote",
      "--",
      paths.repo.repoUrl,
      "refs/heads/*",
    ]))
      .trim()
      .split("\n")
      .filter(Boolean);
    const targets = new Map<string, string>();
    for (const ref of refs) {
      const [head, name] = ref.split(/\s+/);
      const branch = name?.replace(/^refs\/heads\//, "");
      if (
        branch &&
        head &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) &&
        (branch === (config.defaultBranch ?? "main") || branch.startsWith("kin/shadow/"))
      ) {
        yield* git(orgId, paths.writer, ["fetch", "--", paths.repo.repoUrl, head]);
        targets.set(branch, head);
      }
    }
    const main = targets.get(config.defaultBranch ?? "main");
    if (!main)
      return yield* new MemoryCheckoutInvalid({
        orgId,
        operation: "recover",
        reason: "Missing remote main branch",
      });
    const rows = yield* persistence(
      orgId,
      sql<{
        branch: string;
        head: string;
      }>`SELECT branch, head FROM kin_memory_heads WHERE org_id = ${orgId} ORDER BY branch`,
    );
    // Local commits on the default branch land in the background, so the anchored head can be
    // ahead of the remote or beside its squash commits. Kept while sync can still merge the two;
    // unrelated histories fall back to the remote, with the old anchor preserved below.
    const anchoredMain = rows.find((row) => row.branch === mainBranch)?.head;
    const keptMain =
      exists &&
      anchoredMain !== undefined &&
      anchoredMain !== main &&
      (yield* readFiles(orgId, paths.writer, anchoredMain).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(VcsProcess, vcs),
        Effect.result,
      ))._tag === "Success" &&
      uniqueMergeBase(
        yield* walkAncestors(orgId, paths.writer, anchoredMain),
        yield* walkAncestors(orgId, paths.writer, main),
      ) !== undefined;
    if (keptMain && anchoredMain !== undefined) targets.set(mainBranch, anchoredMain);
    // An anchored shadow head the remote lacks may be the lead's only copy: keep it and push it.
    const unpushed = new Set<string>();
    for (const row of rows) {
      if (!row.branch.startsWith("kin/shadow/")) continue;
      const remote = targets.get(row.branch);
      if (remote === row.head) continue;
      const present =
        exists &&
        (yield* readFiles(orgId, paths.writer, row.head).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(VcsProcess, vcs),
          Effect.result,
        ))._tag === "Success";
      if (
        present &&
        (remote === undefined || (yield* walkAncestors(orgId, paths.writer, row.head)).has(remote))
      ) {
        targets.set(row.branch, row.head);
        unpushed.add(row.branch);
      } else if (remote === undefined) {
        targets.set(row.branch, main);
        if (!present)
          yield* notify({
            orgId,
            branch: row.branch,
            reason: `Shadow memory at ${row.head} never reached the remote and is gone from this server; the agent's shadow memory restarts from the default branch`,
            owner:
              "Some of an agent's recent notes were never backed up and are gone from this server. It carries on from the rest of its memory.",
          });
      }
    }
    // Local enumeration is deletion-only; it can never introduce a recovery target.
    const localShadows = (yield* git(orgId, paths.writer, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/heads/kin/shadow/",
    ]))
      .trim()
      .split("\n")
      .filter(Boolean);
    for (const ref of localShadows) {
      const [name, sha] = ref.split(" ");
      if (name && sha && !targets.has(name.slice("refs/heads/".length))) {
        yield* git(orgId, paths.writer, ["update-ref", "-d", name, sha]);
        yield* notify({
          orgId,
          branch: name,
          reason: `Deleted untrusted local shadow branch at ${sha}: no anchor or remote branch vouches for it`,
        });
      }
    }
    const preserved = new Set<string>();
    for (const [branch, head] of targets) {
      yield* readFiles(orgId, paths.writer, head).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(VcsProcess, vcs),
      );
      const old = yield* anchor(orgId, branch, head);
      if (old !== head && exists) {
        const local = yield* readCommit(orgId, paths.writer, old).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(VcsProcess, vcs),
          Effect.result,
        );
        const present = yield* walkAncestors(orgId, paths.writer, head);
        if (local._tag === "Success" && !present.has(old) && !preserved.has(old)) {
          const conflictBranch = yield* preserve(orgId, paths.writer, paths.repo.repoUrl, old);
          preserved.add(old);
          yield* notify({
            orgId,
            branch,
            reason: "Preserved old anchor before recovery",
            conflictBranch,
          });
        }
      }
      const local = yield* git(orgId, paths.writer, [
        "rev-parse",
        "--verify",
        `refs/heads/${branch}`,
      ]).pipe(Effect.result);
      yield* git(orgId, paths.writer, [
        "update-ref",
        `refs/heads/${branch}`,
        head,
        local._tag === "Success" ? local.success.trim() : "0".repeat(head.length),
      ]);
      if (old !== head) yield* record(orgId, branch, old, head);
      if (keptMain && branch === mainBranch) {
        yield* notify({
          orgId,
          branch,
          reason:
            "Kept this server's memory; Avalon Flow lands what GitHub lacks in the background",
        });
        continue;
      }
      if (!unpushed.has(branch)) {
        yield* notify({ orgId, branch, reason: "Recovered from remote head" });
        continue;
      }
      // The remote can still hold old history until a purge's push lands; the marker blocks pushes.
      const pushed =
        (yield* purgeInFlight(orgId)) === undefined &&
        (yield* git(orgId, paths.writer, [
          "push",
          "--",
          paths.repo.repoUrl,
          `${head}:refs/heads/${branch}`,
        ]).pipe(Effect.result))._tag === "Success";
      yield* notify({
        orgId,
        branch,
        reason: pushed
          ? "Kept the anchored shadow branch and pushed it to the remote"
          : "Kept the anchored shadow branch, but it is only on this server: the push was refused",
      });
    }
    yield* git(orgId, paths.writer, ["update-ref", "--no-deref", remoteRef, main]);
    if (conflictNotices.delete(orgId))
      yield* writeEpisode?.(orgId, "online-copy", undefined) ?? Effect.void;
    pinnedHeads.delete(orgId);
    lastSynced.delete(orgId);
    lastAttempt.delete(orgId);
    syncFailures.delete(orgId);
    integrity.delete(orgId);
    forgetSnapshots(orgId);
  });

  const refuseUnfinishedOperation = Effect.fn("Memory.refuseUnfinishedOperation")(function* (
    orgId: KinOrgId,
    writer: string,
  ) {
    for (const marker of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
      if (yield* io(orgId, "sync", fs.exists(`${writer}/.git/${marker}`)))
        return yield* new MemoryCheckoutInvalid({
          orgId,
          operation: "sync",
          reason: "Unfinished Git operation",
        });
    }
  });

  type Fetched = Result.Result<string, MemoryFailure>;
  /** The remote's default-branch head, fetched with no lock held: fetching only adds objects. */
  const fetchRemote = (orgId: KinOrgId, writer: string, url: string): Effect.Effect<Fetched> =>
    advertisedHead(orgId, writer, url, mainBranch).pipe(Effect.result);
  /** `fetchRemote` for a caller about to take the writer lock; nothing before the first clone. */
  const prefetch = Effect.fn("Memory.prefetch")(function* (orgId: KinOrgId) {
    const { writer, repo } = yield* pathsFor(orgId);
    if (!(yield* io(orgId, "exists", fs.exists(writer)))) return undefined;
    const generation = historyGenerations.get(orgId) ?? 0;
    return { generation, fetched: yield* fetchRemote(orgId, writer, repo.repoUrl) };
  });

  /**
   * The local commit whose tree GitHub's newest unmerged squash of this server's memory carries:
   * the merge base, since squashes never link the two in git's ancestry. The owner may have
   * committed on top, so the squash is sought down GitHub's first parents, newest first;
   * `exhausted` means the search stopped before it could tell whether one exists.
   */
  const landedBase = Effect.fn("Memory.landedBase")(function* (
    orgId: KinOrgId,
    writer: string,
    local: ReadonlyMap<string, ReadonlyArray<string>>,
    remote: ReadonlyMap<string, ReadonlyArray<string>>,
    remoteHead: string,
  ) {
    const commitAt = (sha: string) =>
      readCommit(orgId, writer, sha).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(VcsProcess, vcs),
      );
    const recorded = yield* git(orgId, writer, [
      "rev-parse",
      "--verify",
      "--quiet",
      LANDED_REF,
    ]).pipe(
      Effect.flatMap((sha) => commitAt(sha.trim())),
      Effect.map(({ parents: [theirs, ours] }) =>
        theirs && ours && local.has(ours) ? { theirs, ours } : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
    const absent = { _tag: "absent" } as const;
    let sha: string | undefined = remoteHead;
    for (let depth = 0; sha !== undefined && depth < LANDED_SEARCH_DEPTH; depth++) {
      // Merged in here already: git's own merge base is at least as new.
      if (local.has(sha)) return absent;
      if (sha === recorded?.theirs) return { _tag: "found", commit: recorded.ours } as const;
      // The record is written after GitHub merges. If the server stopped in between, the squash
      // still names its commit, and an identical tree proves the pair without trusting that line.
      const squash = yield* commitAt(sha);
      const named = /^Kin-Local: ([a-f0-9]{40}(?:[a-f0-9]{24})?)$/m.exec(squash.message)?.[1];
      if (named !== undefined && local.has(named) && (yield* commitAt(named)).tree === squash.tree)
        return { _tag: "found", commit: named } as const;
      sha = remote.get(sha)?.[0];
    }
    return sha === undefined ? absent : ({ _tag: "exhausted" } as const);
  });

  const checkIntegrity = Effect.fn("Memory.checkIntegrity")(function* (
    orgId: KinOrgId,
    writer: string,
  ) {
    yield* git(orgId, writer, [
      "fsck",
      "--full",
      "--strict",
      "--no-reflogs",
      yield* anchor(orgId, mainBranch),
    ]);
  });

  // Callers have run `ensureCheckouts`; merge the exact head fetched before taking the writer lock.
  const sync = Effect.fn("Memory.sync")(function* (
    orgId: KinOrgId,
    fetched: Fetched,
    preserveConflict: boolean,
  ) {
    const paths = yield* pathsFor(orgId);
    yield* refuseUnfinishedOperation(orgId, paths.writer);
    yield* validateWriter(orgId, paths);
    const branch = config.defaultBranch ?? "main";
    let head = yield* anchor(orgId, branch);
    if (
      fetched._tag === "Failure" &&
      fetched.failure._tag === "MemoryCheckoutInvalid" &&
      fetched.failure.operation !== "remote"
    )
      return yield* fetched.failure;
    if (fetched._tag === "Success") {
      const remote = fetched.success.trim();
      const previousRemote = yield* git(orgId, paths.writer, [
        "rev-parse",
        "--verify",
        "--quiet",
        remoteRef,
      ]).pipe(
        Effect.map((sha) => sha.trim()),
        Effect.option,
      );
      if (
        previousRemote._tag === "Some" &&
        previousRemote.value !== remote &&
        !(yield* isAncestor(orgId, paths.writer, previousRemote.value, remote))
      ) {
        yield* reportRemoteConflict(orgId, remote, "Memory history on the remote was rewritten.");
        return undefined;
      }
      if (remote !== head) {
        const remoteAncestors = yield* walkAncestors(orgId, paths.writer, remote, head);
        let next = remote;
        if (!remoteAncestors.has(head)) {
          const localAncestors = yield* walkAncestors(orgId, paths.writer, head);
          if (localAncestors.has(remote)) next = head;
          else {
            const landed = yield* landedBase(
              orgId,
              paths.writer,
              localAncestors,
              remoteAncestors,
              remote,
            );
            const mergeBase =
              landed._tag === "found"
                ? landed.commit
                : uniqueMergeBase(localAncestors, remoteAncestors);
            if (!mergeBase) {
              yield* reportRemoteConflict(orgId, remote, "No unique verified merge base");
              if (!preserveConflict) return undefined;
              preserveAfterSync.set(orgId, head);
              return yield* new MemorySyncConflict({
                orgId,
                operation: "merge",
                reason: "No unique verified merge base",
              });
            }
            const commit = head;
            const parent = mergeBase;
            let tree: string | undefined;
            {
              const read = (sha: string) =>
                readFiles(orgId, paths.writer, sha).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(VcsProcess, vcs),
                );
              const base = yield* read(parent);
              const local = yield* read(commit);
              const remoteFiles = yield* read(next);
              const metadata = new Map<string, Map<string, { mode: string; sha: string }>>();
              for (const sha of [parent, commit, next]) {
                const entries = yield* readTree(orgId, paths.writer, sha).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(VcsProcess, vcs),
                );
                metadata.set(sha, new Map(entries.map((entry) => [entry.relative, entry])));
              }
              // Past the search, an older base would bring back journal entries that already landed.
              const merged =
                landed._tag === "exhausted"
                  ? undefined
                  : mergeMemoryFiles(
                      base,
                      local,
                      remoteFiles,
                      metadata.get(parent)!,
                      metadata.get(commit)!,
                      metadata.get(next)!,
                    );
              if (!merged) {
                yield* reportRemoteConflict(
                  orgId,
                  remote,
                  "Memory write not merged: memory on GitHub changed in a way Avalon Flow could not combine with this server's.",
                );
                return undefined;
              } else {
                const { files: mergedFiles, modes } = merged;
                const remoteOriginal = new Map(remoteFiles);
                remoteFiles.clear();
                for (const [file, bytes] of mergedFiles) remoteFiles.set(file, bytes);
                const heads = [];
                for (const [file, bytes] of remoteFiles) {
                  if (!["100644", "100755"].includes(modes.get(file) ?? "")) continue;
                  if (!itemFolders.some((folder) => file.startsWith(`${folder}/`))) continue;
                  const parsed = yield* parseFrontMatter(orgId, file, bytes.toString("utf8")).pipe(
                    Effect.result,
                  );
                  if (parsed._tag === "Success")
                    heads.push({ ...parsed.success.frontMatter, orgId, path: file });
                }
                const reads = yield* io(orgId, "mergeIndex", cache.lastReads(orgId));
                const zone = yield* io(orgId, "mergeIndex", cache.ownerTimeZone(orgId));
                modes.set("INDEX.md", "100644");
                remoteFiles.set(
                  "INDEX.md",
                  Buffer.from(buildIndex(heads, reads, yield* Clock.currentTimeMillis, zone)),
                );
                const findings = yield* scanner
                  .scan({
                    orgId,
                    files: [...remoteFiles]
                      .filter(
                        ([path, bytes]) =>
                          path === "INDEX.md" || !remoteOriginal.get(path)?.equals(bytes),
                      )
                      .map(([path, content]) => ({ path, content })),
                  })
                  .pipe(
                    Effect.tapError((cause) =>
                      notify({ orgId, branch, reason: `Secret scan failed: ${cause.reason}` }),
                    ),
                    Effect.mapError(
                      (cause) => new MemoryError({ orgId, operation: "secretScan", cause }),
                    ),
                  );
                if (findings.length) {
                  yield* notify({
                    orgId,
                    branch,
                    reason: `Secret scan blocked merge: ${findings[0]!.ruleId} in ${findings[0]!.pathHit ? "[redacted]" : (findings[0]!.itemPath ?? findings[0]!.path)}`,
                  });
                  return yield* new MemoryError({
                    orgId,
                    operation: "secretScan",
                    reason: `Secret scan blocked merge: ${findings[0]!.ruleId} in ${findings[0]!.pathHit ? "[redacted]" : (findings[0]!.itemPath ?? findings[0]!.path)}`,
                  });
                }
                tree = yield* Effect.scoped(
                  Effect.gen(function* () {
                    const temp = yield* io(orgId, "journalMerge", fs.makeTempDirectoryScoped());
                    const env = { GIT_INDEX_FILE: `${temp}/index` };
                    yield* memoryGit(paths.writer, ["read-tree", "--empty"], undefined, env).pipe(
                      Effect.mapError(
                        (cause) => new MemoryError({ orgId, operation: "merge", cause }),
                      ),
                    );
                    const expected = new Map<string, { mode: string; sha: string }>();
                    for (const [file, bytes] of remoteFiles) {
                      yield* io(orgId, "mergeBlob", fs.writeFile(`${temp}/blob`, bytes));
                      const mode = modes.get(file) ?? "100644";
                      const blob =
                        mode === "160000"
                          ? bytes.toString("ascii")
                          : (yield* git(orgId, paths.writer, [
                              "hash-object",
                              "-w",
                              "--no-filters",
                              `${temp}/blob`,
                            ])).trim();
                      expected.set(file, {
                        mode,
                        sha:
                          mode === "160000"
                            ? bytes.toString("ascii")
                            : objectHash(bytes, head.length),
                      });
                      yield* memoryGit(
                        paths.writer,
                        ["update-index", "--add", "--cacheinfo", `${mode},${blob},${file}`],
                        undefined,
                        env,
                      ).pipe(
                        Effect.mapError(
                          (cause) => new MemoryError({ orgId, operation: "merge", cause }),
                        ),
                      );
                    }
                    const written = (yield* memoryGit(
                      paths.writer,
                      ["write-tree"],
                      undefined,
                      env,
                    ).pipe(
                      Effect.mapError(
                        (cause) => new MemoryError({ orgId, operation: "merge", cause }),
                      ),
                    )).trim();
                    yield* verifyTree(orgId, paths.writer, written, expected).pipe(
                      Effect.provideService(FileSystem.FileSystem, fs),
                      Effect.provideService(VcsProcess, vcs),
                    );
                    return written;
                  }),
                );
              }
            }
            if (tree) {
              if (!/^[0-9a-f]{40,64}$/.test(tree))
                return yield* new MemorySyncConflict({
                  orgId,
                  operation: "sync",
                  reason: "Invalid merge tree",
                });
              // Its own subject, so a wake-up's commit search never mistakes a merge for it.
              next = (yield* memoryGit(
                paths.writer,
                ["commit-tree", tree, "-p", remote, "-p", head],
                `kin: merge GitHub's memory at ${remote}\n`,
                {
                  ...(yield* memoryIdentity(config, app)),
                },
              ).pipe(
                Effect.mapError((cause) => new MemoryError({ orgId, operation: "rebase", cause })),
              )).trim();
            }
          }
        }
        // Never pushed: the lander takes merged and local-only commits to the remote.
        if (next !== head) {
          if (next !== remote) yield* refuseDuringPurge(orgId, "merge");
          yield* git(orgId, paths.writer, ["update-ref", `refs/heads/${branch}`, next, head]);
          yield* record(orgId, branch, head, next);
          head = next;
        }
      }
      if (previousRemote._tag === "None" || previousRemote.value !== remote)
        yield* git(orgId, paths.writer, ["update-ref", "--no-deref", remoteRef, remote]);
      if (conflictNotices.delete(orgId))
        yield* writeEpisode?.(orgId, "online-copy", undefined) ?? Effect.void;
      return remote;
    }
    return undefined;
  });
  const checkedSync = Effect.fn("Memory.checkedSync")(function* (
    orgId: KinOrgId,
    prefetched: Fetched,
    preserveConflict: boolean,
  ) {
    const remote = yield* sync(orgId, prefetched, preserveConflict);
    if (remote !== undefined) lastSynced.set(orgId, yield* Clock.currentTimeMillis);
    return remote;
  });

  const syncCheckout = Effect.fn("Memory.syncCheckout")(function* (
    orgId: KinOrgId,
    full: boolean,
    retryAudit: boolean,
  ): Effect.fn.Return<void, MemoryFailure> {
    const result = yield* withRemoteSyncLock(
      orgId,
      Effect.gen(function* () {
        const prefetched = yield* prefetch(orgId);
        if (prefetched === undefined) return;
        const { writer } = yield* pathsFor(orgId);
        // The poll audits fetched objects too, but does not hold the writer lock during fsck.
        const checked = full ? yield* checkIntegrity(orgId, writer).pipe(Effect.result) : undefined;
        yield* withWriterLock(
          orgId,
          locked(
            orgId,
            Effect.gen(function* () {
              if (prefetched.generation !== (historyGenerations.get(orgId) ?? 0)) return;
              yield* ensureCheckouts(orgId);
              if (checked !== undefined) yield* rememberIntegrity(orgId, checked, retryAudit);
              const audited = integrity.get(orgId);
              // The first local pin or startup poll must audit the repository before a quick sync can adopt a head.
              if (audited === undefined) return;
              if (audited._tag === "Failure") return yield* audited.failure;
              const fetched = prefetched.fetched;
              if (
                fetched._tag === "Failure" &&
                fetched.failure._tag === "MemoryCheckoutInvalid" &&
                fetched.failure.operation === "git"
              )
                return;
              yield* checkedSync(orgId, fetched, true).pipe(
                Effect.tap(() => Effect.sync(() => syncFailures.delete(orgId))),
                Effect.tapError((failure) => Effect.sync(() => syncFailures.set(orgId, failure))),
              );
            }),
          ),
        );
      }),
    ).pipe(Effect.result);
    const retained = preserveAfterSync.get(orgId);
    if (retained !== undefined) {
      preserveAfterSync.delete(orgId);
      yield* withLandingLock(
        orgId,
        Effect.gen(function* () {
          const { writer, repo } = yield* pathsFor(orgId);
          if ((yield* anchor(orgId, mainBranch)) !== retained) return;
          yield* preserve(orgId, writer, repo.repoUrl, retained).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Kin couldn't publish a memory recovery branch", {
                orgId,
                errorTag: error._tag,
              }),
            ),
          );
        }),
      );
    }
    return yield* Effect.fromResult(result);
  });

  const syncInBackground = Effect.fn("Memory.syncInBackground")(function* (
    orgId: KinOrgId,
    full: boolean,
    retryAudit = full,
  ) {
    const existing = syncFlights.get(orgId);
    if (existing !== undefined && (!full || existing.full)) return existing;
    const done = Deferred.makeUnsafe<void, MemoryFailure>();
    const flight = { full, done };
    syncFlights.set(orgId, flight);
    const previous =
      existing === undefined ? Effect.void : Deferred.await(existing.done).pipe(Effect.ignore);
    yield* previous.pipe(
      Effect.andThen(syncCheckout(orgId, full, retryAudit)),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (syncFlights.get(orgId) === flight) syncFlights.delete(orgId);
        }).pipe(Effect.andThen(Deferred.done(done, exit)), Effect.asVoid),
      ),
      Effect.ignore,
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    return flight;
  }, Effect.uninterruptible);

  const rememberIntegrity = Effect.fn("Memory.rememberIntegrity")(function* (
    orgId: KinOrgId,
    checked: Result.Result<void, MemoryFailure>,
    retryAudit: boolean,
  ) {
    integrity.set(orgId, checked);
    if (checked._tag === "Success" || !retryAudit) return;
    yield* Effect.sleep("30 seconds").pipe(
      Effect.andThen(
        Effect.gen(function* () {
          if (integrity.get(orgId) !== checked || syncFlights.get(orgId)?.full) return;
          const { done } = yield* syncInBackground(orgId, true, false);
          yield* Deferred.await(done);
        }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Kin memory audit retry failed", { orgId, errorTag: error._tag }),
      ),
      Effect.forkIn(scope, { startImmediately: true }),
    );
  });

  const isAncestor = (orgId: KinOrgId, writer: string, older: string, newer: string) =>
    git(orgId, writer, ["merge-base", "--is-ancestor", older, newer]).pipe(
      Effect.as(true),
      Effect.catchTags({ MemoryError: () => Effect.succeed(false) }),
    );
  /** Whether `local` holds memory `remote` lacks. INDEX.md is rebuilt on every commit, so it never counts. */
  const holdsMore = Effect.fn("Memory.holdsMore")(function* (
    orgId: KinOrgId,
    writer: string,
    local: string,
    remote: string,
  ) {
    if (local === remote || (yield* isAncestor(orgId, writer, local, remote))) return false;
    const changed = yield* git(orgId, writer, [
      "diff-tree",
      "-r",
      "--no-renames",
      "--name-only",
      remote,
      local,
    ]);
    return changed.split("\n").some((path) => path !== "" && path !== "INDEX.md");
  });

  const landingState = Effect.fn("Memory.landingState")(function* (
    orgId: KinOrgId,
    fetched: Fetched,
  ) {
    const audited = integrity.get(orgId);
    if (audited?._tag === "Failure") return yield* audited.failure;
    yield* ensureCheckouts(orgId);
    const { writer } = yield* pathsFor(orgId);
    const remote = yield* checkedSync(orgId, fetched, false);
    const local = yield* anchor(orgId, mainBranch);
    if (remote === undefined) {
      const conflict = conflictNotices.get(orgId);
      return {
        writer,
        local,
        remote:
          conflict === undefined ? undefined : { head: conflict, pending: true, descends: false },
      };
    }
    return {
      writer,
      local,
      remote: {
        head: remote,
        pending: yield* holdsMore(orgId, writer, local, remote),
        descends: yield* isAncestor(orgId, writer, remote, local),
      },
    };
  });

  const prepare = Effect.fn("Memory.prepare")(function* (orgId: KinOrgId, view?: LeadView) {
    const paths = yield* ensureCheckouts(orgId, false, true);
    yield* refuseUnfinishedOperation(orgId, paths.writer);
    yield* validateWriter(orgId, yield* pathsFor(orgId));
    const failure = syncFailures.get(orgId);
    if (failure !== undefined && !(failure._tag === "MemoryError" && failure.operation === "git"))
      return yield* failure;
    const audited = integrity.get(orgId);
    if (audited?._tag === "Failure") return yield* audited.failure;
    if (audited === undefined) {
      const first = yield* checkIntegrity(orgId, paths.writer).pipe(Effect.result);
      yield* rememberIntegrity(orgId, first, true);
      yield* Effect.fromResult(first);
    }
    const branch = config.defaultBranch ?? "main";
    const head = yield* anchor(orgId, branch);
    // The read checkout holds the waking lead's view: its shadow branch at L0.
    const checkoutBranch = view === undefined ? branch : yield* leadBranch(orgId, view.lead);
    const checkoutHead = checkoutBranch === branch ? head : yield* anchor(orgId, checkoutBranch);
    // The lead runs full-access here, so the checkout holds only memory files, never provider config.
    const entries = yield* readTree(orgId, paths.writer, checkoutHead).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
    );
    const usable = ({ relative, mode }: (typeof entries)[number]) =>
      ["100644", "100755"].includes(mode) && isCheckoutPath(relative);
    const kept = entries.filter(usable);
    if (kept.length < entries.length && skipWarnedHeads.get(orgId) !== checkoutHead) {
      yield* Effect.logWarning("Kin memory checkout skipped paths", {
        orgId,
        paths: entries.filter((entry) => !usable(entry)).map(({ relative }) => relative),
      });
    }
    if (checkoutHead !== head) {
      const at = kept.findIndex((entry) => entry.relative === "rules.md");
      if (at >= 0) kept.splice(at, 1);
      const mainTree = yield* readTree(orgId, paths.writer, head).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(VcsProcess, vcs),
      );
      const rules = mainTree.find((entry) => entry.relative === "rules.md");
      if (rules !== undefined && usable(rules)) kept.push(rules);
    }
    skipWarnedHeads.set(orgId, checkoutHead);
    const sizes = new Map<string, number>();
    if (kept.length)
      for (const line of (yield* git(
        orgId,
        paths.writer,
        ["cat-file", "--batch-check"],
        kept.map(({ sha }) => sha).join("\n") + "\n",
      ))
        .trim()
        .split("\n")) {
        const [sha, , size] = line.split(" ");
        if (sha && size) sizes.set(sha, Number(size));
      }
    const batches: Array<typeof kept> = [];
    let batchBytes = Infinity;
    for (const entry of kept) {
      const bytes = sizes.get(entry.sha) ?? 0;
      if (batchBytes + bytes > checkoutBatchBytes || batches.at(-1)!.length >= 4096) {
        batches.push([]);
        batchBytes = 0;
      }
      batches.at(-1)!.push(entry);
      batchBytes += bytes;
    }
    const blobs: Array<Buffer> = [];
    for (const batch of batches)
      blobs.push(
        ...(yield* readObjects(
          orgId,
          paths.writer,
          batch.map(({ sha }) => ({ sha, type: "blob" as const })),
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(VcsProcess, vcs),
        )),
      );
    // The lead reads these with its own tools, so they hold a quote only as its owner may read it.
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    const owner =
      view === undefined ? undefined : yield* sqlRead(orgId, withSql(leadOwner(orgId, view.lead)));
    const unquoted = yield* sqlRead(
      orgId,
      withSql(
        readableFiles(
          orgId,
          owner,
          kept.map(({ relative }, index) => ({
            path: relative,
            text: blobs[index]!.toString("utf8"),
          })),
        ),
      ),
    );
    for (const [index, { relative }] of kept.entries()) {
      const text = unquoted.get(relative);
      if (text !== undefined) blobs[index] = Buffer.from(text);
    }
    const readTarget = readDirFor(paths, view);
    yield* io(
      orgId,
      "readSnapshot",
      Effect.scoped(
        Effect.gen(function* () {
          // Staged beside the target: the system temp dir can be another filesystem (EXDEV).
          const staging = yield* fs.makeTempDirectoryScoped({
            directory: path.dirname(readTarget),
            prefix: "memory-read.next-",
          });
          const read = path.join(staging, "read");
          yield* fs.makeDirectory(read);
          for (const [index, { relative }] of kept.entries()) {
            const target = path.join(read, relative);
            yield* fs.makeDirectory(path.dirname(target), { recursive: true });
            yield* fs.writeFile(target, blobs[index]!);
          }
          // An empty repo keeps stray `git` and turn checkpoints out of any enclosing repo.
          yield* vcs.run({
            operation: "Memory.readCheckoutRepo",
            command: "git",
            cwd: read,
            args: ["init", "--quiet", "--", read],
            env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TEMPLATE_DIR: "" },
          });
          // Two renames, so a reader sees the old checkout, the new one or none, never a mix.
          // The old one leaves with the staging directory; a process still in it must restart.
          const existing = yield* fs.lstat(readTarget).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (existing) yield* fs.rename(readTarget, path.join(staging, "old"));
          yield* fs.rename(read, readTarget);
        }),
      ),
    );
    pinnedHeads.set(orgId, head);
    checkoutBranches.set(checkoutKey(orgId, view), checkoutBranch);
    const index = yield* readFile(orgId, "INDEX.md", view).pipe(
      Effect.catchTags({ MemoryError: () => Effect.succeed("") }),
    );
    if (indexIsStale(index, yield* Clock.currentTimeMillis)) yield* rebuildIndex(orgId, view);
    const rebuilt = yield* readFile(orgId, "INDEX.md", view);
    const indexAsOf = yield* Effect.fromOption(
      DateTime.make(/^As of ([^\r\n]+)(?:\r?\n|$)/.exec(rebuilt)?.[1] ?? ""),
    ).pipe(Effect.mapError((cause) => new MemoryError({ orgId, operation: "indexDate", cause })));
    return {
      head: checkoutHead,
      ...(checkoutHead === head ? {} : { rulesHead: head }),
      indexAsOf: DateTime.toUtc(indexAsOf),
      read: readTarget,
    };
  });

  const dropCheckouts = Effect.fn("Memory.dropCheckouts")(function* (orgId: KinOrgId) {
    const paths = yield* pathsFor(orgId);
    historyGenerations.set(orgId, (historyGenerations.get(orgId) ?? 0) + 1);
    // `dreams/` holds plain copies of memory files for a running dream.
    for (const directory of [paths.writer, paths.read, path.join(paths.root, "dreams")])
      yield* io(orgId, "quarantine", fs.remove(directory, { recursive: true, force: true }));
    if (yield* io(orgId, "exists", fs.exists(paths.root))) {
      for (const entry of yield* io(orgId, "quarantine", fs.readDirectory(paths.root)))
        if (/^memory-read-[A-Za-z0-9_-]+$/.test(entry))
          yield* io(
            orgId,
            "quarantine",
            fs.remove(path.join(paths.root, entry), { recursive: true, force: true }),
          );
      yield* removeStaleClones(orgId, paths.root);
    }
    initializedCheckouts.delete(orgId);
    pinnedHeads.delete(orgId);
    lastSynced.delete(orgId);
    lastAttempt.delete(orgId);
    syncFailures.delete(orgId);
    integrity.delete(orgId);
    skipWarnedHeads.delete(orgId);
    for (const key of checkoutBranches.keys())
      if (key.startsWith(`${orgId}\u0000`)) checkoutBranches.delete(key);
    forgetSnapshots(orgId);
    return paths;
  });
  const historyRewrite = (orgId: KinOrgId): MemoryHistoryRewrite => ({
    unlanded: Effect.fn("Memory.unlanded")(() =>
      locked(
        orgId,
        Effect.gen(function* () {
          const paths = yield* pathsFor(orgId);
          if (!(yield* io(orgId, "exists", fs.exists(paths.writer)))) return false;
          const local = yield* anchor(orgId, mainBranch);
          const remote = yield* advertisedHead(orgId, paths.writer, paths.repo.repoUrl, mainBranch);
          return yield* holdsMore(orgId, paths.writer, local, remote);
        }),
      ),
    ),
    quarantine: Effect.fn("Memory.quarantine")((marker: string) =>
      locked(
        orgId,
        Effect.gen(function* () {
          const { root } = yield* pathsFor(orgId);
          yield* io(orgId, "mkdir", fs.makeDirectory(root, { recursive: true }));
          yield* io(orgId, "purgeMarker", fs.writeFileString(`${markerPath(root)}.tmp`, marker));
          yield* io(orgId, "purgeMarker", fs.rename(`${markerPath(root)}.tmp`, markerPath(root)));
          yield* dropCheckouts(orgId);
        }),
      ),
    ),
    reclone: Effect.fn("Memory.reclone")(() =>
      locked(
        orgId,
        Effect.gen(function* () {
          const { root } = yield* dropCheckouts(orgId);
          // With no writer checkout, recover clones fresh and records the rewritten heads.
          yield* recover(orgId, true);
          yield* prepare(orgId);
          yield* rebuildIndex(orgId);
          yield* io(orgId, "purgeMarker", fs.remove(markerPath(root), { force: true }));
        }),
      ),
    ),
  });

  // The landing lock first, so no batch is mid-landing on the history being rewritten.
  const withHistoryRewrite = <A, E>(
    orgId: KinOrgId,
    body: (rewrite: MemoryHistoryRewrite) => Effect.Effect<A, E>,
  ) => withLandingLock(orgId, withWriterLock(orgId, body(historyRewrite(orgId))));

  return Memory.of({
    rememberPublished: Effect.fn("Memory.rememberPublished")((orgId, expected, published) =>
      withRemoteSyncLock(
        orgId,
        withWriterLock(
          orgId,
          Effect.gen(function* () {
            const { writer } = yield* pathsFor(orgId);
            const known = (yield* git(orgId, writer, ["rev-parse", "--verify", remoteRef])).trim();
            if (known !== expected) return;
            yield* git(orgId, writer, ["update-ref", "--no-deref", remoteRef, published, known]);
            lastSynced.set(orgId, yield* Clock.currentTimeMillis);
          }),
        ),
      ),
    ),
    withWriterLock,
    withLandingLock,
    landingState: Effect.fn("Memory.landingStateLocked")((orgId) =>
      withRemoteSyncLock(
        orgId,
        Effect.gen(function* () {
          const { writer, repo } = yield* pathsFor(orgId);
          if (!(yield* io(orgId, "exists", fs.exists(writer)))) return undefined;
          if ((yield* purgeInFlight(orgId)) !== undefined) return undefined;
          const generation = historyGenerations.get(orgId);
          const fetched = yield* fetchRemote(orgId, writer, repo.repoUrl);
          return yield* withWriterLock(
            orgId,
            locked(
              orgId,
              Effect.gen(function* () {
                if (generation !== historyGenerations.get(orgId)) return undefined;
                return yield* landingState(orgId, fetched);
              }),
            ),
          );
        }),
      ),
    ),
    withHistoryRewrite,
    purgeInFlight: Effect.fn("Memory.purgeInFlightLocked")((orgId) =>
      locked(orgId, purgeInFlight(orgId)),
    ),
    historyGeneration: Effect.fn("Memory.historyGeneration")((orgId) =>
      Effect.sync(() => historyGenerations.get(orgId) ?? 0),
    ),
    recover: Effect.fn("Memory.recoverLocked")((orgId) =>
      withLandingLock(orgId, withWriterLock(orgId, locked(orgId, recover(orgId)))),
    ),
    anchor,
    record,
    checkoutPaths: pathsFor,
    ensureCheckouts: Effect.fn("Memory.ensureCheckoutsLocked")((orgId) =>
      locked(orgId, ensureCheckouts(orgId, true)),
    ),
    prepareWakeup: Effect.fn("Memory.prepareWakeup")(function* (orgId, _wakeupId, view) {
      const now = yield* Clock.currentTimeMillis;
      const last = Math.max(
        lastSynced.get(orgId) ?? -Infinity,
        lastAttempt.get(orgId) ?? -Infinity,
      );
      if (now - last >= 30_000) {
        lastAttempt.set(orgId, now);
        const flight = yield* syncInBackground(orgId, false);
        if (!flight.full)
          yield* Deferred.await(flight.done).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Kin could not refresh memory before a turn", {
                orgId,
                errorTag: error._tag,
              }),
            ),
            Effect.timeoutOption("1500 millis"),
          );
      }
      return yield* withWriterLock(orgId, locked(orgId, prepare(orgId, view)));
    }),
    syncCheckout: Effect.fn("Memory.awaitSync")(function* (orgId) {
      const { done } = yield* syncInBackground(orgId, true);
      yield* Deferred.await(done);
    }),
    changedItems: Effect.fn("Memory.changedItems")((orgId, from, to, options) =>
      locked(
        orgId,
        Effect.gen(function* () {
          const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
          if (!sha.test(from) || !sha.test(to))
            return yield* new MemoryChangeHeadInvalid({ orgId });
          if (from === to) return { items: [], overflow: 0 };
          const { writer } = yield* pathsFor(orgId);
          const commitLimit = Math.min(128, Math.max(1, options.limit * 4));
          // Count all commits: a path filter can walk arbitrarily far to find matching commits.
          const log = yield* git(orgId, writer, [
            "log",
            "-z",
            `--max-count=${commitLimit}`,
            "--diff-merges=first-parent",
            "--no-renames",
            "--name-only",
            "--format=%x00%ct%x00%s%x00%B",
            `${from}..${to}`,
            "--",
          ]);
          const seen = new Set<string>();
          const items = new Map<string, ChangedItem>();
          const prefix = `${orgId}\0`;
          const pinned = [...snapshots.entries()].find(
            ([key, snapshot]) => key.startsWith(prefix) && snapshot.head === to,
          )?.[1];
          const heads = new Map(pinned?.items.map(({ head }) => [head.path, head]));
          let at = 0;
          let subject = "";
          let coding = false;
          let excluded = true;
          let commits = 0;
          const tokens = log.split("\0");
          for (let index = 0; index < tokens.length; index++) {
            const token = tokens[index]!;
            if (token === "") {
              if (index === tokens.length - 1) break;
              commits++;
              at = Number(tokens[++index]) * 1_000;
              subject = tokens[++index] ?? "";
              const message = tokens[++index] ?? "";
              if (!Number.isFinite(at))
                return yield* new MemoryError({
                  orgId,
                  operation: "changedItems",
                  reason: "Malformed log",
                });
              coding =
                /^Kin-Coding-Agent-For:/m.test(message) || subject.includes("(coding agent)");
              excluded = options.excludeSubjects.has(subject);
              continue;
            }
            const path = token.replace(/^\n/, "");
            if (
              excluded ||
              !path.endsWith(".md") ||
              !folders.some((folder) => path.startsWith(`${folder}/`))
            )
              continue;
            if (seen.has(path)) {
              const newer = items.get(path);
              if (coding && newer !== undefined && !newer.coding)
                items.set(path, { ...newer, coding: true });
              continue;
            }
            seen.add(path);
            if (items.size < options.limit) {
              const head = heads.get(path);
              items.set(path, {
                path,
                at,
                subject,
                coding,
                ...(head === undefined ? {} : { head }),
              });
            }
          }
          return {
            items: [...items.values()],
            overflow: Math.max(seen.size - items.size, commits === commitLimit ? 1 : 0),
          };
        }),
      ),
    ),
    readPromptSnapshot: Effect.fn("Memory.readPromptSnapshot")(
      (orgId, expectedHead, view, rulesHead) =>
        locked(
          orgId,
          Effect.gen(function* () {
            const current = yield* load(orgId, false, view);
            const snapshot =
              current.head === expectedHead
                ? current
                : yield* pinnedSnapshot(orgId, current.branch, expectedHead);
            const standing =
              rulesHead === undefined
                ? snapshot
                : yield* pinnedSnapshot(orgId, mainBranch, rulesHead);
            const rules = standing.files.get("rules.md");
            if (rules === undefined)
              return yield* new MemoryError({
                orgId,
                operation: "promptSnapshot",
                reason: "Missing committed prompt rules",
              });
            // Deferrals as their runs make them (a tap moved or cancelled one): the index is drawn
            // again only then, so an unchanged prompt keeps its stored index.
            const heads = snapshot.items.map((item) => item.head);
            const items = yield* withRuns(orgId, heads).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.mapError(
                (cause) => new MemoryError({ orgId, operation: "promptSnapshot", cause }),
              ),
            );
            const index = items.some((head, at) => head !== heads[at])
              ? buildIndex(
                  items,
                  yield* cache
                    .lastReads(orgId)
                    .pipe(Effect.orElseSucceed(() => Object.fromEntries<number>([]))),
                  yield* Clock.currentTimeMillis,
                  yield* cache.ownerTimeZone(orgId),
                )
              : (snapshot.index ?? snapshot.files.get("INDEX.md") ?? "");
            return {
              rules,
              index,
              items,
              bodies: new Map(snapshot.items.map((item) => [item.head.path, item.body])),
            };
          }),
        ),
    ),
    standingChange: Effect.fn("Memory.standingChange")((orgId, head) =>
      locked(
        orgId,
        Effect.gen(function* () {
          if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head))
            return yield* new MemoryError({
              orgId,
              operation: "standingChange",
              reason: "Invalid memory head",
            });
          const { writer } = yield* pathsFor(orgId);
          const stamp = (yield* git(orgId, writer, [
            "log",
            "-1",
            "--first-parent",
            "--format=%ct",
            head,
            "--",
            "rules.md",
          ])).trim();
          if (stamp === undefined || stamp === "") return undefined;
          const at = Number(stamp) * 1_000;
          if (!Number.isFinite(at)) return undefined;
          return { at };
        }),
      ),
    ),
    readIndex: Effect.fn("Memory.readIndex")((orgId) => locked(orgId, readFile(orgId, "INDEX.md"))),
    readRulesBook: Effect.fn("Memory.readRulesBook")((orgId, head) =>
      locked(
        orgId,
        Effect.gen(function* () {
          const { writer } = yield* pathsFor(orgId);
          const snapshot = yield* pinnedSnapshot(orgId, mainBranch, head);
          const text = snapshot.files.get("rules.md");
          const logRule = (at: string) =>
            git(orgId, writer, [
              "log",
              "-1",
              "--format=%H%x00%at%x00%an",
              at,
              "--",
              "rules.md",
            ]).pipe(Effect.map((line) => line.trimEnd().split("\0")));
          let [revision, date, name] = yield* logRule(head);
          if (revision && revision !== head) {
            const commitAt = (sha: string) =>
              readCommit(orgId, writer, sha).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(VcsProcess, vcs),
              );
            const change = yield* commitAt(revision);
            const authored = /^Kin-Local: ([a-f0-9]{40}(?:[a-f0-9]{24})?)$/m.exec(
              change.message,
            )?.[1];
            // A squash may rename the author; its identical, anchored source still has the owner commit.
            if (authored !== undefined && (yield* isAncestor(orgId, writer, authored, head))) {
              const source = yield* commitAt(authored);
              if (source.tree === change.tree) [revision, date, name] = yield* logRule(authored);
            }
          }
          const present = snapshot.rulesPresent === true;
          const oversizedBytes =
            snapshot.rulesBytes !== undefined && snapshot.rulesBytes > maxBlobBytes
              ? snapshot.rulesBytes
              : undefined;
          if (text === undefined && present && oversizedBytes === undefined)
            return yield* new MemoryError({
              orgId,
              operation: "readRulesBook",
              reason: "Unreadable rules.md",
            });
          const stamp = date === undefined ? undefined : DateTime.make(Number(date) * 1000);
          const syncedAt = lastSynced.get(orgId);
          return {
            present,
            ...(oversizedBytes === undefined ? {} : { oversizedBytes }),
            book: {
              text: text ?? "",
              revision: revision || null,
              changedAt: stamp && stamp._tag === "Some" ? DateTime.formatIso(stamp.value) : null,
              changedBy: name || null,
              lastSyncedAt:
                syncedAt === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(syncedAt)),
            },
          };
        }),
      ),
    ),
    readRules: Effect.fn("Memory.readRules")((orgId) => locked(orgId, readFile(orgId, "rules.md"))),
    items: Effect.fn("Memory.items")((orgId, view) =>
      locked(orgId, load(orgId, false, view).pipe(Effect.map((snapshot) => snapshot.items))),
    ),
    snapshotItems: Effect.fn("Memory.snapshotItems")((orgId) =>
      Effect.sync(() => snapshots.get(snapshotKey(orgId, mainBranch))?.items),
    ),
    query: Effect.fn("Memory.queryLocked")((orgId, q, view) =>
      locked(orgId, query(orgId, q, view)),
    ),
    readItem: Effect.fn("Memory.readItemLocked")((orgId, id, view, admit) =>
      locked(orgId, readItem(orgId, id, true, view, admit)),
    ),
    readItemQuietly: Effect.fn("Memory.readItemQuietly")((orgId, id, view) =>
      locked(orgId, readItem(orgId, id, false, view)),
    ),
    rebuildIndex: Effect.fn("Memory.rebuildIndexLocked")((orgId) =>
      locked(orgId, rebuildIndex(orgId)),
    ),
    rebuildCache: Effect.fn("Memory.rebuildCache")((orgId) =>
      locked(orgId, load(orgId, true).pipe(Effect.asVoid)),
    ),
  });
});

export const layer = Layer.effect(Memory, make).pipe(
  Layer.provide(MemoryCache.layer),
  Layer.provide(SecretScan.layer),
);
