// @effect-diagnostics-next-line nodeBuiltinImport:off -- Supersession fingerprints compare in-process strings synchronously.
import * as NodeCrypto from "node:crypto";
import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import { toPersistenceSqlError, type PersistenceSqlError } from "../../persistence/Errors.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import { readFiles, readCommit, readTree, objectHash, verifyTree } from "./objects.ts";
import { buildIndex } from "./buildIndex.ts";
import { isCheckoutPath } from "./checkoutPaths.ts";
import * as MemoryCache from "./MemoryCache.ts";
import {
  KinChatError,
  KinMemoryRulesChanged,
  type KinMemoryRulesPairAgain,
  KinMemoryRulesTooLarge,
  type KinMemoryRules,
  type KinMemorySaveRulesInput,
  MemoryItemFrontMatter,
  type KinAgentId,
  type KinChatId,
  type KinMemoryItemId,
  type KinPersonId,
  type MemoryItemHead,
  type KinOrgId,
  type MemoryTrust,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { stringify } from "yaml";
import { memoryGit as runMemoryGit } from "./git.ts";
import { VcsProcess } from "../../vcs/VcsProcess.ts";
import { gitHubApp } from "../github/KinGitHubApp.ts";
import { MemoryConfig } from "./MemoryConfig.ts";
import { memoryIdentity } from "./memoryIdentity.ts";
import {
  Memory,
  MemoryCheckoutInvalid,
  MemoryRecoveryHooks,
  MemoryError,
  MemorySyncConflict,
  MemoryConfigError,
  MemoryQueryDecodeError,
  MemoryNotFound,
  MemoryDuplicateId,
  shadowBranch,
  maxBlobBytes,
} from "./Memory.ts";
import {
  changedKeys,
  endedBy,
  parseFrontMatter,
  MemoryItemError,
  schemaKeyFailure,
} from "./frontMatter.ts";
import { journalEntry, MemoryJournalError, type JournalContext } from "./journal.ts";
import { QUOTE_MISSING, quoteRefusal } from "./keeping.ts";
import { kinShapeFailure } from "./lint.ts";
import { KinSecretScan, KinSecretScanError } from "./secretScan.ts";
import { deletedQuotes } from "./quoteAccess.ts";
import { retireLabels } from "./sensitivity.ts";
import * as MemoryLander from "./MemoryLander.ts";
import { MemoryPullRequests } from "./MemoryPullRequests.ts";
import { asPersonWaits } from "../triggers/deferralGithub.ts";
import {
  memoryWriteFailure,
  observeMemoryWrite,
  type MemoryWriteFailure,
  type MemoryWriteOperation,
} from "./writeFailure.ts";

export const RESTART_JOURNAL_LINE =
  "Avalon Flow restarted during this turn; what was noted before the restart may not have been saved.";
const FINISHED_KEPT = 1_000;
const RESTART_OWNER_NOTICE =
  "Avalon Flow restarted while an agent was working, so something it said it saved may not have been kept. If it matters, tell it again.";

export interface WakeupContext extends JournalContext {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly level: "L0" | "L1" | "L2" | "L3";
  readonly stagedReceipts?: boolean;
  readonly sources: ReadonlyMap<
    string,
    {
      readonly saidBy: string;
      readonly trust: MemoryTrust;
      readonly source: string;
      /** A message's own words, which a new item's `quote` must be taken from. */
      readonly text?: string | undefined;
    } & (
      | { readonly kind?: undefined }
      | {
          readonly kind: "owner_check";
          readonly itemId: string;
          readonly action: "keep" | "update" | "drop";
        }
    )
  >;
}
// The runner resolves this context from same-org records, never tool input.
export class MemoryWriterAuthority extends Context.Service<
  MemoryWriterAuthority,
  {
    readonly resolve: (
      orgId: KinOrgId,
      wakeupId: string,
    ) => Effect.Effect<WakeupContext, MemoryWriteRejected | PersistenceSqlError>;
  }
>()("t3/kin/memory/MemoryWriter/MemoryWriterAuthority") {}
export class MemoryWriteRejected extends Schema.TaggedError<MemoryWriteRejected>()(
  "MemoryWriteRejected",
  {
    reason: Schema.String,
  },
) {}
export class MemoryConflict extends Schema.TaggedError<MemoryConflict>()("MemoryConflict", {
  existingId: Schema.String,
  /** Set when open items of the same kind share a link and say something else: every one of them. */
  shared: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String }))),
}) {}
export class MemorySecretBlocked extends Schema.TaggedError<MemorySecretBlocked>()(
  "MemorySecretBlocked",
  {
    orgId: Schema.String,
    findings: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        ruleId: Schema.String,
        line: Schema.Number,
        pathHit: Schema.optional(Schema.Boolean),
        itemPath: Schema.optional(Schema.String),
      }),
    ),
  },
) {}
export type WriterNotice = {
  readonly orgId: KinOrgId;
  readonly wakeupId: string;
  readonly error:
    | MemoryCheckoutInvalid
    | MemorySyncConflict
    | MemorySecretBlocked
    | KinSecretScanError;
};
export class MemoryWriterHooks extends Context.Service<
  MemoryWriterHooks,
  {
    readonly notify: (notice: WriterNotice) => Effect.Effect<void>;
  }
>()("t3/kin/memory/MemoryWriter/MemoryWriterHooks") {}
export interface MemoryUndo {
  readonly agentId: KinAgentId;
  readonly itemId: KinMemoryItemId;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
  readonly commit: string;
  readonly codingAgent?: {
    readonly personId: KinPersonId;
    readonly admit: (item: MemoryCache.MemoryItem) => Effect.Effect<void, KinChatError>;
  };
}
export type MemoryUndoResult =
  | { readonly _tag: "undone"; readonly commit: string }
  /** The item changed after `commit`, or that history is gone. */
  | { readonly _tag: "stale" };
/** What was decided, in the card's or the discussion's own words; `itemId` is derived from its id. */
export interface KinDecision {
  readonly itemId: KinMemoryItemId;
  readonly title: string;
  readonly body: string;
  readonly saidBy: string;
  readonly trust: MemoryTrust;
  /** The message it was decided on, `kin:chat:<chat>:message:<message>`. */
  readonly source: string;
  readonly chat: KinChatId;
  /** Where to find it again: `card:<widget>` or `discussion:<id>`, unique to this decision. */
  readonly link: string;
}
export interface MemoryChange {
  readonly path: string;
  readonly content: string;
  readonly sourceEventId?: string;
  readonly createOnly?: true;
  readonly supersedes?: string;
  /** Open items of the same kind sharing a link that the caller read and says are another matter. */
  readonly besides?: ReadonlyArray<string>;
  /**
   * Only who may know the item changes (`LeadMemory.label`), so who asked doesn't have to outrank
   * who first said it. `share` is the owner letting the team know it; nothing else unmarks one.
   */
  readonly label?: "keep" | "share";
}
type Failure =
  | PersistenceSqlError
  | MemoryJournalError
  | MemoryConfigError
  | MemoryQueryDecodeError
  | MemoryNotFound
  | MemoryDuplicateId
  | MemoryError
  | MemoryCheckoutInvalid
  | MemorySyncConflict
  | MemoryWriteRejected
  | MemoryConflict
  | MemoryItemError
  | KinSecretScanError
  | MemorySecretBlocked;
export class MemoryWriter extends Context.Service<
  MemoryWriter,
  {
    readonly stage: (
      orgId: KinOrgId,
      wakeupId: string,
      change: MemoryChange,
    ) => Effect.Effect<void, Failure>;
    readonly stagedDeferral: (
      orgId: KinOrgId,
      wakeupId: string,
      itemId: KinMemoryItemId,
    ) => Effect.Effect<MemoryCache.MemoryItem | undefined, Failure>;
    readonly dropStagedDeferral: (
      orgId: KinOrgId,
      wakeupId: string,
      itemId: KinMemoryItemId,
    ) => Effect.Effect<void, Failure>;
    readonly appendJournal: (
      orgId: KinOrgId,
      wakeupId: string,
      lines: ReadonlyArray<string>,
    ) => Effect.Effect<void, Failure>;
    /** Whether the wake-up has staged an item or a journal line that a commit would save. */
    readonly staged: (orgId: KinOrgId, wakeupId: string) => Effect.Effect<boolean, Failure>;
    readonly discard: (orgId: KinOrgId, wakeupId: string) => Effect.Effect<void, Failure>;
    readonly commitWakeup: (
      orgId: KinOrgId,
      wakeupId: string,
      outcome: "completed" | "failed",
    ) => Effect.Effect<{ commit: string }, Failure>;
    readonly readRulesBook: (
      orgId: KinOrgId,
    ) => Effect.Effect<KinMemoryRules, Failure | KinMemoryRulesTooLarge>;
    readonly saveRulesBook: (
      input: KinMemorySaveRulesInput,
      authenticate: Effect.Effect<string, KinChatError | KinMemoryRulesPairAgain>,
    ) => Effect.Effect<
      KinMemoryRules,
      | Failure
      | KinChatError
      | KinMemoryRulesChanged
      | KinMemoryRulesPairAgain
      | KinMemoryRulesTooLarge
    >;
    readonly dreamBase: (
      orgId: KinOrgId,
    ) => Effect.Effect<{ head: string; files: ReadonlyMap<string, Buffer> }, Failure>;
    /** Commits on `base` and force-pushes `dream/<date>`; never touches the default branch. */
    readonly commitDream: (
      orgId: KinOrgId,
      input: {
        readonly branch: string;
        readonly base: string;
        readonly files: ReadonlyMap<string, string>;
        readonly message: string;
      },
    ) => Effect.Effect<{ commit: string }, Failure>;
    readonly deleteDreamBranch: (orgId: KinOrgId, branch: string) => Effect.Effect<void, Failure>;
    /**
     * Lands a dream's files on the default branch as an owner change lands, when none of them
     * changed there since `base`. `landed` runs in the transaction that records the new head.
     */
    readonly landDream: (
      orgId: KinOrgId,
      input: {
        readonly base: string;
        readonly files: ReadonlyMap<string, string>;
        readonly message: string;
        readonly landed: (commit: string) => Effect.Effect<void, Failure>;
      },
    ) => Effect.Effect<{ commit: string }, Failure>;
    /**
     * The owner's Undo of one item a wake-up changed: a new commit on the same branch that
     * restores the item from `base`, or invalidates it if the wake-up created it. Compare-and-set:
     * `stale` when the item differs from what `commit` wrote.
     */
    readonly undoChange: (
      orgId: KinOrgId,
      input: MemoryUndo,
    ) => Effect.Effect<MemoryUndoResult, Failure | KinChatError>;
    /**
     * The owner's own choice of who may know an item, outside any wake-up: one commit on the
     * default branch that sets its label and, when the team may now know it, who decided and when.
     */
    readonly relabel: (
      orgId: KinOrgId,
      input: {
        readonly itemId: KinMemoryItemId;
        readonly sensitive: boolean;
        readonly person: KinPersonId;
      },
    ) => Effect.Effect<{ readonly head: MemoryItemHead }, Failure>;
    /**
     * Marks one default-branch item no longer true, outside a wake-up: the owner forgot it, or
     * the nightly pass found it spent. The file and its history stay; `retired` is false when
     * it was already so.
     */
    readonly retire: (
      orgId: KinOrgId,
      input: { readonly itemId: KinMemoryItemId; readonly by: "owner" | "nightly" },
    ) => Effect.Effect<{ readonly retired: boolean }, Failure>;
    /**
     * The owner's way back from forgetting: a default-branch item no longer true, and replaced by
     * nothing, is true again. Who may know it stays ended; `restored` is false when it was current.
     */
    readonly restore: (
      orgId: KinOrgId,
      input: { readonly itemId: KinMemoryItemId },
    ) => Effect.Effect<{ readonly restored: boolean }, Failure>;
    /**
     * A decision Kin saw made, saved by server code outside any wake-up: one new item on the
     * default branch, kept to the owner. `recorded` is false when the id was saved before.
     */
    readonly recordDecision: (
      orgId: KinOrgId,
      input: KinDecision,
    ) => Effect.Effect<{ readonly recorded: boolean }, Failure>;
    /**
     * Ends who may know every item the default branch holds retired, whatever retired it: a
     * GitHub merge, a promoted shadow branch, or a grant older than retirement clearing one.
     */
    readonly reconcileSharing: (orgId: KinOrgId) => Effect.Effect<void, Failure>;
    /**
     * Drops the quote from the current version of every item that quotes a deleted message, on
     * the default branch and each lead's shadow branch; the items stay. It reads what is stored,
     * so it runs after a clear and at every sync, which also finishes one a crash cut short.
     */
    readonly stripQuotes: (orgId: KinOrgId) => Effect.Effect<void, Failure>;
  }
>()("t3/kin/memory/MemoryWriter") {}
const dreamBranch = /^dream\/\d{4}-\d{2}-\d{2}$/;
const folders = [
  "objectives",
  "commitments",
  "deferrals",
  "decisions",
  "people",
  "claims",
  "relationships",
];
const BESIDES_REFUSAL = "besides names only open items of the same kind that share a link with it";
const render = (fields: object, body: string) => `---\n${stringify(fields)}---\n${body}`;
const retired = (head: {
  readonly invalid_at: string | null;
  readonly superseded_by: string | null;
}) => head.invalid_at !== null || head.superseded_by !== null;
const make = Effect.gen(function* () {
  const memory = yield* Memory;
  const sql = yield* SqlClient.SqlClient;
  const refresh = yield* KinRefreshObserver;
  /** Ends who may know items as they stop being true, before the commit that retires them. */
  const endSharing = (orgId: KinOrgId, itemIds: ReadonlyArray<string>) =>
    retireLabels(orgId, itemIds).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(KinRefreshObserver, refresh),
      Effect.mapError(toPersistenceSqlError("MemoryWriter.endSharing")),
    );
  // The default-branch head `reconcileSharing` last swept, so an unchanged branch costs one read.
  const reconciledHeads = new Map<KinOrgId, string>();
  // Each branch head `stripQuotes` found clean, with how many clears had run by then.
  const unquotedHeads = new Map<string, string>();
  const recovery = yield* MemoryRecoveryHooks;
  // Shadow branches whose last push was refused; the owner hears once until a push lands.
  const authority = yield* MemoryWriterAuthority;
  const hooks = yield* MemoryWriterHooks;
  const lander = yield* MemoryLander.MemoryLander;
  const scanner = yield* KinSecretScan;
  const fs = yield* FileSystem.FileSystem;
  const vcs = yield* VcsProcess;
  const memoryGit = (...args: Parameters<typeof runMemoryGit>) =>
    runMemoryGit(...args).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
      Effect.provideService(MemoryConfig, config),
    );
  const config = yield* MemoryConfig;
  const app = yield* gitHubApp;
  const cache = yield* MemoryCache.MemoryCache;
  const pullRequests = yield* Effect.serviceOption(MemoryPullRequests);
  // Pull request mode saves the default branch locally without pushing it.
  // The lander stays idle when there is no GitHub target, so no pull request is attempted.
  const mainWrites = Option.isSome(pullRequests)
    ? "pull_request"
    : config.directMainPush === true
      ? "direct"
      : "refused";
  // A commit's tree and files never change, so the last read per org is kept: a wake-up's
  // stages and its commit's replay of them all read the same head.
  const lastFiles = new Map<KinOrgId, { commit: string; files: ReadonlyMap<string, Buffer> }>();
  const lastTree = new Map<
    KinOrgId,
    { commit: string; entries: ReadonlyArray<{ sha: string; relative: string; mode: string }> }
  >();
  const filesAt = (orgId: KinOrgId, writer: string, commit: string) => {
    const kept = lastFiles.get(orgId);
    if (kept?.commit === commit) return Effect.succeed(kept.files);
    return readFiles(orgId, writer, commit).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
      Effect.map((files): ReadonlyMap<string, Buffer> => {
        lastFiles.set(orgId, { commit, files });
        return files;
      }),
    );
  };
  const treeAt = (orgId: KinOrgId, writer: string, commit: string) => {
    const kept = lastTree.get(orgId);
    if (kept?.commit === commit) return Effect.succeed(kept.entries);
    return readTree(orgId, writer, commit).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
      Effect.map((entries) => {
        lastTree.set(orgId, { commit, entries });
        return entries;
      }),
    );
  };
  const commitAt = (orgId: KinOrgId, writer: string, commit: string) =>
    readCommit(orgId, writer, commit).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(VcsProcess, vcs),
    );
  const locked = memory.withWriterLock;
  const observedWrite = <A, E>(
    orgId: KinOrgId,
    operation: MemoryWriteOperation,
    effect: Effect.Effect<A, E>,
  ) => locked(orgId, observeMemoryWrite(recovery.writeEpisode, orgId, operation, effect));
  // Staged changes are per wake-up, so concurrent leads never share a session; the
  // git commit and push themselves stay serialized per repository under `locked`.
  // `changes` keeps each staged change so the commit replays them all against its own head
  // instead of laying files validated at an older one over another lead's commit.
  type SessionState = {
    wakeupId: string;
    generation: number;
    files: Map<string, string>;
    lines: string[];
    supersessions: Map<string, string>;
    changes: Map<string, MemoryChange>;
  };
  const sessions = new Map<string, SessionState>();
  const sessionKey = (orgId: KinOrgId, wakeupId: string) => `${orgId}\u0000${wakeupId}`;
  // Wake-ups this process already committed: a late write for one (text streamed after the
  // commit) finds no session, and that is not a restart. Oldest go first.
  const finished = new Set<string>();
  const finish = (orgId: KinOrgId, wakeupId: string) => {
    const key = sessionKey(orgId, wakeupId);
    sessions.delete(key);
    finished.delete(key);
    finished.add(key);
    const oldest = finished.values().next();
    if (finished.size > FINISHED_KEPT && oldest.done !== true) finished.delete(oldest.value);
  };
  const io = <A, E, R>(orgId: KinOrgId, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new MemoryError({ orgId, operation: "writer", cause })));
  const git = Effect.fn("MemoryWriter.git")(function* (
    orgId: KinOrgId,
    cwd: string,
    args: ReadonlyArray<string>,
    identity: NodeJS.ProcessEnv = {},
    stdin?: string,
  ) {
    return (yield* memoryGit(cwd, args, stdin, identity).pipe(
      Effect.mapError((cause) =>
        cause._tag === "MemoryGitMissingRepository"
          ? new MemoryCheckoutInvalid({
              orgId,
              operation: "git",
              reason: "Writer .git is missing or not a directory",
              path: cwd,
              cause,
            })
          : new MemoryError({ orgId, operation: "writer", cause }),
      ),
    )).trim();
  });
  const branchHead = Effect.fn("MemoryWriter.branchHead")(function* (
    orgId: KinOrgId,
    writer: string,
    branch: string,
  ) {
    const anchored = yield* memory.anchor(orgId, branch).pipe(Effect.result);
    const local = yield* git(orgId, writer, ["rev-parse", "--verify", `refs/heads/${branch}`]).pipe(
      Effect.result,
    );
    if (anchored._tag === "Success") {
      if (local._tag === "Failure")
        return yield* new MemoryCheckoutInvalid({
          orgId,
          operation: "branch",
          reason: "Missing recorded branch",
        });
      if (local.success !== anchored.success) {
        yield* git(orgId, writer, [
          "update-ref",
          `refs/heads/${branch}`,
          anchored.success,
          local.success,
        ]);
        const notice = {
          orgId,
          branch,
          reason: "Reset tampered branch to anchor; unpushed work at the replaced tip is lost",
        };
        yield* recovery.notify(notice);
      }
      return anchored.success;
    }
    if (local._tag === "Success") {
      yield* git(orgId, writer, ["update-ref", "-d", `refs/heads/${branch}`, local.success]);
      const notice = { orgId, branch, reason: "Deleted unanchored local branch" };
      yield* recovery.notify(notice);
    }
    const repo = config.repositories.find((repo) => repo.orgId === orgId);
    if (!repo)
      return yield* new MemoryConfigError({ orgId, operation: "branch", reason: "Unknown org" });
    const main = yield* memory.anchor(orgId, config.defaultBranch ?? "main");
    const advertised = yield* git(orgId, writer, [
      "ls-remote",
      "--",
      repo.repoUrl,
      `refs/heads/${branch}`,
    ]);
    let remote = main;
    if (advertised) {
      const [sha, name] = advertised.split(/\s+/);
      if (!sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || name !== `refs/heads/${branch}`)
        return yield* new MemoryCheckoutInvalid({
          orgId,
          operation: "branch",
          reason: "Invalid remote advertisement",
        });
      yield* git(orgId, writer, ["fetch", "--", repo.repoUrl, sha]);
      remote = sha;
    }
    yield* filesAt(orgId, writer, remote);
    const recorded = yield* memory.anchor(orgId, branch, remote);
    yield* git(orgId, writer, [
      "update-ref",
      `refs/heads/${branch}`,
      recorded,
      "0".repeat(recorded.length),
    ]);
    return recorded;
  });
  const wakeupSubject = (ctx: WakeupContext) => `kin(${ctx.agentId}): wake-up ${ctx.wakeupId}`;
  // The wake-up's commit, by the subject that names it: once another lead commits on the same
  // branch, the head is no longer this wake-up's commit even though it committed.
  const ownCommit = Effect.fn("MemoryWriter.ownCommit")(function* (
    orgId: KinOrgId,
    writer: string,
    head: string,
    ctx: WakeupContext,
  ) {
    const subject = wakeupSubject(ctx);
    // A day of slack for clock changes; the walk stops at older commits, so it stays short.
    const since = Date.parse(ctx.startedAt) - 86_400_000;
    const bound = since > 0 ? [`--since=${DateTime.formatIso(DateTime.makeUnsafe(since))}`] : [];
    const log = yield* git(orgId, writer, [
      "log",
      ...bound,
      "--fixed-strings",
      `--grep=${subject}`,
      "--format=%H%x09%s",
      head,
      "--",
    ]);
    for (const line of log.split("\n")) {
      const [sha, text] = line.split("\t");
      if (sha && text === subject) return sha;
    }
    return undefined;
  });
  const session = Effect.fn("MemoryWriter.session")(function* (orgId: KinOrgId, wakeupId: string) {
    const ctx = yield* authority.resolve(orgId, wakeupId);
    if (
      ctx.orgId !== orgId ||
      ctx.wakeupId !== wakeupId ||
      !/^[a-zA-Z0-9_-]+$/.test(ctx.agentId) ||
      !/^[a-zA-Z0-9_-]+$/.test(wakeupId) ||
      ctx.eventIds.some((id) => !/^[a-zA-Z0-9_-]+$/.test(id))
    )
      return yield* new MemoryWriteRejected({ reason: "Invalid server context" });
    yield* journalEntry(ctx, "completed", []);
    const key = sessionKey(orgId, wakeupId);
    const previous = sessions.get(key);
    const generation = yield* memory.historyGeneration(orgId);
    // A purge rewrote history after this wake-up staged; committing it could restore purged content.
    if (previous && previous.generation !== generation) {
      sessions.delete(key);
      return yield* new MemorySyncConflict({
        orgId,
        operation: "push",
        reason: "Memory history was rewritten during this wake-up; its staged changes were dropped",
      });
    }
    const state: SessionState = previous ?? {
      wakeupId,
      generation,
      files: new Map<string, string>(),
      lines: [],
      supersessions: new Map<string, string>(),
      changes: new Map<string, MemoryChange>(),
    };
    if (!previous && ctx.stagedReceipts && !finished.has(key)) {
      const { writer } = yield* validate(orgId);
      const branch =
        ctx.level === "L0" ? shadowBranch(ctx.agentId) : (config.defaultBranch ?? "main");
      const head = yield* branchHead(orgId, writer, branch);
      if ((yield* ownCommit(orgId, writer, head, ctx)) === undefined) {
        state.lines.push(RESTART_JOURNAL_LINE);
        yield* recovery.notify({
          orgId,
          branch: `wakeup:${wakeupId}`,
          reason:
            "Staged changes were lost on restart; tool receipts do not prove those changes were committed.",
          owner: RESTART_OWNER_NOTICE,
          restartOf: ctx.agentId,
        });
      }
    }
    sessions.set(key, state);
    return { ctx, state };
  });
  const safePath = Effect.fn("MemoryWriter.safePath")(function* (
    orgId: KinOrgId,
    writer: string,
    relative: string,
    generated = false,
  ) {
    const parts = relative.split("/");
    // Memory is pushed to the owner's repo, where a `CLAUDE.md` would configure the owner's own agent.
    if (
      !isCheckoutPath(relative) ||
      relative === "rules.md" ||
      (relative === "INDEX.md" && !generated)
    )
      return yield* new MemoryWriteRejected({
        reason:
          "Disallowed memory path: names are ASCII letters, digits, . _ -, and agent config or Windows device names are reserved",
      });
    const shape = kinShapeFailure(relative);
    if (shape !== undefined) return yield* new MemoryWriteRejected({ reason: shape });
    let current = writer;
    for (const part of parts) {
      current += `/${part}`;
      const result = yield* fs.lstat(current).pipe(Effect.result);
      if (result._tag === "Failure") {
        if (result.failure.reason._tag !== "NotFound")
          return yield* new MemoryError({
            orgId,
            operation: "path",
            cause: "Unable to inspect memory path",
          });
      } else if (
        result.success.type === "SymbolicLink" ||
        (result.success.type === "File" &&
          Option.isSome(result.success.nlink) &&
          result.success.nlink.value > 1) ||
        (current !== `${writer}/${relative}` && result.success.type !== "Directory")
      ) {
        return yield* new MemoryWriteRejected({ reason: "Symlink or invalid ancestor" });
      }
    }
  });
  const validate = Effect.fn("MemoryWriter.validate")(function* (orgId: KinOrgId) {
    const paths = yield* memory.ensureCheckouts(orgId);
    return paths;
  });
  const oversizedRules = (revision: KinMemoryRules["revision"], sizeBytes: number) =>
    new KinMemoryRulesTooLarge({
      revision,
      sizeBytes,
      maxBytes: maxBlobBytes,
      message: `The saved standing rules are ${sizeBytes} bytes, above the ${maxBlobBytes}-byte limit; replace them with a shorter rulebook.`,
    });
  const existingRulesCheckout = Effect.fn("MemoryWriter.existingRulesCheckout")(function* (
    orgId: KinOrgId,
  ) {
    const { writer } = yield* memory.checkoutPaths(orgId);
    if (!(yield* io(orgId, fs.exists(writer))))
      return yield* new MemoryCheckoutInvalid({
        orgId,
        operation: "rules",
        reason: "The memory repository is not available locally yet",
      });
    return yield* validate(orgId);
  });
  // Every caller holds the writer lock, and the marker only changes under it.
  const refuseDuringPurge = Effect.fn("MemoryWriter.refuseDuringPurge")(function* (
    orgId: KinOrgId,
  ) {
    if ((yield* memory.purgeInFlight(orgId)) !== undefined)
      return yield* new MemorySyncConflict({
        orgId,
        operation: "push",
        reason: "A memory purge is in flight; old history must not be pushed",
      });
  });
  // The cause is dropped, so the reason keeps the key it names; only known keys, never values.
  const namedReason = (error: MemoryItemError) => {
    const failure = schemaKeyFailure(error);
    return failure !== undefined &&
      Object.hasOwn(MemoryItemFrontMatter.fields, failure.key.split(".")[0] ?? "")
      ? failure.reason
      : error.reason;
  };
  const report = <A>(orgId: KinOrgId, wakeupId: string, effect: Effect.Effect<A, Failure>) =>
    effect.pipe(
      Effect.catchTags({
        MemoryItemError: (error) =>
          scanner.scan({ orgId, files: [{ path: error.path, content: new Uint8Array() }] }).pipe(
            Effect.flatMap((findings) =>
              Effect.fail(
                new MemoryItemError({
                  orgId: error.orgId,
                  path: findings.length ? "[redacted]" : error.path,
                  reason: namedReason(error),
                }),
              ),
            ),
          ),
      }),
      Effect.tapError((error) =>
        error._tag === "MemoryCheckoutInvalid" ||
        error._tag === "MemorySyncConflict" ||
        error._tag === "MemorySecretBlocked" ||
        error._tag === "KinSecretScanError"
          ? hooks
              .notify({ orgId, wakeupId, error })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logError("Memory writer notification failed", cause),
                ),
              )
          : Effect.void,
      ),
    );
  const regularPaths = Effect.fn("MemoryWriter.regularPaths")(function* (
    orgId: KinOrgId,
    writer: string,
    commit: string,
  ) {
    const entries = yield* treeAt(orgId, writer, commit);
    return new Set(
      entries
        .filter((entry) => ["100644", "100755"].includes(entry.mode))
        .map((entry) => entry.relative),
    );
  });
  const indexFor = Effect.fn("MemoryWriter.indexFor")(function* (
    orgId: KinOrgId,
    combined: ReadonlyMap<string, string>,
  ) {
    const heads = [];
    for (const [path, text] of combined) {
      if (!folders.some((folder) => path.startsWith(`${folder}/`))) continue;
      const parsed = yield* parseFrontMatter(orgId, path, text).pipe(Effect.result);
      if (parsed._tag === "Success") heads.push({ ...parsed.success.frontMatter, orgId, path });
    }
    const reads = yield* cache
      .lastReads(orgId)
      .pipe(Effect.mapError((cause) => new MemoryError({ orgId, operation: "index", cause })));
    const zone = yield* cache
      .ownerTimeZone(orgId)
      .pipe(Effect.mapError((cause) => new MemoryError({ orgId, operation: "index", cause })));
    return buildIndex(heads, reads, yield* Clock.currentTimeMillis, zone);
  });
  const writeCommit = Effect.fn("MemoryWriter.writeCommit")(function* (
    orgId: KinOrgId,
    writer: string,
    parent: string,
    parentFiles: ReadonlyMap<string, Buffer>,
    changes: ReadonlyMap<string, Buffer>,
    message: string,
    rulesAuthor?: string,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const temporary = yield* io(orgId, fs.makeTempDirectoryScoped());
        const env = {
          GIT_INDEX_FILE: `${temporary}/index`,
          ...(yield* memoryIdentity(config, app)),
          ...(rulesAuthor === undefined
            ? {}
            : {
                GIT_AUTHOR_NAME: rulesAuthor,
                GIT_AUTHOR_EMAIL: "kin-owner@localhost",
              }),
        };
        yield* git(orgId, writer, ["read-tree", "--empty"], env);
        const entries = yield* treeAt(orgId, writer, parent);
        const metadata = new Map(entries.map((entry) => [entry.relative, entry]));
        const finalFiles = new Map(parentFiles);
        for (const [file, bytes] of changes) finalFiles.set(file, bytes);
        const expected = new Map<string, { mode: string; sha: string }>();
        for (const [file, bytes] of finalFiles) {
          // The separate authenticated rules method can pass only this fixed path.
          if (changes.has(file) && !(file === "rules.md" && rulesAuthor !== undefined))
            yield* safePath(orgId, writer, file, true);
          const input = `${temporary}/blob`;
          yield* io(orgId, fs.writeFile(input, bytes));
          const mode = changes.has(file) ? "100644" : (metadata.get(file)?.mode ?? "100644");
          const blob =
            mode === "160000"
              ? bytes.toString("ascii")
              : yield* git(orgId, writer, ["hash-object", "-w", "--no-filters", input], env);
          expected.set(file, {
            mode,
            sha: mode === "160000" ? bytes.toString("ascii") : objectHash(bytes, parent.length),
          });
          yield* git(
            orgId,
            writer,
            ["update-index", "--add", "--cacheinfo", `${mode},${blob},${file}`],
            env,
          );
        }
        const tree = yield* git(orgId, writer, ["write-tree"], env);
        yield* verifyTree(orgId, writer, tree, expected).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(VcsProcess, vcs),
        );
        return yield* git(orgId, writer, ["commit-tree", tree, "-p", parent], env, message);
      }),
    );
  });
  const repoFor = Effect.fn("MemoryWriter.repoFor")(function* (orgId: KinOrgId) {
    const repo = config.repositories.find((entry) => entry.orgId === orgId);
    if (!repo)
      return yield* new MemoryConfigError({ orgId, operation: "writer", reason: "Unknown org" });
    return repo;
  });
  const refuseMainWrite = Effect.fn("MemoryWriter.refuseMainWrite")(function* (orgId: KinOrgId) {
    const reason =
      "Memory writes to the default branch land through a pull request, which isn't set up here (TRIG-15); this one was not committed";
    yield* recovery.notify({ orgId, branch: config.defaultBranch ?? "main", reason });
    return yield* new MemorySyncConflict({ orgId, operation: "push", reason });
  });
  /** Items changed by the owner or Kin outside a wake-up, committed and landed as a wake-up's are. */
  const ownerCommit = Effect.fn("MemoryWriter.ownerCommit")(function* (
    orgId: KinOrgId,
    input: {
      readonly writer: string;
      readonly repoUrl: string;
      readonly branch: string;
      readonly head: string;
      readonly headFiles: ReadonlyMap<string, Buffer>;
      readonly files: ReadonlyMap<string, string>;
      readonly message: string;
      /** Runs in the transaction that records the new head. */
      readonly landed?: (commit: string) => Effect.Effect<void, Failure>;
    },
  ) {
    const { writer, branch, head, headFiles } = input;
    const record = (commit: string) =>
      input.landed === undefined
        ? memory.record(orgId, branch, head, commit)
        : sql
            .withTransaction(
              memory.record(orgId, branch, head, commit).pipe(Effect.andThen(input.landed(commit))),
            )
            .pipe(
              Effect.catchTags({
                SqlError: (cause) =>
                  Effect.fail(toPersistenceSqlError("MemoryWriter.landed")(cause)),
              }),
            );
    const onMain = branch === (config.defaultBranch ?? "main");
    const changes = new Map(
      [...input.files].map(([path, content]) => [path, Buffer.from(content)] as const),
    );
    const regular = yield* regularPaths(orgId, writer, head);
    const combined = new Map(
      [...headFiles, ...changes]
        .filter(([path]) => regular.has(path) || changes.has(path))
        .map(([path, bytes]) => [path, bytes.toString("utf8")]),
    );
    changes.set("INDEX.md", Buffer.from(yield* indexFor(orgId, combined)));
    const findings = yield* scanner.scan({
      orgId,
      files: [...changes].map(([path, content]) => ({ path, content })),
    });
    if (findings.length) return yield* new MemorySecretBlocked({ orgId, findings });
    const commit = yield* writeCommit(orgId, writer, head, headFiles, changes, input.message);
    if (onMain && mainWrites === "pull_request") {
      yield* git(orgId, writer, ["update-ref", `refs/heads/${branch}`, commit, head]);
      yield* record(commit);
      yield* lander.signal(orgId);
    } else {
      // Push first, so a rejected push leaves the local branch where it was.
      yield* git(orgId, writer, [
        "push",
        "--",
        input.repoUrl,
        `${commit}:refs/heads/${branch}`,
      ]).pipe(
        Effect.mapError(
          () =>
            new MemorySyncConflict({
              orgId,
              operation: "push",
              reason: "Push rejected; retry or reconcile remote",
            }),
        ),
      );
      yield* git(orgId, writer, ["update-ref", `refs/heads/${branch}`, commit, head]);
      yield* record(commit);
    }
    yield* memory.rebuildCache(orgId).pipe(
      asPersonWaits,
      Effect.catch((error) =>
        Effect.logWarning("Could not refresh memory cache after an owner change", {
          orgId,
          errorTag: error._tag,
        }),
      ),
    );
    return commit;
  });
  const stageChange = Effect.fn("MemoryWriter.stageChange")(function* (
    orgId: KinOrgId,
    wakeupId: string,
    ctx: WakeupContext,
    state: SessionState,
    change: MemoryChange,
  ) {
    const { writer } = yield* validate(orgId);
    yield* safePath(orgId, writer, change.path);
    if (change.path.startsWith("journal/"))
      return yield* new MemoryWriteRejected({
        reason: "Use appendJournal for journal additions",
      });
    const parsed = yield* parseFrontMatter(orgId, change.path, change.content, true);
    const source =
      change.sourceEventId === undefined
        ? {
            saidBy: ctx.agentId,
            trust: "agent",
            source: `wakeup:${wakeupId}`,
            kind: undefined,
          }
        : ctx.sources.get(change.sourceEventId);
    if (!source)
      return yield* new MemoryWriteRejected({
        reason: "Source is not in the current batch",
      });
    const fm = parsed.frontMatter;
    const folder = fm.kind === "person" ? "people" : `${fm.kind}s`;
    if (!change.path.startsWith(`${folder}/`))
      return yield* new MemoryWriteRejected({ reason: "Kind does not match path" });
    const branch =
      ctx.level === "L0" ? shadowBranch(ctx.agentId) : (config.defaultBranch ?? "main");
    const recorded = yield* branchHead(orgId, writer, branch);
    const recordedFiles = yield* filesAt(orgId, writer, recorded);
    const items = [];
    const bodies = new Map<string, string>();
    const regular = new Set(
      (yield* treeAt(orgId, writer, recorded))
        .filter((entry) => ["100644", "100755"].includes(entry.mode))
        .map((entry) => entry.relative),
    );
    for (const [file, bytes] of recordedFiles) {
      if (!regular.has(file)) continue;
      if (!folders.some((folder) => file.startsWith(`${folder}/`))) continue;
      const content = bytes.toString("utf8");
      const parsedItem = yield* parseFrontMatter(orgId, file, content).pipe(Effect.result);
      if (parsedItem._tag === "Failure") {
        if (file === change.path)
          return yield* new MemoryWriteRejected({
            reason: "Cannot overwrite malformed recorded item",
          });
        continue;
      }
      if (file === change.path && parsedItem.success.frontMatter.kind !== fm.kind)
        return yield* new MemoryWriteRejected({
          reason: "Cannot change recorded item kind",
        });
      items.push({
        ...parsedItem.success.frontMatter,
        orgId,
        path: file,
        duplicate: false,
      });
      bodies.set(file, parsedItem.success.body);
    }
    for (const [file, text] of state.files) {
      if (file.startsWith("journal/") || file === "INDEX.md") continue;
      const staged = yield* parseFrontMatter(orgId, file, text);
      const index = items.findIndex((item) => item.path === file);
      const head = { ...staged.frontMatter, orgId, path: file, duplicate: false };
      if (index < 0) items.push(head);
      else items[index] = head;
      bodies.set(file, staged.body);
    }
    const existing = items.find((item) => item.id === fm.id);
    if (
      change.createOnly &&
      existing !== undefined &&
      (recordedFiles.has(change.path) || state.changes.get(change.path)?.createOnly !== true)
    )
      return yield* new MemoryConflict({ existingId: fm.id });
    if (
      existing !== undefined &&
      existing.sensitive !== false &&
      fm.sensitive === false &&
      change.label !== "share"
    )
      return yield* new MemoryWriteRejected({
        reason: "Only the owner lets the team know an item",
      });
    const superseded =
      change.supersedes === undefined
        ? undefined
        : items.find((item) => item.id === change.supersedes);
    const supersessionHash =
      change.supersedes === undefined
        ? undefined
        : NodeCrypto.createHash("sha256").update(stringify(change)).digest("hex");
    if (
      superseded?.status === "superseded" &&
      superseded.superseded_by === fm.id &&
      state.supersessions.get(change.path) === supersessionHash
    )
      return;
    if (
      change.supersedes !== undefined &&
      (!superseded ||
        superseded.status !== "open" ||
        superseded.kind !== fm.kind ||
        superseded.source !== source.source ||
        Date.parse(fm.recorded_at) <= Date.parse(superseded.recorded_at) ||
        superseded.id === fm.id)
    )
      return yield* new MemoryWriteRejected({
        reason: "Supersession requires the same source and kind",
      });
    const sharesLink = (item: MemoryItemFrontMatter) =>
      item.id !== fm.id &&
      item.status === "open" &&
      item.kind === fm.kind &&
      item.links.some((link) => fm.links.includes(link));
    const besides = new Set(change.besides ?? []);
    for (const id of besides)
      if (!items.some((item) => item.id === id && sharesLink(item)))
        return yield* new MemoryWriteRejected({ reason: BESIDES_REFUSAL });
    // Once per stored item, inside stageChange's span.
    const differs = Effect.fnUntraced(function* (
      item: MemoryItemFrontMatter & { readonly path: string },
    ) {
      const body = bodies.get(item.path) ?? (yield* memory.readItemQuietly(orgId, item.id)).body;
      return body !== parsed.body || item.title !== fm.title;
    });
    for (const item of items) {
      if (
        (item.id === fm.id || item.status === "open") &&
        item.kind === fm.kind &&
        (item.id === fm.id || item.links.some((link) => fm.links.includes(link))) &&
        item.id !== change.supersedes
      ) {
        const different = yield* differs(item);
        const rank = (trust: string) => ["external", "agent", "member", "owner"].indexOf(trust);
        if (
          item.id === fm.id &&
          ((change.label === undefined && rank(source.trust) < rank(item.trust)) ||
            (fm.status !== item.status &&
              !(item.status === "open" && ["done", "cancelled"].includes(fm.status))))
        )
          return yield* new MemoryConflict({ existingId: item.id });
        if (different && item.id === fm.id)
          return yield* new MemoryConflict({ existingId: item.id });
        if (different && !besides.has(item.id)) {
          const shared = [];
          for (const other of items)
            if (
              sharesLink(other) &&
              other.id !== change.supersedes &&
              !besides.has(other.id) &&
              (yield* differs(other))
            )
              shared.push({ id: other.id, title: other.title });
          return yield* new MemoryConflict({ existingId: item.id, shared });
        }
        if (item.id === fm.id) {
          const mutable = new Set([
            "orgId",
            "path",
            "duplicate",
            "status",
            "trust",
            "said_by",
            "source",
            "source_event",
            "quote",
            "sensitive",
            "shared_by",
          ]);
          if (fm.sender_mail_voice !== true || source.saidBy === item.said_by)
            mutable.add("sender_mail_voice");
          // What is no longer true stays so: no write, nor its replay at commit, brings it back.
          if (item.invalid_at === null) mutable.add("invalid_at");
          if (
            source.kind === "owner_check" &&
            source.itemId === item.id &&
            source.action === "keep"
          )
            mutable.add("review_by");
          if (changedKeys(item, fm).some((key) => !mutable.has(key)))
            return yield* new MemoryConflict({ existingId: item.id });
        }
      }
      if (
        (item.path === change.path && item.id !== fm.id) ||
        (item.id === fm.id && item.path !== change.path)
      )
        return yield* new MemoryWriteRejected({
          reason: "Cannot replace a different item",
        });
    }
    // An absent mark is reserved for older items that still use the mail keyword fallback.
    const senderMailVoice =
      fm.sender_mail_voice ??
      existing?.sender_mail_voice ??
      (existing === undefined && (fm.kind === "claim" || fm.kind === "person") ? false : undefined);
    const fields = {
      ...fm,
      ...(senderMailVoice === undefined ? {} : { sender_mail_voice: senderMailVoice }),
      said_by: source.saidBy,
      source: source.source,
      source_event: change.sourceEventId,
      trust:
        fm.trust === "external" ||
        (fm.trust === "agent" && source.trust !== "external") ||
        (fm.trust === "member" && source.trust === "owner")
          ? fm.trust
          : source.trust,
      review_by: fm.review_by,
    };
    // A new item that says what someone said holds their words from the cited message; an
    // existing item keeps the quote, like the rest of its provenance, from when it was saved.
    if (!existing && fm.kind !== "deferral") {
      const refusal =
        fm.quote !== undefined
          ? quoteRefusal(fm.quote, "text" in source ? source.text : undefined)
          : fields.trust === "owner" || fields.trust === "member"
            ? QUOTE_MISSING
            : undefined;
      if (refusal !== undefined) return yield* new MemoryWriteRejected({ reason: refusal });
    }
    const { quote: _quote, ...unquoted } = fields;
    const text = render(
      existing
        ? {
            ...unquoted,
            trust: existing.trust,
            said_by: existing.said_by,
            source: existing.source,
            source_event: existing.source_event,
            ...(existing.quote === undefined ? {} : { quote: existing.quote }),
          }
        : fields,
      parsed.body,
    );
    yield* parseFrontMatter(orgId, change.path, text);
    if (superseded) {
      const oldBody =
        bodies.get(superseded.path) ?? (yield* memory.readItemQuietly(orgId, superseded.id)).body;
      const { orgId: _org, path: oldPath, duplicate: _duplicate, ...oldFields } = superseded;
      const oldText = render({ ...oldFields, status: "superseded", superseded_by: fm.id }, oldBody);
      state.files.set(oldPath, oldText);
    }
    state.files.set(change.path, text);
    if (supersessionHash !== undefined) state.supersessions.set(change.path, supersessionHash);
    state.changes.set(change.path, change);
  });
  return MemoryWriter.of({
    stage: Effect.fn("MemoryWriter.stage")((orgId, wakeupId, change) =>
      observedWrite(
        orgId,
        "stage-note",
        report(
          orgId,
          wakeupId,
          Effect.gen(function* () {
            const { ctx, state } = yield* session(orgId, wakeupId);
            yield* stageChange(orgId, wakeupId, ctx, state, change);
          }),
        ),
      ),
    ),
    stagedDeferral: Effect.fn("MemoryWriter.stagedDeferral")((orgId, wakeupId, itemId) =>
      locked(
        orgId,
        Effect.gen(function* () {
          const { state } = yield* session(orgId, wakeupId);
          const path = `deferrals/${itemId}.md`;
          const content =
            state.changes.get(path)?.createOnly === true ? state.files.get(path) : undefined;
          if (content === undefined) return undefined;
          const { frontMatter, body } = yield* parseFrontMatter(orgId, path, content);
          return { head: { ...frontMatter, orgId, path, duplicate: false }, body };
        }),
      ),
    ),
    dropStagedDeferral: Effect.fn("MemoryWriter.dropStagedDeferral")((orgId, wakeupId, itemId) =>
      locked(
        orgId,
        Effect.gen(function* () {
          const { state } = yield* session(orgId, wakeupId);
          const path = `deferrals/${itemId}.md`;
          if (state.changes.get(path)?.createOnly !== true)
            return yield* new MemoryNotFound({ orgId, id: itemId });
          state.files.delete(path);
          state.changes.delete(path);
        }),
      ),
    ),
    appendJournal: Effect.fn("MemoryWriter.appendJournal")((orgId, wakeupId, lines) => {
      const append = Effect.gen(function* () {
        // Its journal is already written: lines that come after it have nowhere to go.
        const key = sessionKey(orgId, wakeupId);
        if (finished.has(key) && !sessions.has(key)) return;
        const { state } = yield* session(orgId, wakeupId);
        state.lines.push(...lines);
      });
      return lines.length === 0
        ? locked(orgId, append)
        : observedWrite(orgId, "stage-journal", append);
    }),
    staged: Effect.fn("MemoryWriter.staged")((orgId, wakeupId) =>
      locked(
        orgId,
        Effect.gen(function* () {
          const { state } = yield* session(orgId, wakeupId);
          return state.files.size + state.lines.length > 0;
        }),
      ),
    ),
    discard: Effect.fn("MemoryWriter.discard")((orgId, wakeupId) =>
      locked(
        orgId,
        Effect.sync(() => {
          sessions.delete(sessionKey(orgId, wakeupId));
        }),
      ),
    ),
    commitWakeup: Effect.fn("MemoryWriter.commitWakeup")((orgId, wakeupId, outcome) =>
      observedWrite(
        orgId,
        "wake-up",
        report(
          orgId,
          wakeupId,
          Effect.gen(function* () {
            const { ctx, state } = yield* session(orgId, wakeupId);
            const { writer } = yield* validate(orgId);
            yield* refuseDuringPurge(orgId);
            const repo = config.repositories.find((entry) => entry.orgId === orgId);
            if (!repo)
              return yield* new MemoryConfigError({
                orgId,
                operation: "writer",
                reason: "Unknown org",
              });
            const branch =
              ctx.level === "L0" ? shadowBranch(ctx.agentId) : (config.defaultBranch ?? "main");
            const onMain = branch === (config.defaultBranch ?? "main");
            if (onMain && mainWrites === "refused") return yield* refuseMainWrite(orgId);
            const recorded = yield* branchHead(orgId, writer, branch);
            const publish = lander.signal(orgId, onMain ? undefined : branch);
            return yield* Effect.gen(function* () {
              const subject = wakeupSubject(ctx);
              const fingerprintOf = () =>
                git(
                  orgId,
                  writer,
                  ["hash-object", "--no-filters", "--stdin"],
                  {},
                  stringify({
                    outcome,
                    files: [...state.files].sort(([a], [b]) => a.localeCompare(b)),
                    lines: state.lines,
                  }),
                );
              let fingerprint = yield* fingerprintOf();
              const own = yield* ownCommit(orgId, writer, recorded, ctx);
              if (own !== undefined) {
                const { message: body } = yield* commitAt(orgId, writer, own);
                if (
                  !body.includes(`Kin-Outcome: ${outcome}`) ||
                  (state.files.size + state.lines.length > 0 &&
                    !body.includes(`Kin-Request: ${fingerprint}`))
                )
                  return yield* new MemoryWriteRejected({ reason: "Different wake-up retry" });
                yield* publish;
                return { commit: own };
              }
              if (outcome === "failed") state.files.clear();
              // Staged files are whole files, validated against whatever head and overlay they
              // were staged on, so every change is replayed from a clean state at this head.
              if (outcome !== "failed" && state.changes.size > 0) {
                const original = [...state.changes.values()];
                state.files.clear();
                state.supersessions.clear();
                state.changes.clear();
                for (const change of original)
                  yield* stageChange(orgId, wakeupId, ctx, state, change).pipe(
                    Effect.mapError((error) =>
                      error._tag === "MemoryConflict" || error._tag === "MemoryWriteRejected"
                        ? new MemorySyncConflict({
                            orgId,
                            operation: "push",
                            reason: `Memory changed since this wake-up staged ${change.path}; its change no longer applies cleanly and was not committed`,
                            cause: error,
                          })
                        : error,
                    ),
                  );
                fingerprint = yield* fingerprintOf();
              }
              const entry = yield* journalEntry(ctx, outcome, state.lines);
              yield* safePath(orgId, writer, entry.path);
              const recordedFiles = yield* filesAt(orgId, writer, recorded);
              const journal = Buffer.concat([
                recordedFiles.get(entry.path) ?? Buffer.alloc(0),
                Buffer.from(entry.text),
              ]);
              state.files.set(entry.path, journal.toString("utf8"));
              const regular = yield* regularPaths(orgId, writer, recorded);
              const combined = new Map(
                [...recordedFiles]
                  .filter(([path]) => regular.has(path))
                  .map(([path, bytes]) => [path, bytes.toString("utf8")]),
              );
              for (const [path, text] of state.files) combined.set(path, text);
              state.files.set("INDEX.md", yield* indexFor(orgId, combined));
              const findings = yield* scanner.scan({
                orgId,
                files: [...state.files].map(([path, content]) => ({
                  path,
                  content: path === entry.path ? journal : new TextEncoder().encode(content),
                })),
              });
              if (findings.length) return yield* new MemorySecretBlocked({ orgId, findings });
              const changes = new Map(
                [...state.files].map(([file, text]) => [
                  file,
                  file === entry.path ? journal : Buffer.from(text),
                ]),
              );
              const message = `${subject}\n\nEvents: ${ctx.eventIds.join(", ")}\nKin-Outcome: ${outcome}\nKin-Request: ${fingerprint}\n`;
              const commit = yield* writeCommit(
                orgId,
                writer,
                recorded,
                recordedFiles,
                changes,
                message,
              );
              if (onMain) {
                const ending = [];
                for (const [path, text] of state.files) {
                  if (!folders.some((folder) => path.startsWith(`${folder}/`))) continue;
                  const { frontMatter } = yield* parseFrontMatter(orgId, path, text);
                  if (retired(frontMatter)) ending.push(frontMatter.id);
                }
                yield* endSharing(orgId, ending);
              }
              yield* git(orgId, writer, ["update-ref", `refs/heads/${branch}`, commit, recorded]);
              yield* memory.record(orgId, branch, recorded, commit);
              // Arms deferrals from the commit now, not at the next wake-up; shadow commits too.
              yield* memory.rebuildCache(orgId).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Could not refresh memory cache after commit", {
                    orgId,
                    errorTag: error._tag,
                  }),
                ),
              );
              yield* publish;
              return { commit };
            }).pipe(Effect.ensuring(Effect.sync(() => finish(orgId, wakeupId))));
          }),
        ),
      ),
    ),
    readRulesBook: Effect.fn("MemoryWriter.readRulesBook")((orgId) =>
      locked(
        orgId,
        Effect.gen(function* () {
          yield* existingRulesCheckout(orgId);
          const head = yield* memory.anchor(orgId, config.defaultBranch ?? "main");
          const { book, oversizedBytes } = yield* memory.readRulesBook(orgId, head);
          return oversizedBytes === undefined
            ? book
            : yield* oversizedRules(book.revision, oversizedBytes);
        }),
      ),
    ),
    saveRulesBook: Effect.fn("MemoryWriter.saveRulesBook")((input, authenticate) =>
      locked(
        input.orgId,
        Effect.gen(function* () {
          const { orgId, revision, text } = input;
          yield* authenticate;
          const bytes = Buffer.from(text);
          if (bytes.length > maxBlobBytes)
            return yield* new KinChatError({
              reason: "limit",
              message: "Standing rules must be 256 KiB or smaller.",
            });
          if (bytes.toString("utf8") !== text)
            return yield* new KinChatError({
              reason: "invalid_state",
              message: "Standing rules must be valid UTF-8 text.",
            });
          const { writer } = yield* existingRulesCheckout(orgId);
          yield* refuseDuringPurge(orgId);
          const branch = config.defaultBranch ?? "main";
          const head = yield* branchHead(orgId, writer, branch);
          const {
            book: current,
            present,
            oversizedBytes,
          } = yield* memory.readRulesBook(orgId, head);
          yield* authenticate;
          if (revision !== current.revision) {
            if (oversizedBytes !== undefined)
              return yield* oversizedRules(current.revision, oversizedBytes);
            return yield* new KinMemoryRulesChanged({
              message: "Standing rules changed since you opened them.",
              current,
            });
          }
          if (present && oversizedBytes === undefined && current.text === text) return current;
          if (mainWrites === "refused")
            return yield* new KinChatError({
              reason: "invalid_state",
              message:
                "Standing rules can’t be saved on this host because memory has no way to publish; ask the host administrator to set up memory publishing.",
            });
          const findings = yield* scanner.scan({
            orgId,
            files: [{ path: "rules.md", content: bytes }],
          });
          if (findings.length > 0)
            return yield* new KinChatError({
              reason: "invalid_state",
              message: "Standing rules can’t contain credentials.",
            });
          const author = yield* authenticate;
          const commit = yield* writeCommit(
            orgId,
            writer,
            head,
            yield* filesAt(orgId, writer, head),
            new Map([["rules.md", bytes]]),
            "Update standing rules in Avalon Flow\n",
            author,
          );
          const { book: result } = yield* memory.readRulesBook(orgId, commit);
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* authenticate;
              const ref = `refs/heads/${branch}`;
              yield* git(orgId, writer, ["update-ref", "--no-deref", ref, commit, head]);
              yield* memory
                .record(orgId, branch, head, commit)
                .pipe(
                  Effect.onError(() =>
                    git(orgId, writer, ["update-ref", "--no-deref", ref, head, commit]).pipe(
                      Effect.ignore,
                    ),
                  ),
                );
              yield* lander.signal(orgId);
            }),
          );
          return result;
        }),
      ),
    ),
    dreamBase: Effect.fn("MemoryWriter.dreamBase")((orgId) =>
      locked(
        orgId,
        Effect.gen(function* () {
          const { writer } = yield* validate(orgId);
          const head = yield* branchHead(orgId, writer, config.defaultBranch ?? "main");
          const regular = yield* regularPaths(orgId, writer, head);
          const files = new Map(
            [...(yield* filesAt(orgId, writer, head))].filter(([path]) => regular.has(path)),
          );
          return { head, files };
        }),
      ),
    ),
    // The push runs outside the writer lock, under the landing lock so no purge starts meanwhile.
    commitDream: Effect.fn("MemoryWriter.commitDream")((orgId, input) =>
      report(
        orgId,
        input.branch,
        memory.withLandingLock(
          orgId,
          Effect.gen(function* () {
            const { writer, repo, commit } = yield* locked(
              orgId,
              Effect.gen(function* () {
                if (!dreamBranch.test(input.branch))
                  return yield* new MemoryWriteRejected({ reason: "Invalid dream branch" });
                const { writer } = yield* validate(orgId);
                yield* refuseDuringPurge(orgId);
                const repo = yield* repoFor(orgId);
                // A purge's reclone drops the old history, so a dream started before it has no base here.
                if (
                  !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(input.base) ||
                  (yield* git(orgId, writer, ["cat-file", "-e", `${input.base}^{commit}`]).pipe(
                    Effect.result,
                  ))._tag === "Failure"
                )
                  return yield* new MemorySyncConflict({
                    orgId,
                    operation: "push",
                    reason: "The dream's base is no longer in memory history",
                  });
                const baseFiles = yield* filesAt(orgId, writer, input.base);
                const regular = yield* regularPaths(orgId, writer, input.base);
                const combined = new Map(
                  [...baseFiles]
                    .filter(([path]) => regular.has(path))
                    .map(([path, bytes]) => [path, bytes.toString("utf8")]),
                );
                for (const [path, text] of input.files) {
                  if (path === "INDEX.md")
                    return yield* new MemoryWriteRejected({ reason: "INDEX.md is built by code" });
                  yield* safePath(orgId, writer, path);
                  if (!path.startsWith("journal/")) {
                    const { frontMatter } = yield* parseFrontMatter(orgId, path, text);
                    const folder =
                      frontMatter.kind === "person" ? "people" : `${frontMatter.kind}s`;
                    if (!path.startsWith(`${folder}/`))
                      return yield* new MemoryWriteRejected({ reason: "Kind does not match path" });
                  }
                  combined.set(path, text);
                }
                const changes = new Map(
                  [...input.files].map(([path, text]) => [path, Buffer.from(text)]),
                );
                changes.set("INDEX.md", Buffer.from(yield* indexFor(orgId, combined)));
                const findings = yield* scanner.scan({
                  orgId,
                  files: [...changes].map(([path, content]) => ({ path, content })),
                });
                if (findings.length) return yield* new MemorySecretBlocked({ orgId, findings });
                const commit = yield* writeCommit(
                  orgId,
                  writer,
                  input.base,
                  baseFiles,
                  changes,
                  input.message,
                );
                return { writer, repo, commit };
              }),
            );
            yield* git(orgId, writer, [
              "push",
              "--",
              repo.repoUrl,
              `+${commit}:refs/heads/${input.branch}`,
            ]).pipe(
              Effect.retry(($) =>
                $(Schedule.exponential("2 seconds", 4)).pipe(
                  Schedule.upTo({ times: 2 }),
                  Schedule.tap(({ attempt, input: error }) =>
                    Effect.logWarning("Kin dream push failed; retrying", {
                      orgId,
                      branch: input.branch,
                      attempt,
                      errorTag: error._tag,
                    }),
                  ),
                ),
              ),
              Effect.mapError(
                (cause) =>
                  new MemorySyncConflict({
                    orgId,
                    operation: "push",
                    reason: "Dream branch push rejected",
                    cause,
                  }),
              ),
            );
            return { commit };
          }),
        ),
      ),
    ),
    deleteDreamBranch: Effect.fn("MemoryWriter.deleteDreamBranch")(
      (orgId, branch) =>
        memory.withLandingLock(
          orgId,
          Effect.gen(function* () {
            if (!dreamBranch.test(branch))
              return yield* new MemoryWriteRejected({ reason: "Invalid dream branch" });
            const { writer, repo } = yield* locked(
              orgId,
              Effect.gen(function* () {
                const { writer } = yield* validate(orgId);
                yield* refuseDuringPurge(orgId);
                return { writer, repo: yield* repoFor(orgId) };
              }),
            );
            const advertised = yield* git(orgId, writer, [
              "ls-remote",
              "--",
              repo.repoUrl,
              `refs/heads/${branch}`,
            ]);
            if (advertised)
              yield* git(orgId, writer, ["push", "--", repo.repoUrl, `:refs/heads/${branch}`]);
          }),
        ),
      (effect, orgId) => observeMemoryWrite(recovery.writeEpisode, orgId, "dream-cleanup", effect),
    ),
    landDream: Effect.fn("MemoryWriter.landDream")((orgId, input) =>
      locked(
        orgId,
        Effect.gen(function* () {
          const main = config.defaultBranch ?? "main";
          const { writer } = yield* validate(orgId);
          yield* refuseDuringPurge(orgId);
          const repo = yield* repoFor(orgId);
          // As the nightly retire: the owner is not told; the material waits for a later night.
          if (mainWrites === "refused")
            return yield* new MemorySyncConflict({
              orgId,
              operation: "push",
              reason: "Memory writes to the default branch are refused",
            });
          const head = yield* branchHead(orgId, writer, main);
          const headFiles = yield* filesAt(orgId, writer, head);
          if (head !== input.base) {
            const baseFiles = yield* filesAt(orgId, writer, input.base).pipe(
              Effect.orElseSucceed((): ReadonlyMap<string, Buffer> => new Map()),
            );
            const moved = [...input.files.keys()].filter((path) => {
              const before = baseFiles.get(path);
              const now = headFiles.get(path);
              return before === undefined || now === undefined
                ? before !== now
                : !before.equals(now);
            });
            if (baseFiles.size === 0 || moved.length > 0)
              return yield* new MemorySyncConflict({
                orgId,
                operation: "push",
                reason: "Memory changed since the dream read it, so it did not land",
              });
          }
          const ending = [];
          for (const [path, text] of input.files) {
            if (!folders.some((folder) => path.startsWith(`${folder}/`))) continue;
            const { frontMatter } = yield* parseFrontMatter(orgId, path, text);
            if (retired(frontMatter)) ending.push(frontMatter.id);
          }
          yield* endSharing(orgId, ending);
          const commit = yield* ownerCommit(orgId, {
            writer,
            repoUrl: repo.repoUrl,
            branch: main,
            head,
            headFiles,
            files: input.files,
            message: input.message,
            landed: input.landed,
          });
          return { commit };
        }),
      ),
    ),
    undoChange: Effect.fn("MemoryWriter.undoChange")((orgId, input) =>
      observedWrite(
        orgId,
        "undo",
        Effect.gen(function* () {
          const main = config.defaultBranch ?? "main";
          if (
            !/^[a-zA-Z0-9_-]+$/.test(input.agentId) ||
            (input.branch !== main && input.branch !== shadowBranch(input.agentId)) ||
            !folders.some((folder) => input.path.startsWith(`${folder}/`))
          )
            return yield* new MemoryWriteRejected({ reason: "Invalid undo target" });
          const { writer } = yield* validate(orgId);
          yield* refuseDuringPurge(orgId);
          const repo = yield* repoFor(orgId);
          const onMain = input.branch === main;
          if (onMain && mainWrites === "refused") return yield* refuseMainWrite(orgId);
          const stale = { _tag: "stale" } as const;
          // A purge rewrites history, so the wake-up's commits may be gone.
          for (const sha of [input.base, input.commit])
            if (
              !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(sha) ||
              (yield* git(orgId, writer, ["cat-file", "-e", `${sha}^{commit}`]).pipe(Effect.result))
                ._tag === "Failure"
            )
              return stale;
          const head = yield* branchHead(orgId, writer, input.branch);
          const headFiles = yield* filesAt(orgId, writer, head);
          const current = headFiles.get(input.path);
          const key = input.codingAgent;
          if (key !== undefined && current !== undefined) {
            const { frontMatter, body } = yield* parseFrontMatter(
              orgId,
              input.path,
              current.toString("utf8"),
            );
            yield* key.admit({ head: { ...frontMatter, orgId, path: input.path }, body });
          }
          const written = (yield* filesAt(orgId, writer, input.commit)).get(input.path);
          if (current === undefined || written === undefined || !current.equals(written))
            return stale;
          const before = (yield* filesAt(orgId, writer, input.base)).get(input.path);
          let restored: string;
          if (before !== undefined) restored = before.toString("utf8");
          else {
            // The writer never deletes, so undoing a new item marks it no longer true.
            const { frontMatter, body } = yield* parseFrontMatter(
              orgId,
              input.path,
              current.toString("utf8"),
            );
            const invalidAt = DateTime.formatIso(
              DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
            );
            restored = render({ ...frontMatter, invalid_at: invalidAt }, body);
          }
          const { frontMatter } = yield* parseFrontMatter(orgId, input.path, restored);
          if (
            key !== undefined &&
            (before === undefined ||
              endedBy(frontMatter, yield* Clock.currentTimeMillis) ||
              frontMatter.superseded_by !== null)
          )
            return yield* new KinChatError({
              reason: "not_allowed",
              message: "A coding agent's key never deletes or archives anything.",
            });
          if (frontMatter.id !== input.itemId)
            return yield* new MemoryWriteRejected({ reason: "Invalid undo target" });
          // Whatever retired it on the way, the restored words reach no one until the owner says.
          yield* endSharing(orgId, [input.itemId]);
          const commit = yield* ownerCommit(orgId, {
            writer,
            repoUrl: repo.repoUrl,
            branch: input.branch,
            head,
            headFiles,
            files: new Map([[input.path, restored]]),
            message: `kin(${input.agentId}): owner${key === undefined ? "" : " (coding agent)"} undo ${input.itemId}\n\nKin-Undo: ${input.commit}\n${key === undefined ? "" : `Kin-Coding-Agent-For: ${key.personId}\n`}`,
          });
          return { _tag: "undone", commit } as const;
        }),
      ),
    ),
    relabel: Effect.fn("MemoryWriter.relabel")((orgId, input) =>
      observedWrite(
        orgId,
        "sharing",
        Effect.gen(function* () {
          const main = config.defaultBranch ?? "main";
          const { writer } = yield* validate(orgId);
          yield* refuseDuringPurge(orgId);
          const repo = yield* repoFor(orgId);
          if (mainWrites === "refused") return yield* refuseMainWrite(orgId);
          const item = yield* memory.readItemQuietly(orgId, input.itemId);
          const head = yield* branchHead(orgId, writer, main);
          const headFiles = yield* filesAt(orgId, writer, head);
          const current = headFiles.get(item.head.path);
          if (current === undefined) return yield* new MemoryNotFound({ orgId, id: input.itemId });
          const { frontMatter, body } = yield* parseFrontMatter(
            orgId,
            item.head.path,
            current.toString("utf8"),
          );
          if (frontMatter.id !== input.itemId)
            return yield* new MemoryNotFound({ orgId, id: input.itemId });
          const { shared_by: _before, ...kept } = frontMatter;
          const next = input.sensitive
            ? { ...kept, sensitive: true }
            : {
                ...kept,
                sensitive: false,
                shared_by: {
                  person: input.person,
                  at: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
                },
              };
          const labelled = { ...next, orgId, path: item.head.path };
          if (frontMatter.sensitive === input.sensitive) return { head: labelled };
          yield* ownerCommit(orgId, {
            writer,
            repoUrl: repo.repoUrl,
            branch: main,
            head,
            headFiles,
            files: new Map([[item.head.path, render(next, body)]]),
            message: `kin: owner ${input.sensitive ? "keeps" : "shares"} ${input.itemId}\n`,
          });
          return { head: labelled };
        }),
      ),
    ),
    retire: Effect.fn("MemoryWriter.retire")((orgId, input) => {
      const retire = Effect.gen(function* () {
        const main = config.defaultBranch ?? "main";
        const { writer } = yield* validate(orgId);
        yield* refuseDuringPurge(orgId);
        const repo = yield* repoFor(orgId);
        // The nightly pass tells the owner nothing: it tries again the next night.
        if (mainWrites === "refused")
          return yield* input.by === "owner"
            ? refuseMainWrite(orgId)
            : new MemorySyncConflict({
                orgId,
                operation: "push",
                reason: "Memory writes to the default branch are refused",
              });
        const item = yield* memory.readItemQuietly(orgId, input.itemId);
        const head = yield* branchHead(orgId, writer, main);
        const headFiles = yield* filesAt(orgId, writer, head);
        const current = headFiles.get(item.head.path);
        if (current === undefined) return yield* new MemoryNotFound({ orgId, id: input.itemId });
        const { frontMatter, body } = yield* parseFrontMatter(
          orgId,
          item.head.path,
          current.toString("utf8"),
        );
        if (frontMatter.id !== input.itemId)
          return yield* new MemoryNotFound({ orgId, id: input.itemId });
        // First, so the team stops knowing it whatever the commit below does.
        yield* endSharing(orgId, [input.itemId]);
        const now = yield* Clock.currentTimeMillis;
        if (endedBy(frontMatter, now)) return { retired: false };
        const invalidAt = DateTime.formatIso(DateTime.makeUnsafe(now));
        yield* ownerCommit(orgId, {
          writer,
          repoUrl: repo.repoUrl,
          branch: main,
          head,
          headFiles,
          files: new Map([
            [item.head.path, render({ ...frontMatter, invalid_at: invalidAt }, body)],
          ]),
          message:
            input.by === "owner"
              ? `kin: owner forgets ${input.itemId}\n`
              : `kin: nightly pass retires spent ${input.itemId}\n`,
        });
        return { retired: true };
      });
      return input.by === "owner" ? observedWrite(orgId, "forget", retire) : locked(orgId, retire);
    }),
    restore: Effect.fn("MemoryWriter.restore")((orgId, input) =>
      observedWrite(
        orgId,
        "restore",
        Effect.gen(function* () {
          const main = config.defaultBranch ?? "main";
          const { writer } = yield* validate(orgId);
          yield* refuseDuringPurge(orgId);
          const repo = yield* repoFor(orgId);
          if (mainWrites === "refused") return yield* refuseMainWrite(orgId);
          const item = yield* memory.readItemQuietly(orgId, input.itemId);
          const head = yield* branchHead(orgId, writer, main);
          const headFiles = yield* filesAt(orgId, writer, head);
          const current = headFiles.get(item.head.path);
          if (current === undefined) return yield* new MemoryNotFound({ orgId, id: input.itemId });
          const { frontMatter, body } = yield* parseFrontMatter(
            orgId,
            item.head.path,
            current.toString("utf8"),
          );
          if (frontMatter.id !== input.itemId)
            return yield* new MemoryNotFound({ orgId, id: input.itemId });
          if (
            !endedBy(frontMatter, yield* Clock.currentTimeMillis) ||
            frontMatter.superseded_by !== null
          )
            return { restored: false };
          yield* ownerCommit(orgId, {
            writer,
            repoUrl: repo.repoUrl,
            branch: main,
            head,
            headFiles,
            files: new Map([[item.head.path, render({ ...frontMatter, invalid_at: null }, body)]]),
            message: `kin: owner restores ${input.itemId}\n`,
          });
          return { restored: true };
        }),
      ),
    ),
    recordDecision: Effect.fn("MemoryWriter.recordDecision")((orgId, input) =>
      observedWrite(
        orgId,
        "decision",
        Effect.gen(function* () {
          const main = config.defaultBranch ?? "main";
          const { writer } = yield* validate(orgId);
          yield* refuseDuringPurge(orgId);
          const repo = yield* repoFor(orgId);
          // Nobody asked for this one, so a host that refuses writes tells the owner nothing.
          if (mainWrites === "refused")
            return yield* new MemorySyncConflict({
              orgId,
              operation: "push",
              reason: "Memory writes to the default branch are refused",
            });
          const path = `decisions/${input.itemId}.md`;
          yield* safePath(orgId, writer, path);
          const head = yield* branchHead(orgId, writer, main);
          const headFiles = yield* filesAt(orgId, writer, head);
          if (headFiles.has(path)) return { recorded: false };
          const at = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
          const text = render(
            {
              id: input.itemId,
              kind: "decision",
              title: input.title,
              status: "open",
              due: null,
              chat: input.chat,
              recorded_at: at,
              valid_from: at,
              invalid_at: null,
              superseded_by: null,
              review_by: null,
              source: input.source,
              said_by: input.saidBy,
              trust: input.trust,
              links: [input.link],
              sensitive: true,
            },
            `${input.body.trim()}\n`,
          );
          yield* parseFrontMatter(orgId, path, text);
          yield* ownerCommit(orgId, {
            writer,
            repoUrl: repo.repoUrl,
            branch: main,
            head,
            headFiles,
            files: new Map([[path, text]]),
            message: `kin: decision ${input.itemId}\n`,
          });
          return { recorded: true };
        }),
      ),
    ),
    reconcileSharing: Effect.fn("MemoryWriter.reconcileSharing")((orgId) =>
      observedWrite(
        orgId,
        "retired-sharing",
        Effect.gen(function* () {
          const main = config.defaultBranch ?? "main";
          const { writer } = yield* validate(orgId);
          const head = yield* branchHead(orgId, writer, main);
          if (reconciledHeads.get(orgId) === head) return;
          const ending = [];
          for (const [path, bytes] of yield* filesAt(orgId, writer, head)) {
            if (!folders.some((folder) => path.startsWith(`${folder}/`))) continue;
            const parsed = yield* parseFrontMatter(orgId, path, bytes.toString("utf8")).pipe(
              Effect.option,
            );
            if (Option.isSome(parsed) && retired(parsed.value.frontMatter))
              ending.push(parsed.value.frontMatter.id);
          }
          yield* endSharing(orgId, ending);
          reconciledHeads.set(orgId, head);
        }),
      ),
    ),
    stripQuotes: Effect.fn("MemoryWriter.stripQuotes")((orgId) =>
      locked(
        orgId,
        Effect.gen(function* () {
          const main = config.defaultBranch ?? "main";
          const { writer } = yield* validate(orgId);
          yield* refuseDuringPurge(orgId);
          const repo = yield* repoFor(orgId);
          const shadows = (yield* git(orgId, writer, [
            "for-each-ref",
            "--format=%(refname:strip=2)",
            "refs/heads/kin/shadow/",
          ]))
            .split("\n")
            .filter((branch) => branch !== "");
          const mainWritable = mainWrites !== "refused";
          let failure: MemoryWriteFailure | undefined;
          const [clears] = yield* sql<{ mark: number }>`SELECT
              COALESCE(SUM(cleared_change_seq), 0) AS mark FROM kin_chats WHERE org_id = ${orgId}`.pipe(
            Effect.mapError(toPersistenceSqlError("MemoryWriter.stripQuotes")),
          );
          // A branch that fails is logged and left unmarked, so the next sweep retries it.
          for (const branch of [main, ...shadows.toSorted()])
            yield* Effect.gen(function* () {
              const head = yield* branchHead(orgId, writer, branch);
              const swept = `${head}\u0000${clears?.mark ?? 0}`;
              if (unquotedHeads.get(`${orgId}\u0000${branch}`) === swept) return;
              const headFiles = yield* filesAt(orgId, writer, head);
              const stripped = yield* deletedQuotes(
                orgId,
                new Map([...headFiles].map(([path, bytes]) => [path, bytes.toString("utf8")])),
              ).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.mapError(toPersistenceSqlError("MemoryWriter.stripQuotes")),
              );
              if (stripped.size === 0) {
                unquotedHeads.set(`${orgId}\u0000${branch}`, swept);
                return;
              }
              if (branch === main && !mainWritable) {
                failure ??= "setup";
                return;
              }
              yield* ownerCommit(orgId, {
                writer,
                repoUrl: repo.repoUrl,
                branch,
                head,
                headFiles,
                files: stripped,
                message: "kin: drop quotes of deleted messages\n",
              });
            }).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) => {
                  failure ??= memoryWriteFailure(Cause.squash(cause)) ?? "storage";
                  return Effect.logWarning(
                    "Kin could not drop deleted messages' quotes on a branch",
                    {
                      orgId,
                      branch,
                      cause,
                    },
                  );
                },
              ),
            );
          return failure;
        }).pipe(
          Effect.tap(
            (failure) => recovery.writeEpisode?.(orgId, "deleted-quotes", failure) ?? Effect.void,
          ),
          Effect.tapError(
            (error) =>
              recovery.writeEpisode?.(
                orgId,
                "deleted-quotes",
                memoryWriteFailure(error) ?? "storage",
              ) ?? Effect.void,
          ),
          Effect.asVoid,
        ),
      ),
    ),
  });
});
export const layer = Layer.effect(MemoryWriter, make).pipe(
  Layer.provide(MemoryCache.layer),
  Layer.provideMerge(MemoryLander.layer),
);
