import {
  KinOrgId,
  KinTriggerId,
  ModelSelection,
  type KinTriggerFireId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";

import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { nextScheduledRunAt } from "../../scheduledTasks/Schedule.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { VcsProcess } from "../../vcs/VcsProcess.ts";
import * as KinBudget from "../lead/KinBudget.ts";
import { CHIEF_OF_STAFF_DOMAIN, liveLead } from "../lead/orgLeads.ts";
import { isOrgPaused } from "../lead/orgState.ts";
import { isCheckoutPath } from "../memory/checkoutPaths.ts";
import { spent } from "../memory/keeping.ts";
import {
  MEMORY_WRITE_FAILURE_WORDS,
  memoryWriteFailure,
  observeMemoryWrite,
  saveMemoryWriteFailure,
  type MemoryWriteFailure,
} from "../memory/writeFailure.ts";
import { readableFiles } from "../memory/quoteAccess.ts";
import * as Memory from "../memory/Memory.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import * as Writer from "../memory/MemoryWriter.ts";
import * as SecretScan from "../memory/secretScan.ts";
import { KinIssuedTokens } from "../mcp/KinIssuedTokens.ts";
import * as KinTriggerInbox from "../triggers/KinTriggerInbox.ts";
import * as KinTriggerStore from "../triggers/KinTriggerStore.ts";
import { classify, storedLabels, suggest } from "../memory/sensitivity.ts";
import { checkDream, DreamJson } from "./checkDream.ts";
import { keepLabels } from "./labels.ts";
import * as DreamSession from "./DreamSession.ts";
import { collectMaterial, type DreamMaterial } from "./material.ts";
import {
  DREAM_DRAIN_LIMIT,
  dreamFireWindow,
  dreamRetryPending,
  dreamRoutines,
  dreamSettings,
} from "./retryWindow.ts";

export class DreamRunnerError extends Schema.TaggedError<DreamRunnerError>()("DreamRunnerError", {
  orgId: KinOrgId,
  cause: Schema.Defect(),
}) {}

export type DreamOutcome =
  | {
      readonly _tag: "succeeded";
      readonly dreamId: string;
      readonly branch: string;
      readonly head: string;
      readonly dream: DreamJson;
      /** Items the checks left out of a night that landed, each with why. */
      readonly leftOut: ReadonlyArray<string>;
    }
  | {
      readonly _tag: "failed";
      readonly dreamId: string;
      readonly branch: string;
      readonly failures: ReadonlyArray<string>;
      readonly writeFailure?: MemoryWriteFailure;
    }
  | { readonly _tag: "cancelled"; readonly dreamId: string; readonly branch: string }
  | { readonly _tag: "busy" };

export class DreamRunner extends Context.Service<
  DreamRunner,
  {
    /** Keyed by `(orgId, ownerDate)`; a rerun replaces that night's branch. */
    readonly run: (
      orgId: KinOrgId,
      options: { readonly full: boolean; readonly ownerDate?: string },
    ) => Effect.Effect<DreamOutcome, DreamRunnerError>;
    readonly cancel: (orgId: KinOrgId) => Effect.Effect<boolean>;
    /** Consumes pending `dream` and `dream_full` fires; the scheduler tick calls this. */
    readonly drain: (orgId: KinOrgId) => Effect.Effect<void, DreamRunnerError>;
  }
>()("t3/kin/dreaming/DreamRunner") {}

const scratch = ".kin-dream";
const decodeModel = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));
const decodeDream = Schema.decodeUnknownEffect(Schema.fromJsonString(DreamJson));
const encodeDream = Schema.encodeEffect(Schema.fromJsonString(DreamJson));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const FAILED_NIGHTS_NOTICE = 3;
const DREAM_RETRY_AFTER_MS = 2 * 60 * 60 * 1000;
/**
 * The owner's choice: whether a night that read its material and landed nothing (no model ran,
 * or it changed nothing) counts that material as dreamed. Off, it is offered again next night.
 */
const EMPTY_DREAM_CONSUMES_MATERIAL = true;
/** The owner's choice: whether a dream may start once the day's budget is spent. Off, it waits. */
const DREAM_RUNS_ON_A_SPENT_BUDGET = false;
const emptyDream: DreamJson = { changes: [], merges: [], supersessions: [], contradictions: [] };
/** Where a failed night says why, a night that landed says what it left out. */
const leftOutLine = (leftOut: ReadonlyArray<string>) =>
  leftOut.length === 0 ? null : leftOut.join("\n").slice(0, 4000);
const zoned = (ms: number, timeZone: string) => DateTime.makeZonedUnsafe(ms, { timeZone });

const extractPrompt = (input: { orgId: string; head: string; full: boolean }) =>
  `You are Avalon Flow's nightly dream for organization ${input.orgId}. Your working directory is a scratch copy of the memory repository at main ${input.head}. Older material and items that say "Kin" mean Avalon Flow, which was called Kin until December 2026; leave their wording as it is.

Read ${scratch}/material.json. It lists every original since the last good dream${input.full ? ", plus every current item" : ""}. Cite entries by their "ref".

1. Extract durable facts, meaning only what will still matter weeks from now and could not be cheaply found again: lasting facts about the company, clients, people and projects, how the owner wants things done, decisions with their reasons, and promises with their dates. Never make an item of a to-do, a follow-up minutes or hours away, where work stands or what someone is waiting for, anything readable again from a repo, PR or check, or small talk; one item holds one thing. Put them into item files under objectives/, commitments/, deferrals/, decisions/, people/, claims/ or relationships/, and fold journal/ entries. Merge duplicate items with trust agent or external and mark the replaced ones with invalid_at and superseded_by.
1b. Keep one relationship item per client with trust agent (kind relationship, links ["client:C-3"] with its key), from that client's touches, chats and work: who they are and who decides, how they like to work, what was promised and what annoyed them (with dates), the dynamic with us and why, and what they might want next. Never put to-dos, status, meeting dates, amounts owed or last contact in it. Revise yours as they change; what a person said about them stays in its own item, as rule 4 says. Commercial terms and what they are charged go in a second relationship item with sensitive true.
1c. Entries of kind edit show what a person changed in an agent's draft, before and after. When more than one shows the same kind of change to a draft's wording, not its facts, write it once, in one person item under people/, as that person's preference for drafts, with one of those entries as its source and its said_by and trust, and all of them in dream.json. It is kept as theirs, so it says only what the edits show and in how many, without names or details from them. Cite an edit entry for nothing else but a fact the person typed: its "changed" lists their words ("now") in place of the draft's ("was"). Write each fact the person typed (a rate, a date, a name) in one item with the entry's said_by and trust and quote = one whole "now", with that quote as the entire body. The rest of a draft is not a fact yet: no other item, a relationship one included, cites the edit.
2. Edit only item files and journal/. Never delete a file. Never edit rules.md or INDEX.md. Do not run git.
3. A new item, or one whose source changes, takes source = the material ref, and said_by and trust = that entry's saidBy and trust. When that entry is a chat message a person wrote, the item also takes quote = their exact words from it that say it, at most 400 characters. Never change an item's quote.
4. An item with trust owner or member holds what a person said: leave it exactly as it is, and never supersede, close or move it. You may write your own item that cites it, as your own conclusion: source = its material ref, trust agent (external if that item's is), and no quote. The same goes for any item you make from another item, a reminder included.
5. Give every item you create or change, and every material entry marked "unlabelled", a front-matter line "sensitive: true" or "sensitive: false". true is for the owner alone: access (credentials, where they are kept, who holds them, how to get in); money and commercial terms (what a client is charged, what people or suppliers are paid, discounts, margins, bank and billing details); an arrangement with a client or partner the team isn't meant to know, such as a client lending the company their subscription; and anything the owner asked to keep private. false is ordinary company knowledge the team can know, such as project status. When unsure, true. Never change true to false, never remove the line, and an item you merge others into is true if any of them was. Leave shared_by and shared_from alone, and never edit an item that has shared_from.
6. Write ${scratch}/dream.json:
{"changes":[{"path":"...","sources":["ref"]}],"merges":[{"into":"id","from":["id"],"sources":["ref"]}],"supersessions":[{"id":"...","invalid_at":"...","superseded_by":"id","sources":["ref"]}],"contradictions":[{"items":["id"],"summary":"...","sources":["ref"]}]}
List every file you changed in "changes". Use empty arrays when there is nothing to report.`;

const resolvePrompt = `Read .kin-dream/dream.json and .kin-dream/material.json. For each entry in "contradictions", add either "resolution" (what memory should say, citing the material) or "question" (one question for the owner). Change nothing else in dream.json and edit no other file.`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const refresh = yield* KinRefreshObserver;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const memory = yield* Memory.Memory;
  const notices = yield* Memory.MemoryRecoveryHooks;
  const writer = yield* Effect.serviceOption(Writer.MemoryWriter);
  const scanner = yield* SecretScan.KinSecretScan;
  const tokens = yield* KinIssuedTokens;
  const cache = yield* MemoryCache.MemoryCache;
  const session = yield* DreamSession.DreamSession;
  const budget = yield* KinBudget.KinBudget;
  const inbox = yield* KinTriggerInbox.KinTriggerInbox;
  const store = yield* KinTriggerStore.KinTriggerStore;
  const ticks = yield* Scheduler.Scheduler;
  const vcs = yield* VcsProcess;
  const threads = yield* ThreadManagement.ThreadManagementService;
  /** One dream per org, reserved before its claim; `cancel` acts once it is claimed. `decided` marks whether the dream or `cancel` won. */
  const live = new Map<
    KinOrgId,
    { dreamId: string; signal: Deferred.Deferred<void>; claimed: boolean; decided: boolean }
  >();
  const recovered = new Set<KinOrgId>();
  const fail = (orgId: KinOrgId) =>
    Effect.mapError(
      (cause: unknown) =>
        new DreamRunnerError({
          orgId,
          cause: isSqlError(cause) ? toPersistenceSqlError("DreamRunner")(cause) : cause,
        }),
    );

  const settings = (orgId: KinOrgId) =>
    dreamSettings(orgId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(MemoryCache.MemoryCache, cache),
    );

  const newDreamId = Effect.fn("DreamRunner.newDreamId")(function* (ownerDate: string) {
    let suffix = "";
    for (let i = 0; i < 12; i++)
      suffix += "0123456789abcdefghjkmnpqrstvwxyz".charAt(yield* Random.nextIntBetween(0, 31));
    return `dream_${ownerDate.replaceAll("-", "")}_${suffix}`;
  });

  const claim = Effect.fn("DreamRunner.claim")(function* (
    orgId: KinOrgId,
    dreamId: string,
    ownerDate: string,
    full: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const branch = `dream/${ownerDate}`;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // The org's memory is one repo, so one lead's model dreams for all of them.
        const lead = yield* liveLead(sql, orgId, { prefer: CHIEF_OF_STAFF_DOMAIN });
        if (lead === undefined) return yield* Effect.fail("No active agent for this organization");
        const [previous] = yield* sql<{
          until: number;
        }>`SELECT material_until AS until FROM kin_dream_runs
          WHERE org_id = ${orgId} AND status = 'succeeded' AND owner_date < ${ownerDate}
          ORDER BY material_until DESC LIMIT 1`;
        const from = previous?.until ?? 0;
        const inserted = yield* sql`INSERT INTO kin_dream_runs
          (org_id, owner_date, dream_id, full, status, branch, material_from, material_until, started_at)
          VALUES (${orgId}, ${ownerDate}, ${dreamId}, ${full ? 1 : 0}, 'running', ${branch}, ${from}, ${now}, ${now})
          ON CONFLICT DO NOTHING RETURNING dream_id`;
        const replaced =
          inserted.length > 0
            ? inserted
            : yield* sql`UPDATE kin_dream_runs SET dream_id = ${dreamId}, full = ${full ? 1 : 0},
                status = 'running', branch = ${branch}, base_head = NULL, head = NULL,
                material_from = ${from}, material_until = ${now}, thread_id = NULL, dream_json = NULL,
                failure = NULL, started_at = ${now}, ended_at = NULL
              WHERE org_id = ${orgId} AND owner_date = ${ownerDate} AND status <> 'running'
              RETURNING dream_id`;
        if (replaced.length === 0) return undefined;
        return {
          dreamId,
          branch,
          from,
          until: now,
          owner: lead.ownerPersonId,
          model: yield* decodeModel(lead.model),
        };
      }),
    );
  });

  const reportFailedStreak = Effect.fn("DreamRunner.reportFailedStreak")(function* (
    orgId: KinOrgId,
    ownerDate: string,
    branch: string,
  ) {
    const recent = yield* sql<{
      status: string;
      ownerDate: string;
    }>`SELECT status, owner_date AS "ownerDate"
      FROM kin_dream_runs WHERE org_id = ${orgId} AND status IN ('failed', 'succeeded')
      ORDER BY owner_date DESC LIMIT ${FAILED_NIGHTS_NOTICE + 1}`;
    if (recent[0]?.ownerDate !== ownerDate) return;
    const streak = recent.findIndex((row) => row.status !== "failed");
    if ((streak === -1 ? recent.length : streak) === FAILED_NIGHTS_NOTICE)
      yield* notices.notify({ orgId, branch, reason: "Dream failed three nights in a row" });
  });

  const settle = Effect.fn("DreamRunner.settle")(function* (
    orgId: KinOrgId,
    dreamId: string,
    branch: string,
    outcome: DreamOutcome,
  ) {
    const now = yield* Clock.currentTimeMillis;
    // A landed dream was settled in the transaction that landed it.
    if (outcome._tag === "succeeded") {
      yield* sql`UPDATE kin_dream_runs SET status = 'succeeded', head = ${outcome.head},
        dream_json = ${yield* encodeDream(outcome.dream)}, ended_at = ${now},
        failure = ${leftOutLine(outcome.leftOut)},
        material_until = ${EMPTY_DREAM_CONSUMES_MATERIAL ? sql`material_until` : sql`material_from`}
        WHERE org_id = ${orgId} AND dream_id = ${dreamId} AND status = 'running' RETURNING dream_id`;
      return;
    }
    const failure =
      outcome._tag !== "failed"
        ? "Cancelled"
        : outcome.writeFailure === undefined
          ? outcome.failures.join("\n").slice(0, 4000)
          : saveMemoryWriteFailure(outcome.writeFailure);
    if (Option.isSome(writer))
      yield* writer.value
        .deleteDreamBranch(orgId, branch)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Kin dream branch cleanup failed", { orgId, branch, cause }),
          ),
        );
    const [run] = yield* sql<{
      ownerDate: string;
    }>`UPDATE kin_dream_runs SET status = ${outcome._tag === "failed" ? "failed" : "cancelled"},
      failure = ${failure}, ended_at = ${now}
      WHERE org_id = ${orgId} AND dream_id = ${dreamId} AND status = 'running'
      RETURNING owner_date AS "ownerDate"`;
    if (outcome._tag !== "failed") return;
    yield* Effect.logWarning("Kin dream failed; it retries its material", {
      orgId,
      dreamId,
      failure,
    });
    if (
      run !== undefined &&
      !(yield* dreamRetryPending(orgId, { ...run, status: "failed" }, now).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ))
    )
      yield* reportFailedStreak(orgId, run.ownerDate, branch);
  });

  const checkScratchParent = Effect.fn("DreamRunner.checkScratchParent")(function* (
    dreams: string,
  ) {
    if ((yield* fs.realPath(dreams)) !== dreams)
      return yield* Effect.die(new Error("The dreams folder is not a real directory"));
  });

  const removeCheckout = Effect.fn("DreamRunner.removeCheckout")(
    function* (root: string) {
      const parent = path.dirname(root);
      if (!(yield* fs.exists(parent))) return;
      yield* checkScratchParent(parent);
      yield* fs.remove(root, { recursive: true, force: true });
    },
    Effect.ignoreCause({ log: true }),
  );

  const acquireCheckout = Effect.fn("DreamRunner.acquireCheckout")(function* (
    orgId: KinOrgId,
    dreamId: string,
  ) {
    const { writer } = yield* memory.ensureCheckouts(orgId);
    const dreams = path.join(yield* fs.realPath(path.dirname(writer)), "dreams");
    yield* fs.makeDirectory(dreams, { recursive: true });
    yield* checkScratchParent(dreams);
    const root = path.join(dreams, dreamId);
    return yield* Effect.acquireRelease(
      fs.makeDirectory(root).pipe(Effect.as(root)),
      removeCheckout,
    );
  });

  const prepareCheckout = Effect.fn("DreamRunner.prepareCheckout")(function* (
    root: string,
    files: ReadonlyMap<string, Buffer>,
    material: DreamMaterial,
  ) {
    yield* fs.makeDirectory(path.join(root, scratch));
    for (const [relative, bytes] of files) {
      const target = path.join(root, relative);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFile(target, bytes);
    }
    // Scratch sits inside other repos (in dev, the t3code worktree); stray `git` hits this one.
    yield* vcs.run({
      operation: "DreamRunner.scratchRepo",
      command: "git",
      cwd: root,
      args: ["init", "--quiet", "--", root],
      env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TEMPLATE_DIR: "" },
    });
    yield* fs.writeFileString(
      path.join(root, scratch, "material.json"),
      yield* encodeJson(material),
    );
  });

  const readCheckout = Effect.fn("DreamRunner.readCheckout")(function* (root: string) {
    const tree = new Map<string, string>();
    const special: Array<string> = [];
    for (const relative of (yield* fs.readDirectory(root, { recursive: true })).toSorted()) {
      const normalized = relative.split(path.sep).join("/");
      if ([scratch, ".git"].some((dir) => normalized === dir || normalized.startsWith(`${dir}/`)))
        continue;
      const info = yield* fs.lstat(path.join(root, relative));
      if (info.type === "Directory") continue;
      if (info.type !== "File" || (Option.isSome(info.nlink) && info.nlink.value > 1)) {
        special.push(normalized);
        continue;
      }
      tree.set(normalized, yield* fs.readFileString(path.join(root, relative)));
    }
    const dreamPath = path.join(root, scratch, "dream.json");
    const dreamInfo = yield* fs.lstat(dreamPath).pipe(Effect.option);
    const dreamJson =
      Option.isSome(dreamInfo) && dreamInfo.value.type === "File"
        ? yield* fs.readFileString(dreamPath)
        : undefined;
    return { tree, special, dreamJson };
  });

  /**
   * Retires notes that were never memory and whose moment has passed, on the default branch and
   * without the owner: `spent` matches only obvious to-dos, follow-ups and progress. Left alone:
   * a teammate's words, anything the owner chose who may know, and every kind but commitments and
   * claims. Runs `reconcileSharing` first; a failure here never fails the dream.
   */
  const retiredKinds = new Set(["commitment", "claim"]);
  const retireSpent = Effect.fn("DreamRunner.retireSpent")(
    function* (orgId: KinOrgId, memoryWriter: Writer.MemoryWriter["Service"]) {
      yield* memoryWriter.reconcileSharing(orgId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Kin nightly pass could not reconcile retired memory's sharing", {
            orgId,
            cause,
          }),
        ),
      );
      const now = yield* Clock.currentTimeMillis;
      const labels = yield* storedLabels(orgId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const retired = [];
      for (const item of yield* memory.items(orgId)) {
        const { head } = item;
        if (
          head.shared_from !== undefined ||
          head.shared_by !== undefined ||
          labels.held.has(head.id) ||
          labels.shared.has(head.id) ||
          !retiredKinds.has(head.kind) ||
          !spent(item, now)
        )
          continue;
        const result = yield* memoryWriter.retire(orgId, { itemId: head.id, by: "nightly" });
        if (result.retired) retired.push(head.id);
      }
      if (retired.length > 0)
        yield* Effect.logInfo("Kin nightly pass retired spent notes", { orgId, retired });
    },
    (effect, orgId) =>
      observeMemoryWrite(notices.writeEpisode, orgId, "spent-notes", effect).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Kin nightly pass could not retire spent notes", { orgId, cause }),
        ),
      ),
  );

  /** A dream turn spends from the day's budget as a wake-up does; a failed read only logs. */
  const charge = Effect.fn("DreamRunner.charge")(
    function* (orgId: KinOrgId, threadId: ThreadId) {
      const { providerTurns } = yield* threads.getThreadRecords(threadId, ["providerTurns"]);
      yield* budget.chargeDream({
        orgId,
        threadId,
        usage: providerTurns.map((turn) => ({
          providerTurnId: turn.id,
          ...(turn.turnTokenUsage === undefined ? {} : { turnTokenUsage: turn.turnTokenUsage }),
          ...(turn.tokenUsage === undefined ? {} : { tokenUsage: turn.tokenUsage }),
          usedTokens: turn.tokenUsage?.usedTokens,
        })),
      });
    },
    (effect, orgId, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Kin couldn't charge a dream turn", { orgId, threadId, cause }),
        ),
      ),
  );

  const dream = Effect.fn("DreamRunner.dream")(function* (
    orgId: KinOrgId,
    claimed: NonNullable<Effect.Success<ReturnType<typeof claim>>>,
    ownerDate: string,
    full: boolean,
    timeZone: string,
    decide: Effect.Effect<boolean>,
  ) {
    const { dreamId, branch } = claimed;
    const failed = (failures: ReadonlyArray<string>): DreamOutcome => ({
      _tag: "failed",
      dreamId,
      branch,
      failures,
    });
    const paused = isOrgPaused(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const pausedFailure = "Avalon Flow was paused during the dream";
    if (Option.isNone(writer)) return failed(["The memory writer is not available"]);
    yield* retireSpent(orgId, writer.value);
    const base = yield* writer.value.dreamBase(orgId);
    yield* sql`UPDATE kin_dream_runs SET base_head = ${base.head}
      WHERE org_id = ${orgId} AND dream_id = ${dreamId} AND status = 'running' RETURNING dream_id`;
    // `stored` is checked against and committed from, never shown: the model reads memory as
    // the owner may with their own tools, without a quote of a message they can no longer open.
    const stored = new Map(
      [...base.files]
        .filter(([file]) => isCheckoutPath(file))
        .map(([file, bytes]) => [file, bytes.toString("utf8")]),
    );
    const hidden = yield* readableFiles(
      orgId,
      claimed.owner,
      [...stored].map(([file, text]) => ({ path: file, text })),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const shown = new Map([...stored].map(([file, text]) => [file, hidden.get(file) ?? text]));
    const files = new Map(
      [...base.files]
        .filter(([file]) => isCheckoutPath(file))
        .map(([file, bytes]) => {
          const text = hidden.get(file);
          return [file, text === undefined ? bytes : Buffer.from(text)];
        }),
    );
    const labels = yield* storedLabels(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const material = yield* collectMaterial({
      orgId,
      from: claimed.from,
      until: claimed.until,
      full,
      timeZone,
      files: shown,
      classified: new Set(labels.classified.keys()),
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    // Current items alone are not new: with no original since the last good night, no model runs,
    // unless some item is still unlabelled.
    if (!material.entries.some((entry) => entry.kind !== "item" || entry.unlabelled === true)) {
      yield* Effect.logInfo("Kin dream skipped: nothing new", { orgId, dreamId });
      return {
        _tag: "succeeded",
        dreamId,
        branch,
        head: base.head,
        dream: emptyDream,
        leftOut: [],
      } satisfies DreamOutcome;
    }
    return yield* Effect.gen(function* () {
      const root = yield* acquireCheckout(orgId, dreamId);
      yield* prepareCheckout(root, files, material);
      const turn = Effect.fn("DreamRunner.turn")(function* (
        name: "extract" | "resolve",
        model: ModelSelection,
        text: string,
      ) {
        if (yield* paused) return "paused";
        // Recorded before the turn starts, so the stop switch's fan-out can interrupt it.
        yield* sql`UPDATE kin_dream_runs SET thread_id = ${DreamSession.dreamThreadId(dreamId, name)}
          WHERE org_id = ${orgId} AND dream_id = ${dreamId} AND status = 'running' RETURNING dream_id`;
        const result = yield* session
          .run({
            orgId,
            dreamId,
            turn: name,
            workspaceRoot: root,
            model,
            text,
          })
          .pipe(Effect.ensuring(charge(orgId, DreamSession.dreamThreadId(dreamId, name))));
        return (yield* paused) ? "paused" : result.status;
      });
      const extracted = yield* turn(
        "extract",
        claimed.model,
        extractPrompt({ orgId, head: base.head, full }),
      );
      if (extracted === "paused") return failed([pausedFailure]);
      if (extracted !== "completed") return failed([`The dream session ${extracted}`]);
      let checkout = yield* readCheckout(root);
      const draft =
        checkout.dreamJson === undefined
          ? undefined
          : yield* decodeDream(checkout.dreamJson).pipe(Effect.option);
      if (
        draft?._tag === "Some" &&
        draft.value.contradictions.some((entry) => !entry.resolution && !entry.question)
      ) {
        const resolved = yield* turn("resolve", claimed.model, resolvePrompt);
        if (resolved === "paused") return failed([pausedFailure]);
        if (resolved !== "completed") return failed([`The contradiction session ${resolved}`]);
        checkout = yield* readCheckout(root);
      }
      const checked = yield* checkDream({
        orgId,
        base: shown,
        stored,
        tree: checkout.tree,
        special: checkout.special,
        dreamJson: checkout.dreamJson,
        material: material.entries,
        requireResolutions: true,
      });
      const { changes, classified, suggested } = yield* keepLabels({
        orgId,
        base: stored,
        tree: checked.committed,
        changes: checked.changes,
        merges: checked.dream?.merges ?? [],
        labels,
        cited: checked.dream?.changes ?? [],
        privateRefs: new Set(
          material.entries.flatMap((entry) => (entry.sensitive === true ? [entry.ref] : [])),
        ),
      });
      const findings = yield* scanner.scan({
        orgId,
        files: [
          ...[...changes].map(([file, text]) => ({
            path: file,
            content: new TextEncoder().encode(text),
          })),
          ...(checkout.dreamJson === undefined
            ? []
            : [
                {
                  path: `${scratch}/dream.json`,
                  content: new TextEncoder().encode(checkout.dreamJson),
                },
              ]),
        ],
      });
      let credential = false;
      for (const text of [...changes.values(), checkout.dreamJson ?? ""])
        if (yield* tokens.containsIssuedToken(text)) credential = true;
      const failures = [
        ...checked.failures,
        ...(findings.length > 0 ? [`The secret scan found ${findings.length} findings`] : []),
        ...(credential ? ["The dream output contains a live T3 credential"] : []),
      ];
      if (failures.length > 0 || checked.dream === undefined) return failed(failures);
      if (checked.leftOut.length > 0)
        yield* Effect.logWarning("Kin dream left items out", {
          orgId,
          dreamId,
          leftOut: checked.leftOut,
        });
      const { commit } = yield* writer.value.commitDream(orgId, {
        branch,
        base: base.head,
        files: changes,
        message: `kin(dream): ${ownerDate}\n\nKin-Dream: ${dreamId}\nMaterial-Until: ${iso(claimed.until)}\n`,
      });
      // A pause during the checks or the push fails the dream, and settling deletes its branch.
      if (yield* paused) return failed([pausedFailure]);
      // Who may know each item is kept before it lands. What it would let the team know is only
      // suggested: a reworded item stops reaching the team once it lands, until the owner confirms.
      yield* Effect.gen(function* () {
        yield* classify(orgId, classified);
        for (const [itemId, content] of suggested) yield* suggest(orgId, itemId, content);
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(KinRefreshObserver, refresh),
      );
      if (changes.size === 0)
        return {
          _tag: "succeeded",
          dreamId,
          branch,
          head: commit,
          dream: checked.dream,
          leftOut: checked.leftOut,
        } satisfies DreamOutcome;
      // From here a cancel loses: memory lands as a wake-up's does, and the run is settled
      // in the transaction that records it, so its material counts as dreamed only once landed.
      if (!(yield* decide)) return yield* Effect.never;
      const dreamText = yield* encodeDream(checked.dream);
      const landed = yield* writer.value
        .landDream(orgId, {
          base: base.head,
          files: changes,
          message: `kin(dream): ${ownerDate}\n\nKin-Dream: ${dreamId}\nMaterial-Until: ${iso(claimed.until)}\n`,
          landed: Effect.fn("DreamRunner.landed")(
            function* (head: string) {
              const now = yield* Clock.currentTimeMillis;
              const rows =
                yield* sql`UPDATE kin_dream_runs SET status = 'succeeded', head = ${head},
                dream_json = ${dreamText}, ended_at = ${now}, failure = ${leftOutLine(checked.leftOut)}
              WHERE org_id = ${orgId} AND dream_id = ${dreamId} AND status = 'running'
              RETURNING dream_id`;
              if (rows.length !== 1)
                return yield* Effect.die(new Error("The dream run ended before it landed"));
            },
            Effect.mapError(toPersistenceSqlError("DreamRunner.landed")),
          ),
        })
        .pipe(Effect.uninterruptible);
      return {
        _tag: "succeeded",
        dreamId,
        branch,
        head: landed.commit,
        dream: checked.dream,
        leftOut: checked.leftOut,
      } satisfies DreamOutcome;
    }).pipe(Effect.scoped);
  });

  const attempt = Effect.fn("DreamRunner.attempt")(function* (
    orgId: KinOrgId,
    claimed: NonNullable<Effect.Success<ReturnType<typeof claim>>>,
    slot: { readonly signal: Deferred.Deferred<void>; decided: boolean },
    ownerDate: string,
    full: boolean,
    timeZone: string,
  ) {
    const { dreamId, branch } = claimed;
    const cancelled: DreamOutcome = { _tag: "cancelled", dreamId, branch };
    let landing = false;
    const decide = Effect.sync(() => {
      if (slot.decided) return false;
      slot.decided = landing = true;
      return true;
    });
    const outcome = yield* Effect.raceFirst(
      dream(orgId, claimed, ownerDate, full, timeZone, decide).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => {
            const error = Cause.squash(cause);
            const writeFailure = memoryWriteFailure(error);
            return Effect.logWarning("Kin dream failed", { orgId, dreamId, cause }).pipe(
              Effect.as<DreamOutcome>({
                _tag: "failed",
                dreamId,
                branch,
                ...(writeFailure === undefined ? {} : { writeFailure }),
                failures: [
                  writeFailure !== undefined
                    ? MEMORY_WRITE_FAILURE_WORDS[writeFailure]
                    : error instanceof Error
                      ? `${error.name}: ${error.message}`
                      : "The dream failed",
                ],
              }),
            );
          },
        ),
        Effect.flatMap((outcome) => {
          if (slot.decided && !landing) return Effect.never;
          slot.decided = true;
          return Effect.succeed(outcome);
        }),
      ),
      Deferred.await(slot.signal).pipe(Effect.as(cancelled)),
    ).pipe(
      Effect.onInterrupt(() =>
        settle(orgId, dreamId, branch, cancelled).pipe(Effect.ignore, Effect.uninterruptible),
      ),
    );
    yield* settle(orgId, dreamId, branch, outcome).pipe(Effect.uninterruptible);
    return outcome;
  });

  const run = Effect.fn("DreamRunner.run")(
    function* (orgId: KinOrgId, options: { readonly full: boolean; readonly ownerDate?: string }) {
      const { timeZone } = yield* settings(orgId);
      const ownerDate =
        options.ownerDate ??
        DateTime.formatIsoDate(zoned(yield* Clock.currentTimeMillis, timeZone));
      const dreamId = yield* newDreamId(ownerDate);
      if (live.has(orgId)) return { _tag: "busy" } satisfies DreamOutcome;
      const slot = { dreamId, signal: Deferred.makeUnsafe<void>(), claimed: false, decided: false };
      live.set(orgId, slot);
      return yield* Effect.gen(function* () {
        const claimed = yield* claim(orgId, dreamId, ownerDate, options.full);
        if (claimed === undefined) return { _tag: "busy" } satisfies DreamOutcome;
        slot.claimed = true;
        return yield* attempt(orgId, claimed, slot, ownerDate, options.full, timeZone);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (live.get(orgId) === slot) live.delete(orgId);
          }),
        ),
      );
    },
    (effect, orgId) => effect.pipe(fail(orgId)),
  );

  const recoverStale = Effect.fn("DreamRunner.recoverStale")(function* (orgId: KinOrgId) {
    const rows = yield* sql<{
      dreamId: string;
      branch: string;
    }>`SELECT dream_id AS "dreamId", branch FROM kin_dream_runs
      WHERE org_id = ${orgId} AND status = 'running' ORDER BY started_at, dream_id`;
    const removeRecordedCheckout = Effect.fn("DreamRunner.removeRecordedCheckout")(
      function* (dreamId: string) {
        if (!/^dream_[0-9]{8}_[0-9a-hjkmnp-tv-z]{12}$/.test(dreamId)) return;
        const { writer } = yield* memory.checkoutPaths(orgId);
        const parent = path.dirname(writer);
        if (!(yield* fs.exists(parent))) return;
        yield* removeCheckout(path.join(yield* fs.realPath(parent), "dreams", dreamId));
      },
      Effect.ignoreCause({ log: true }),
    );
    for (const row of rows) {
      if (live.get(orgId)?.dreamId === row.dreamId) continue;
      yield* settle(orgId, row.dreamId, row.branch, {
        _tag: "failed",
        dreamId: row.dreamId,
        branch: row.branch,
        failures: ["The server restarted during the dream"],
      });
      if (recovered.has(orgId)) yield* removeRecordedCheckout(row.dreamId);
    }
    if (recovered.has(orgId)) return;
    const finished = yield* sql<{
      dreamId: string;
    }>`SELECT dream_id AS "dreamId" FROM kin_dream_runs
      WHERE org_id = ${orgId} AND status <> 'running' ORDER BY started_at, dream_id`;
    for (const row of finished) yield* removeRecordedCheckout(row.dreamId);
    recovered.add(orgId);
  });

  const ensureTriggers = Effect.fn("DreamRunner.ensureTriggers")(function* (orgId: KinOrgId) {
    const config = yield* settings(orgId);
    const now = yield* Clock.currentTimeMillis;
    const active =
      yield* sql`SELECT 1 FROM kin_leads l JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
        WHERE l.org_id = ${orgId} AND a.retired_at IS NULL ORDER BY l.agent_id LIMIT 1`;
    const enabled = active.length > 0 && Option.isSome(writer);
    for (const routine of dreamRoutines) {
      const id = KinTriggerId.make(`routine:${routine}`);
      const existing = yield* store.get(orgId, id);
      if (existing !== undefined && existing.enabled === enabled) continue;
      const schedule =
        routine === "dream"
          ? { type: "fixed_time" as const, timeOfDay: config.dream }
          : {
              type: "fixed_time" as const,
              timeOfDay: config.dream,
              weekdays: [config.fullRebuildWeekday],
            };
      const next = enabled ? nextScheduledRunAt(schedule, zoned(now, config.timeZone)) : null;
      yield* store.put({
        id,
        orgId,
        subject: { type: "routine", routine },
        schedule,
        timeZone: config.timeZone,
        enabled,
        nextRunAt: next === null ? null : DateTime.formatIso(next),
        createdAt: existing?.createdAt ?? iso(now),
        updatedAt: iso(Math.max(now, Date.parse(existing?.updatedAt ?? iso(now)))),
      });
    }
  });

  const drain = Effect.fn("DreamRunner.drain")(
    function* (orgId: KinOrgId) {
      yield* recoverStale(orgId);
      const config = yield* settings(orgId);
      const pending = yield* inbox.listPending(orgId, DREAM_DRAIN_LIMIT, dreamRoutines);
      for (const fire of pending.toSorted(
        (a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt) || (a.fireId < b.fireId ? -1 : 1),
      )) {
        const window = dreamFireWindow(fire, config);
        if (window === undefined) continue;
        const consume = (fireId: KinTriggerFireId) => inbox.markConsumed(orgId, [fireId]);
        if (window.suppressed) {
          yield* consume(fire.fireId);
          continue;
        }
        const { ownerDate, cutoff, full } = window;
        const now = yield* Clock.currentTimeMillis;
        const [previous] = yield* sql<{ status: string; endedAt: number | null; branch: string }>`
          SELECT status, ended_at AS "endedAt", branch FROM kin_dream_runs
          WHERE org_id = ${orgId} AND owner_date = ${ownerDate}`;
        if (now >= cutoff) {
          yield* Effect.logInfo("Kin dream skipped: past 08:00 owner time", {
            orgId,
            fireId: fire.fireId,
          });
          yield* consume(fire.fireId);
          if (
            previous?.status === "failed" &&
            previous.endedAt !== null &&
            previous.endedAt < cutoff
          )
            yield* reportFailedStreak(orgId, ownerDate, previous.branch);
          continue;
        }
        if (
          previous?.status === "failed" &&
          previous.endedAt !== null &&
          now < previous.endedAt + DREAM_RETRY_AFTER_MS
        )
          continue;
        const paused =
          yield* sql`SELECT 1 FROM kin_org_state WHERE org_id = ${orgId} AND paused = 1 ORDER BY org_id`;
        if (paused.length > 0) continue;
        if (!DREAM_RUNS_ON_A_SPENT_BUDGET && !(yield* budget.admit(orgId, "P4")).allowed) continue;
        const outcome = yield* run(orgId, { full, ownerDate });
        if (outcome._tag === "busy" || outcome._tag === "failed") continue;
        yield* consume(fire.fireId);
      }
    },
    (effect, orgId) => effect.pipe(fail(orgId)),
  );

  if (Option.isSome(writer))
    yield* ticks.register(
      "kin-dreams",
      Effect.gen(function* () {
        // Scheduler maintenance scans organizations; all work below stays org-scoped.
        const orgs = yield* sql<{
          orgId: string;
        }>`SELECT DISTINCT org_id AS "orgId" FROM kin_leads ORDER BY org_id`;
        for (const row of orgs) {
          const orgId = KinOrgId.make(row.orgId);
          yield* Effect.gen(function* () {
            yield* ensureTriggers(orgId).pipe(fail(orgId));
            yield* drain(orgId);
          }).pipe(
            Effect.catch((cause) => Effect.logWarning("Kin dream tick failed", { orgId, cause })),
          );
        }
      }).pipe(Effect.catch((cause) => Effect.logWarning("Kin dream scan failed", { cause }))),
    );

  return DreamRunner.of({
    run,
    cancel: Effect.fn("DreamRunner.cancel")(function* (orgId) {
      const slot = live.get(orgId);
      if (slot === undefined || !slot.claimed || slot.decided) return false;
      slot.decided = true;
      return yield* Deferred.succeed(slot.signal, undefined);
    }),
    drain,
  });
});

export const layer = Layer.effect(DreamRunner, make);
