import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  threadIssueKeyOf,
  type IssueSummary,
  type ThreadIssueKey,
  type IssueDetail,
} from "@t3tools/contracts/issue";
import {
  IssueAutoFixError,
  issueAutoFixDevices,
  IssueAutoFixRule,
  IssueAutoFixRun,
  resolveIssueAutoFixRule,
  type issueAutoFixOperations,
  type IssueAutoFixTestMatchResult,
} from "@t3tools/contracts/issueAutoFix";
import {
  buildAutoFixBranchName,
  findDuplicateOpenIssue,
  findDuplicateOpenThread,
  matchIssueAgainstRule,
  normalizeIssueTitle,
  validateSafeRegex,
} from "@t3tools/shared/issueAutoFix";
import {
  IssueAutoFixPeerStatus,
  type IssueAutoFixPeerStatusInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Issues from "../issue/IssueService.ts";
import * as Links from "../orchestration-v2/ThreadIssueService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";

import { makeWorkflow } from "./workflow.ts";

type Operations = typeof issueAutoFixOperations;
type Input<K extends keyof Operations> = Operations[K][0]["Type"];
export class IssueAutoFixService extends Context.Service<
  IssueAutoFixService,
  {
    readonly [K in keyof Operations]: (
      input: Input<K>,
    ) => Effect.Effect<Operations[K][1]["Type"], IssueAutoFixError>;
  } & {
    readonly peerStatus: (
      input: typeof IssueAutoFixPeerStatusInput.Type,
    ) => Effect.Effect<typeof IssueAutoFixPeerStatus.Type, IssueAutoFixError>;
    readonly sweep: () => Effect.Effect<void, IssueAutoFixError>;
  }
>()("t3/issueAutoFix/IssueAutoFixService") {}

const ruleJson = Schema.fromJsonString(IssueAutoFixRule);
const runJson = Schema.fromJsonString(IssueAutoFixRun);
const persistedRunJson = Schema.fromJsonString(
  Schema.Struct({
    ...IssueAutoFixRun.fields,
    observedChecksHeadSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeRule = Schema.decodeEffect(ruleJson);
const encodeRule = Schema.encodeEffect(ruleJson);
const decodePersistedRun = Schema.decodeEffect(persistedRunJson);
const decodeRun = (snapshot: string) =>
  Effect.map(decodePersistedRun(snapshot), ({ observedChecksHeadSha, ...run }) =>
    typeof observedChecksHeadSha === "string" &&
    observedChecksHeadSha.length > 0 &&
    !(run.observedChecksHeadShas ?? []).includes(observedChecksHeadSha)
      ? {
          ...run,
          observedChecksHeadShas: [...(run.observedChecksHeadShas ?? []), observedChecksHeadSha],
        }
      : run,
  );
const encodeRun = Schema.encodeEffect(runJson);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const active = (run: IssueAutoFixRun) =>
  ["launching", "linking", "running", "pr_open", "ci_watching"].includes(run.status);
const identity = ({ tracker, host, scope, key }: IssueSummary): ThreadIssueKey => ({
  tracker,
  host,
  scope,
  key,
});
const isAutoFixError = Schema.is(IssueAutoFixError);
const translate = (cause: unknown) =>
  isAutoFixError(cause)
    ? cause
    : new IssueAutoFixError({ message: "Could not process the issue automation request.", cause });
const mapFailure = Effect.mapError(translate);
const invalid = (message: string) => new IssueAutoFixError({ message });
const validate = Effect.fn("IssueAutoFixService.validate")(function* (rule: IssueAutoFixRule) {
  for (const pattern of [rule.matcher.titleRegex, rule.matcher.bodyRegex])
    if (pattern !== null && !validateSafeRegex(pattern))
      return yield* invalid(
        "Invalid or unsafe regular expression. Use RE2 syntax without nested quantifiers.",
      );
  return rule;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const peers = yield* PeerLinks.PeerLinks;
  const client = yield* PeerMcpClient.PeerMcpClient;
  // A peer reads only local claims, outside the dispatch semaphore. Reciprocal links cannot recurse.
  const peerStatus = Effect.fn("IssueAutoFixService.peerStatus")(function* ({
    name,
    issue,
  }: typeof IssueAutoFixPeerStatusInput.Type) {
    const key = issue ? threadIssueKeyOf(issue) : null;
    const [state] = yield* sql<{ busy: number; claimed: number }>`
      WITH active AS (
        SELECT issue_key,rule_id,project_id,rule FROM issue_autofix_runs
        WHERE status IN ('launching','linking','running','pr_open','ci_watching')
      )
      SELECT EXISTS(SELECT 1 FROM active WHERE issue_key=${key}) AS claimed,
        EXISTS(SELECT 1 FROM active WHERE json_extract(rule,'$.name')=${name}
          GROUP BY project_id,rule_id
          HAVING COUNT(*) >= MIN(json_extract(rule,'$.dedupe.maxConcurrentRuns'))) AS busy`;
    return { busy: state?.busy === 1, claimed: state?.claimed === 1 };
  }, mapFailure);
  const allowed = (rule: IssueAutoFixRule) => {
    const ids = issueAutoFixDevices(rule, environmentId);
    return !ids.length || ids.includes(environmentId);
  };
  const preferred = Effect.fn("IssueAutoFixService.preferred")(function* (
    rule: IssueAutoFixRule,
    issue?: ThreadIssueKey,
  ) {
    if (!allowed(rule)) return "blocked";
    const order = issueAutoFixDevices(rule, environmentId);
    const rank = order.indexOf(environmentId);
    if (order.length <= 1 || (!issue && rank === 0)) return "local";
    const links = yield* peers.list;
    const decisions = yield* Effect.forEach(
      issue ? order : order.slice(0, rank),
      (id, index) =>
        Effect.gen(function* () {
          if (id === environmentId) return "local";
          const link = links.find((candidate) => candidate.environmentId === id);
          if (link?.status !== "reachable") return "claim";
          const status = yield* client
            .call({
              environmentId: link.environmentId,
              tool: "t3_issue_autofix_status",
              arguments: { name: rule.name, ...(issue ? { issue } : {}) },
              limits: { runtimeMode: "approval-required", interactionMode: "default" },
              success: IssueAutoFixPeerStatus,
            })
            .pipe(Effect.timeout("4 seconds"), Effect.result);
          // A transport loss can race the reachability probe. An older peer
          // answering without a usable status can still own the issue.
          if (status._tag === "Failure")
            return status.failure._tag === "TimeoutError" ||
              PeerMcpClient.isPeerTransportFailure(status.failure)
              ? "claim"
              : "blocked";
          return status.success.claimed || (!status.success.busy && index < rank)
            ? "blocked"
            : "local";
        }),
      { concurrency: 4 },
    );
    if (decisions.includes("blocked")) return "blocked";
    // Multi-host rules always acquire a shared issue claim so a later link drop cannot let
    // a fallback host launch a second run after the preferred host started.
    return issue ? "claim" : decisions.includes("claim") ? "claim" : "local";
  });
  const issues = yield* Issues.IssueService;
  const links = yield* Links.ThreadIssueService;
  const workflow = yield* makeWorkflow;
  const serial = (yield* Semaphore.make(1)).withPermits(1);

  const lookup = Effect.fn("IssueAutoFixService.lookup")(function* (id: string) {
    const [row] = yield* sql<{
      snapshot: string;
    }>`SELECT snapshot FROM issue_autofix_rules WHERE id=${id}`;
    return row ? yield* decodeRule(row.snapshot) : undefined;
  });
  const requireRule = Effect.fn("IssueAutoFixService.requireRule")(function* (id: string) {
    const rule = yield* lookup(id);
    if (!rule) return yield* invalid("Issue automation rule not found.");
    return rule;
  });
  const selectRule = Effect.fn("IssueAutoFixService.selectRule")(function* (
    input: Input<"testMatch">,
  ) {
    if (input.ruleId) {
      const rule = yield* requireRule(input.ruleId);
      if (input.options || (input.projectId && input.projectId !== rule.projectId))
        return yield* invalid("Use a saved rule or inline options for one project.");
      return rule;
    }
    if (!input.projectId) return yield* invalid("Provide a projectId or ruleId.");
    return yield* validate(
      resolveIssueAutoFixRule(
        { projectId: input.projectId, name: "Manual", ...input.options },
        "manual:" + input.projectId,
      ),
    );
  });

  const listRules = Effect.fn("IssueAutoFixService.listRules")(function* ({
    projectId,
  }: Input<"listRules">) {
    const rows = yield* sql<{
      snapshot: string;
    }>`SELECT snapshot FROM issue_autofix_rules WHERE ${projectId ?? null} IS NULL OR project_id=${projectId ?? null} ORDER BY rowid`;
    return { rules: yield* Effect.forEach(rows, (row) => decodeRule(row.snapshot)) };
  }, mapFailure);
  const saveRule = Effect.fn("IssueAutoFixService.saveRule")(function* (rule: IssueAutoFixRule) {
    const snapshot = yield* encodeRule(rule);
    yield* sql`INSERT INTO issue_autofix_rules(id,project_id,enabled,next_poll,snapshot) VALUES(${rule.id},${rule.projectId},${Number(rule.enabled)},0,${snapshot})
      ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,next_poll=0,snapshot=excluded.snapshot`;
    if (
      !rule.enabled ||
      (!rule.workflow.autoMergeOnCiPass && !rule.workflow.yoloMode) ||
      !rule.workflow.enablePrAutoFixCi
    ) {
      const watching = yield* sql<{ id: string }>`SELECT id FROM issue_autofix_runs
        WHERE rule_id=${rule.id} AND project_id=${rule.projectId} AND status='ci_watching'`;
      for (const { id } of watching) {
        const { run, rule: original } = yield* load(id);
        // Leave a failed stop in ci_watching so the sweep can retry it.
        if ((yield* Effect.result(workflow.stopRepair(run)))._tag === "Success")
          yield* save({ ...run, status: "pr_open" }, original);
      }
    }
    return rule;
  });
  const upsertRule = Effect.fn("IssueAutoFixService.upsertRule")(
    function* (input: Input<"upsertRule">) {
      const id = input.id ?? (yield* random.uuidV4());
      const previous = yield* lookup(id);
      if (previous && previous.projectId !== input.projectId)
        return yield* invalid("A rule cannot be moved to another project.");
      return yield* saveRule(yield* validate(resolveIssueAutoFixRule(input, id, previous)));
    },
    serial,
    mapFailure,
  );
  const setRuleEnabled = Effect.fn("IssueAutoFixService.setRuleEnabled")(
    function* ({ ruleId, enabled }: Input<"setRuleEnabled">) {
      return yield* saveRule({ ...(yield* requireRule(ruleId)), enabled });
    },
    serial,
    mapFailure,
  );

  const listRuns = Effect.fn("IssueAutoFixService.listRuns")(function* ({
    ruleId,
    projectId,
    limit,
  }: Input<"listRuns">) {
    const rows = yield* sql<{
      snapshot: string;
    }>`SELECT snapshot FROM issue_autofix_runs WHERE (${ruleId ?? null} IS NULL OR rule_id=${ruleId ?? null}) AND (${projectId ?? null} IS NULL OR project_id=${projectId ?? null}) ORDER BY updated_at DESC,rowid DESC LIMIT ${limit ?? 100}`;
    return { runs: yield* Effect.forEach(rows, (row) => decodeRun(row.snapshot)) };
  }, mapFailure);
  const load = Effect.fn("IssueAutoFixService.load")(function* (id: string) {
    const [row] = yield* sql<{
      snapshot: string;
      rule: string;
    }>`SELECT snapshot,rule FROM issue_autofix_runs WHERE id=${id}`;
    if (!row) return yield* invalid("Issue automation run not found.");
    return { run: yield* decodeRun(row.snapshot), rule: yield* decodeRule(row.rule) };
  });
  const save = Effect.fn("IssueAutoFixService.save")(function* (
    run: IssueAutoFixRun,
    rule: IssueAutoFixRule,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const updated = { ...run, updatedAt: iso(now) };
    const needsClaimCleanup =
      !active(run) && run.status !== "queued" && Boolean(run.claimRef && run.claimCommitSha);
    const next =
      run.status === "queued"
        ? Date.parse(run.dueAt)
        : active(run) || needsClaimCleanup
          ? now + 15000
          : null;
    const snapshot = yield* encodeRun(updated);
    const config = yield* encodeRule(rule);
    yield* sql`INSERT INTO issue_autofix_runs(id,rule_id,project_id,issue_key,fingerprint,status,updated_at,next_check,snapshot,rule)
      VALUES(${run.id},${run.ruleId},${run.projectId},${threadIssueKeyOf(run.issue)},${run.fingerprint},${run.status},${now},${next},${snapshot},${config})
      ON CONFLICT(id) DO UPDATE SET
        fingerprint=excluded.fingerprint, status=excluded.status, updated_at=excluded.updated_at,
        next_check=excluded.next_check, snapshot=excluded.snapshot, rule=excluded.rule`;
    return updated;
  });

  const deleteRule = Effect.fn("IssueAutoFixService.deleteRule")(
    function* ({ ruleId }: Input<"deleteRule">) {
      const now = yield* Clock.currentTimeMillis;
      const { deleted, runs } = yield* sql.withTransaction(
        Effect.gen(function* () {
          const outstanding = yield* sql<{
            snapshot: string;
            rule: string;
          }>`SELECT snapshot, rule FROM issue_autofix_runs
            WHERE rule_id=${ruleId} AND status IN ('queued','launching','linking','running','pr_open','ci_watching')`;
          const runs = yield* Effect.forEach(outstanding, (row) =>
            Effect.all({
              run: decodeRun(row.snapshot),
              rule: decodeRule(row.rule),
            }),
          );
          // Preserve next_check for any run still holding a remote claim so sweep retries cleanup.
          yield* sql`UPDATE issue_autofix_runs
            SET next_check=CASE WHEN json_extract(snapshot,'$.claimRef') IS NOT NULL AND json_extract(snapshot,'$.claimCommitSha') IS NOT NULL THEN ${now + 15000} ELSE NULL END,
                status='cancelled',
                updated_at=${now},
                snapshot=json_set(snapshot,'$.status','cancelled','$.updatedAt',${iso(now)})
            WHERE rule_id=${ruleId} AND status IN ('queued','launching','linking','running','pr_open','ci_watching')`;
          const rows = yield* sql`DELETE FROM issue_autofix_rules WHERE id=${ruleId} RETURNING id`;
          return { deleted: rows.length > 0, runs };
        }),
      );
      for (const { run, rule } of runs) {
        yield* workflow
          .stop(run)
          .pipe(
            Effect.catch(() =>
              Effect.logWarning("Could not stop a cancelled issue fix thread", { runId: run.id }),
            ),
          );
        if (run.claimRef && run.claimCommitSha) {
          const released = yield* releaseOwnedClaim({ ...run, status: "cancelled" });
          if (released.claimRef !== run.claimRef) {
            yield* save(released, rule).pipe(Effect.orElseSucceed(() => released));
          }
        }
      }
      return { deleted };
    },
    serial,
    mapFailure,
  );

  const openIssues = Effect.fn("IssueAutoFixService.openIssues")(function* (
    rule: IssueAutoFixRule,
  ) {
    const entries: IssueSummary[] = [];
    let cursors: Readonly<Record<string, string>> | undefined;
    for (let page = 0; page < 50; page++) {
      const result = yield* issues.list({
        projectId: rule.projectId,
        state: "open",
        limit: 200,
        cursors,
      });
      if (
        result.errors.length ||
        result.ended?.some((entry) => !rule.scope || entry.scope === rule.scope)
      )
        return yield* invalid("Could not list all issues for this project.");
      entries.push(...result.entries.filter((entry) => !rule.scope || entry.scope === rule.scope));
      cursors = result.nextCursors;
      if (!Object.keys(cursors).length) return entries;
    }
    return yield* invalid("Too many open issues to check for duplicates.");
  });
  const selected = Effect.fn("IssueAutoFixService.selected")(function* (
    rule: IssueAutoFixRule,
    keys: readonly (string | number)[],
  ) {
    return yield* Effect.forEach(
      [...new Set(keys.map((key) => String(key).replace(/^#/, "")))],
      (key) =>
        Effect.gen(function* () {
          const scope = yield* issues.projectScope(rule.projectId, {
            scope: rule.scope ?? undefined,
            key,
          });
          return yield* issues.detail({ ...scope, key, refresh: true });
        }),
      { concurrency: 4 },
    );
  });
  const history = Effect.fn("IssueAutoFixService.history")(function* (
    rule: IssueAutoFixRule,
    issue: IssueSummary,
  ) {
    const rows = yield* sql<{
      snapshot: string;
    }>`SELECT snapshot FROM issue_autofix_runs
        WHERE project_id=${rule.projectId}
          AND (issue_key=${threadIssueKeyOf(issue)} OR fingerprint=${normalizeIssueTitle(issue.title)})
          AND (next_check IS NOT NULL OR updated_at>=${(yield* Clock.currentTimeMillis) - rule.dedupe.cooldownMinutes * 60000}
            OR status IN ('cancelled','failed'))
        ORDER BY updated_at DESC,rowid DESC`;
    return yield* Effect.forEach(rows, (row) => decodeRun(row.snapshot));
  });
  const preview = Effect.fn("IssueAutoFixService.preview")(function* (
    rule: IssueAutoFixRule,
    issue: IssueSummary,
    open: readonly IssueSummary[],
    manual = false,
  ) {
    const { dedupe } = rule;
    const now = yield* Clock.currentTimeMillis;
    const prior = yield* history(rule, issue);
    const recent = (run: IssueAutoFixRun) =>
      Date.parse(run.updatedAt) > now - dedupe.cooldownMinutes * 60000;
    const same = (run: IssueAutoFixRun) => threadIssueKeyOf(run.issue) === threadIssueKeyOf(issue);
    const cooldown = prior.some((run) => same(run) && recent(run) && run.status !== "queued");
    const other = dedupe.checkOpenIssues
      ? findDuplicateOpenIssue(issue, open, dedupe.similarityThreshold)
      : undefined;
    let duplicateOfThreadId: ThreadId | null = null;
    const matched = matchIssueAgainstRule(issue, rule.matcher);
    if (dedupe.checkOpenThreads && (manual || matched)) {
      const linked = yield* links.linkedThreads(identity(issue));
      const ignore = new Set(
        prior.flatMap((run) =>
          manual && same(run) && run.threadId && ["failed", "cancelled"].includes(run.status)
            ? [run.threadId]
            : [],
        ),
      );
      const thread = findDuplicateOpenThread(rule.projectId, linked.threads, ignore);
      duplicateOfThreadId =
        thread?.id ??
        prior.find(
          (run) =>
            run.threadId &&
            (active(run) || (!manual && recent(run))) &&
            run.issue.tracker === issue.tracker &&
            run.issue.scope === issue.scope &&
            run.issue.host === issue.host,
        )?.threadId ??
        null;
    }
    return {
      issue: identity(issue),
      title: issue.title,
      matched,
      duplicateOfIssueKey: other?.key ?? null,
      duplicateOfThreadId,
      cooldown,
    } satisfies IssueAutoFixTestMatchResult;
  });
  const testMatch = Effect.fn("IssueAutoFixService.testMatch")(function* (
    input: Input<"testMatch">,
  ) {
    const rule = yield* selectRule(input);
    const open = yield* openIssues(rule);
    const candidates = input.issueKeys
      ? yield* selected(rule, input.issueKeys)
      : open.slice(0, 200);
    const matches = yield* Effect.forEach(
      candidates,
      (entry) =>
        Effect.gen(function* () {
          const issue =
            rule.matcher.bodyRegex !== null && !("body" in entry)
              ? yield* issues.detail({ ...identity(entry), projectId: rule.projectId, brief: true })
              : entry;
          return yield* preview(rule, issue, open);
        }),
      { concurrency: 4 },
    );
    return { matches, environmentAllowed: (yield* preferred(rule)) !== "blocked" };
  }, mapFailure);

  const releaseOwnedClaim = Effect.fn("IssueAutoFixService.releaseOwnedClaim")(function* (
    run: IssueAutoFixRun,
  ) {
    if (!run.claimRef || !run.claimCommitSha) return run;
    const outcome = yield* workflow.releaseClaim(run, {
      ref: run.claimRef,
      commitSha: run.claimCommitSha,
    });
    return outcome === "transient_error" ? run : { ...run, claimRef: null, claimCommitSha: null };
  });

  const process = Effect.fn("IssueAutoFixService.process")(function* (
    run: IssueAutoFixRun,
    rule: IssueAutoFixRule,
    detail?: IssueDetail,
    batch?: Map<string, readonly IssueSummary[]>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (
      rule.projectId !== run.projectId ||
      !allowed(rule) ||
      (!rule.enabled && !run.manual) ||
      (rule.scope !== null && rule.scope !== run.issue.scope)
    )
      return yield* save({ ...run, status: "cancelled" }, rule);
    if (run.status === "queued") {
      const [count] = yield* sql<{
        n: number;
      }>`SELECT COUNT(*) AS n FROM issue_autofix_runs WHERE rule_id IS ${run.ruleId} AND project_id=${rule.projectId} AND status IN ('launching','linking','running','pr_open','ci_watching')`;
      if ((count?.n ?? 0) >= rule.dedupe.maxConcurrentRuns) {
        yield* sql`UPDATE issue_autofix_runs SET next_check=${now + 5000} WHERE id=${run.id}`;
        return run;
      }
    }
    const issue =
      detail ?? (yield* issues.detail({ ...run.issue, projectId: run.projectId, refresh: true }));
    if (
      issue.state.category !== "open" ||
      (!run.manual && !matchIssueAgainstRule(issue, rule.matcher))
    )
      return yield* save({ ...run, status: "cancelled" }, rule);
    if (issue.writable !== true) return yield* invalid("Cannot start a fix for a read-only issue.");
    let current = run;
    if (run.status === "queued") {
      const cacheKey = rule.projectId + "\0" + (rule.scope ?? "");
      const open = rule.dedupe.checkOpenIssues
        ? (batch?.get(cacheKey) ?? (yield* openIssues(rule)))
        : [];
      if (rule.dedupe.checkOpenIssues) batch?.set(cacheKey, open);
      const { duplicateOfIssueKey, duplicateOfThreadId } = yield* preview(
        rule,
        issue,
        open,
        run.manual,
      );
      current = {
        ...run,
        title: issue.title,
        fingerprint: normalizeIssueTitle(issue.title),
        branch: buildAutoFixBranchName(issue, rule.workflow.branchPrefix),
      };
      if (duplicateOfIssueKey || duplicateOfThreadId) {
        const duplicate = yield* save(
          { ...current, status: "duplicate", duplicateOfIssueKey, duplicateOfThreadId },
          rule,
        );
        if (duplicateOfIssueKey && rule.dedupe.commentOnDuplicate) {
          const body =
            "Duplicate of " + (/^\d+$/.test(duplicateOfIssueKey) ? "#" : "") + duplicateOfIssueKey;
          if (!issue.comments.some((comment) => comment.body === body))
            yield* issues
              .comment({ ...run.issue, projectId: rule.projectId, body })
              .pipe(
                Effect.catch(() => Effect.logWarning("Issue automation duplicate comment failed")),
              );
        }
        return duplicate;
      }
      const branch = yield* workflow.availableBranch(current, rule);
      const modelSelection = yield* workflow.chooseModel(rule);
      current = yield* save(
        {
          ...current,
          status: "launching",
          branch,
          modelSelection,
          threadId: ThreadId.make("autofix:" + run.id),
        },
        rule,
      );
    }
    // A restart can interrupt the peer check after saving our claim. Only a created thread owns it.
    const recovering =
      run.status === "launching" && run.threadId && (yield* workflow.getThreadShell(run.threadId));
    const decision = recovering ? "local" : yield* preferred(rule, run.issue);
    const claim = decision === "claim" ? yield* workflow.claimIssue(current, rule) : null;
    if (decision === "blocked" || (decision === "claim" && !claim?.complete)) {
      if (claim?.needsCleanup) {
        current = yield* releaseOwnedClaim({
          ...current,
          claimRef: claim.ref,
          claimCommitSha: claim.commitSha,
        });
      }
      return yield* save(
        {
          ...current,
          threadId: null,
          status: decision === "blocked" || claim?.occupied ? "duplicate" : "failed",
          error:
            decision === "blocked"
              ? "Another device has priority or may already be working on this issue."
              : claim?.occupied
                ? "Another run holds cross-host ownership of this issue on origin."
                : "Could not verify cross-host ownership. Check access to origin, then retry from Auto-Fix runs.",
        },
        rule,
      );
    }
    const claimedCurrent =
      claim === null
        ? current
        : yield* save({ ...current, claimRef: claim.ref, claimCommitSha: claim.commitSha }, rule);
    const launched = yield* workflow.launch(claimedCurrent, rule, issue).pipe(
      Effect.tapError(() =>
        claim === null
          ? Effect.void
          : Effect.gen(function* () {
              const created =
                claimedCurrent.threadId !== null &&
                (yield* workflow.getThreadShell(claimedCurrent.threadId));
              if (!created) {
                const released = yield* releaseOwnedClaim(claimedCurrent);
                if (released.claimRef !== claimedCurrent.claimRef) {
                  yield* save(released, rule);
                }
              }
            }),
      ),
    );
    return yield* save(
      claim === null
        ? launched
        : { ...launched, claimRef: claim.ref, claimCommitSha: claim.commitSha },
      rule,
    );
  });
  const dispatch = Effect.fn("IssueAutoFixService.dispatch")(function* (
    run: IssueAutoFixRun,
    rule: IssueAutoFixRule,
    issue?: IssueDetail,
    batch?: Map<string, readonly IssueSummary[]>,
  ) {
    return yield* process(run, rule, issue, batch).pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          const { run: latest } = yield* load(run.id);
          return yield* save(
            {
              ...latest,
              status: "failed",
              error: isAutoFixError(cause)
                ? cause.message
                : "Could not start the issue fix thread.",
            },
            rule,
          );
        }),
      ),
    );
  });
  const enqueue = Effect.fn("IssueAutoFixService.enqueue")(function* (
    rule: IssueAutoFixRule,
    ruleId: string | null,
    issue: IssueSummary,
    manual: boolean,
    immediate?: IssueDetail,
    batch?: Map<string, readonly IssueSummary[]>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const prior = (yield* history(rule, issue)).filter(
      (item) => threadIssueKeyOf(item.issue) === threadIssueKeyOf(issue),
    );
    const ongoing = prior.find((item) => active(item) || item.status === "queued");
    if (ongoing) {
      if (manual && immediate && ongoing.status === "queued" && ongoing.ruleId === ruleId) {
        const promoted = yield* save({ ...ongoing, manual: true, dueAt: iso(now) }, rule);
        return yield* dispatch(promoted, rule, immediate, batch);
      }
      return manual ? ongoing : null;
    }
    const last = prior[0];
    if (
      !manual &&
      last &&
      ((last.ruleId === ruleId &&
        last.status === "cancelled" &&
        last.fingerprint === normalizeIssueTitle(issue.title) &&
        last.updatedAt >= issue.updatedAt) ||
        Date.parse(last.updatedAt) > now - rule.dedupe.cooldownMinutes * 60000)
    )
      return null;
    const run = yield* save(
      {
        id: yield* random.uuidV4(),
        ruleId,
        projectId: rule.projectId,
        issue: identity(issue),
        title: issue.title,
        fingerprint: normalizeIssueTitle(issue.title),
        status: "queued",
        manual,
        createdAt: iso(now),
        dueAt: iso(immediate ? now : now + rule.debounceSeconds * 1000),
        updatedAt: iso(now),
        branch: buildAutoFixBranchName(issue, rule.workflow.branchPrefix),
        threadId: null,
        modelSelection: null,
        duplicateOfIssueKey: null,
        duplicateOfThreadId: null,
        pullRequest: null,
        checksState: null,
        error: null,
      },
      rule,
    );
    return immediate ? yield* dispatch(run, rule, immediate, batch) : run;
  });
  const poll = Effect.fn("IssueAutoFixService.poll")(function* (rule: IssueAutoFixRule) {
    const runs: IssueAutoFixRun[] = [];
    if ((yield* preferred(rule)) === "blocked") return { runs };
    const entries = yield* openIssues(rule);
    const summaryMatcher = { ...rule.matcher, bodyRegex: null };
    for (const entry of entries.toReversed()) {
      if (!matchIssueAgainstRule(entry, summaryMatcher)) continue;
      if (
        rule.matcher.bodyRegex !== null &&
        !matchIssueAgainstRule(
          yield* issues.detail({ ...identity(entry), projectId: rule.projectId, brief: true }),
          rule.matcher,
        )
      )
        continue;
      const run = yield* enqueue(rule, rule.id, entry, false);
      if (run) runs.push(run);
    }
    return { runs };
  });
  const triggerRuleNow = Effect.fn("IssueAutoFixService.triggerRuleNow")(
    function* ({ ruleId }: Input<"triggerRuleNow">) {
      const rule = yield* requireRule(ruleId);
      if (!rule.enabled) return yield* invalid("Enable the rule before polling.");
      return yield* poll(rule);
    },
    serial,
    mapFailure,
  );
  const enqueueIssues = Effect.fn("IssueAutoFixService.enqueueIssues")(
    function* (input: Input<"enqueueIssues">) {
      const rule = yield* selectRule(input);
      if ((yield* preferred(rule)) === "blocked")
        return yield* invalid("This host is excluded or a higher priority device is available.");
      const entries = yield* selected(rule, input.issueKeys);
      const runs: IssueAutoFixRun[] = [];
      const batch = new Map<string, readonly IssueSummary[]>();
      for (const issue of entries) {
        const run = yield* enqueue(
          rule,
          input.ruleId ?? null,
          issue,
          true,
          input.skipDebounce ? issue : undefined,
          batch,
        );
        if (run) runs.push(run);
      }
      return { runs };
    },
    serial,
    mapFailure,
  );
  const cancelRun = Effect.fn("IssueAutoFixService.cancelRun")(
    function* ({ runId }: Input<"cancelRun">) {
      const { run, rule } = yield* load(runId);
      if (!active(run) && run.status !== "queued")
        return yield* invalid("Only queued or active runs can be cancelled.");
      yield* workflow.stop(run);
      const released = yield* releaseOwnedClaim(run);
      return yield* save({ ...released, status: "cancelled" }, rule);
    },
    serial,
    mapFailure,
  );
  const retryRun = Effect.fn("IssueAutoFixService.retryRun")(
    function* ({ runId }: Input<"retryRun">) {
      const { run, rule: original } = yield* load(runId);
      if (active(run) || run.status === "queued") return yield* invalid("The run is still active.");
      const rule = run.ruleId ? yield* requireRule(run.ruleId) : original;
      if (rule.projectId !== run.projectId)
        return yield* invalid("The rule belongs to another project.");
      if ((yield* preferred(rule)) === "blocked")
        return yield* invalid("This environment is not allowed to retry the run.");
      // If a previous cancel/failure hit a transient remote outage, release our own claim first.
      if (run.claimRef && run.claimCommitSha) {
        const released = yield* releaseOwnedClaim(run);
        if (released.claimRef !== run.claimRef) yield* save(released, original);
      }
      const issue = yield* issues.detail({ ...run.issue, projectId: run.projectId, refresh: true });
      const retry = yield* enqueue(rule, run.ruleId, issue, true, issue);
      if (!retry) return yield* invalid("Could not retry this run.");
      return retry;
    },
    serial,
    mapFailure,
  );

  const sweep = Effect.fn("IssueAutoFixService.sweep")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      const due = yield* sql<{
        id: string;
      }>`SELECT id FROM issue_autofix_runs WHERE next_check<=${now} ORDER BY next_check,rowid LIMIT 50`;
      const batch = new Map<string, readonly IssueSummary[]>();
      for (const { id } of due) {
        const { run, rule } = yield* load(id);
        const live = run.ruleId ? yield* lookup(run.ruleId) : rule;
        if (!active(run) && run.status !== "queued") {
          if (run.claimRef && run.claimCommitSha) {
            const released = yield* releaseOwnedClaim(run);
            yield* save(released, rule);
          } else {
            yield* sql`UPDATE issue_autofix_runs SET next_check=NULL WHERE id=${id}`;
          }
        } else if (!live || live.projectId !== run.projectId || rule.projectId !== run.projectId) {
          const released = yield* releaseOwnedClaim(run);
          yield* save({ ...released, status: "cancelled" }, rule);
        } else if (run.status === "queued" || run.status === "launching") {
          yield* dispatch(run, live, undefined, batch);
        } else {
          yield* sql`UPDATE issue_autofix_runs SET next_check=${now + 15000} WHERE id=${id}`;
          if (!allowed(live) || !allowed(rule)) continue;
          const next = yield* workflow.observe(run, rule, live).pipe(
            Effect.catch((cause) =>
              Effect.succeed({
                ...run,
                error: isAutoFixError(cause)
                  ? cause.message
                  : "Could not update the pull request. Retrying.",
              }),
            ),
          );
          const terminalClaimRelease =
            next.status === "cancelled" ||
            next.status === "failed" ||
            next.status === "merged" ||
            next.status === "closed";
          const finalized = terminalClaimRelease ? yield* releaseOwnedClaim(next) : next;
          if (
            finalized.status !== run.status ||
            finalized.error !== run.error ||
            finalized.checksState !== run.checksState ||
            finalized.claimRef !== run.claimRef ||
            (finalized.observedChecksHeadShas ?? []).join(",") !==
              (run.observedChecksHeadShas ?? []).join(",")
          )
            yield* save(finalized, rule);
        }
      }
      const rules = yield* sql<{
        snapshot: string;
      }>`SELECT snapshot FROM issue_autofix_rules WHERE enabled=1 AND next_poll<=${now} ORDER BY next_poll LIMIT 20`;
      for (const row of rules) {
        const rule = yield* decodeRule(row.snapshot);
        yield* sql`UPDATE issue_autofix_rules SET next_poll=${now + rule.pollIntervalSeconds * 1000} WHERE id=${rule.id}`;
        yield* poll(rule).pipe(
          Effect.catch(() =>
            Effect.logWarning("Issue automation poll failed", { ruleId: rule.id }),
          ),
        );
      }
    },
    serial,
    mapFailure,
  );
  return IssueAutoFixService.of({
    peerStatus,
    listRules,
    upsertRule,
    deleteRule,
    setRuleEnabled,
    listRuns,
    testMatch,
    triggerRuleNow,
    enqueueIssues,
    cancelRun,
    retryRun,
    sweep,
  });
});
export const layer = Layer.effect(IssueAutoFixService, make);
export const worker = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* IssueAutoFixService;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("issue-auto-fix", service.sweep());
  }),
).pipe(Layer.provide(Scheduler.layer));
