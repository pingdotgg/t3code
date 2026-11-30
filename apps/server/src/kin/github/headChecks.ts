import { type KinOrgId, KinPersonId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { WEEK_MS } from "../durations.ts";
import { escapeMarkdown } from "../lead/routines.ts";
import { KinRecords, type Writer } from "../work/KinRecords.ts";
import { FAILED, KinGitHubApi } from "./GitHubWatch.ts";

const decodeRuns = Schema.decodeUnknownOption(
  Schema.Struct({
    total_count: Schema.optional(Schema.Int),
    check_runs: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        status: Schema.String,
        conclusion: Schema.NullOr(Schema.String),
      }),
    ),
  }),
);
const decodeActions = Schema.decodeUnknownOption(Schema.Struct({ enabled: Schema.Boolean }));

export type HeadChecks =
  | {
      readonly _tag: "done";
      readonly passed: number;
      readonly failed: readonly string[];
      readonly failedCount?: number;
    }
  | { readonly _tag: "running"; readonly done: number; readonly total: number }
  | { readonly _tag: "none" }
  | { readonly _tag: "unavailable" };

export const checksAt = Effect.fn("KinGitHubChecks.at")(
  function* (
    _orgId: KinOrgId,
    repo: string,
    headSha: string,
  ): Effect.fn.Return<HeadChecks, never, KinGitHubApi> {
    const api = yield* KinGitHubApi;
    const answer = yield* api.call({
      path: `repos/${repo}/commits/${headSha}/check-runs?per_page=100`,
    });
    if (answer.status !== 200 || answer.truncated) return { _tag: "unavailable" };
    const decoded = decodeRuns(answer.body);
    if (Option.isNone(decoded)) return { _tag: "unavailable" };
    const { check_runs: runs, total_count: total = runs.length } = decoded.value;
    if (total !== runs.length) return { _tag: "unavailable" };
    if (total === 0) return { _tag: "none" };
    const done = runs.filter((run) => run.status === "completed").length;
    if (done !== total) return { _tag: "running", done, total };
    const passed = runs.filter((run) => run.conclusion === "success").length;
    const failed = runs.filter((run) => FAILED.has(run.conclusion ?? "")).map((run) => run.name);
    return {
      _tag: "done",
      passed,
      failed: failed.slice(0, 20),
      ...(failed.length > 20 ? { failedCount: failed.length } : {}),
    };
  },
  Effect.catchDefect(() => Effect.succeed<HeadChecks>({ _tag: "unavailable" })),
);

// A check's name can come from an outsider's own workflow file.
const NAME_MAX = 80;

export const checksLine = (checks: HeadChecks, headSha: string) => {
  const at = `Checks at ${headSha.slice(0, 7)}:`;
  switch (checks._tag) {
    case "done": {
      if (checks.failed.length === 0) return `${at} ${checks.passed} passed.`;
      const names = checks.failed
        .map((name) => {
          const one = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
          const chars = [...one];
          return escapeMarkdown(
            chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join("")}…` : one,
          );
        })
        .join(", ");
      return `${at} ${checks.passed} passed, ${checks.failedCount ?? checks.failed.length} failed (${names}).`;
    }
    case "running":
      return `${at} ${checks.done} of ${checks.total} finished; this review didn't wait for the rest.`;
    case "none":
      return `${at} none ran on this change.`;
    case "unavailable":
      return `${at} Kin couldn't read them.`;
  }
};

export const CHECKS_OFFER =
  "This repository has no checks set up, so no tests ran. I can open a pull request that adds them so they run on GitHub; say if you want it.";

const seenKey = (repo: string) => `checks-seen:${repo.toLowerCase()}`;
const writer: Writer = { actor: { _tag: "system" }, via: "github" };

/** Returns whether the observation supports an offer in chat, before claiming it there. */
export const checksFollowUp = Effect.fn("KinGitHubChecks.followUp")(
  function* (input: {
    readonly orgId: KinOrgId;
    readonly agentId: string;
    readonly repo: string;
    readonly headSha: string;
    readonly checks: HeadChecks;
  }) {
    const { orgId, repo, checks, headSha } = input;
    const sql = yield* SqlClient.SqlClient;
    const records = yield* Effect.serviceOption(KinRecords);
    const key = seenKey(repo);
    const slug = repo.toLowerCase();
    const origin = `checks-off:${slug}`;
    const seen = checks._tag === "done" || checks._tag === "running";
    const disabled = seen
      ? false
      : yield* Effect.gen(function* () {
          const api = yield* KinGitHubApi;
          const answer = yield* api.call({ path: `repos/${repo}/actions/permissions` });
          if (answer.status !== 200 || answer.truncated) return false;
          return Option.exists(decodeActions(answer.body), (permissions) => !permissions.enabled);
        }).pipe(Effect.catchDefect(() => Effect.succeed(false)));

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (seen) {
          yield* sql`INSERT INTO kin_github_handled (org_id, trigger_key, repo, number, outcome, at)
          VALUES (${orgId}, ${key}, ${slug}, 0, 'checks-seen', ${now})
          ON CONFLICT (org_id, trigger_key) DO UPDATE SET at = MAX(at, excluded.at)`;
          if (Option.isSome(records)) {
            const [task] = yield* sql<{
              key: string;
              notes: string;
            }>`SELECT key, notes FROM kin_records
            WHERE org_id = ${orgId} AND register_id = 'work' AND origin_key = ${origin}
              AND state NOT IN ('done', 'dropped')`;
            if (task !== undefined) {
              const note = `Checks ran again on ${headSha.slice(0, 7)}.`;
              yield* records.value.update(orgId, writer, task.key, {
                state: "done",
                notes: task.notes === "" ? note : `${task.notes}\n\n${note}`,
              });
            }
          }
          return false;
        }

        const [last] = yield* sql<{ at: number }>`SELECT at FROM kin_github_handled
        WHERE org_id = ${orgId} AND trigger_key = ${key}`;
        const wentQuiet = checks._tag === "none" && last !== undefined && last.at < now - WEEK_MS;
        if (!disabled && !wentQuiet) return checks._tag === "none" && last === undefined;
        if (Option.isNone(records)) return false;
        const [existing] = yield* sql`SELECT 1 FROM kin_records
        WHERE org_id = ${orgId} AND origin_key = ${origin}`;
        if (existing !== undefined) return false;
        const [owner] = yield* sql<{ personId: string }>`SELECT owner_person_id AS "personId"
        FROM kin_agents WHERE org_id = ${orgId} AND agent_id = ${input.agentId}`;
        if (owner === undefined) return false;
        yield* records.value.create(orgId, writer, {
          list: "work",
          originKey: origin,
          title: `Checks are off on ${repo}: tests aren't running on changes`,
          owner: { _tag: "person", personId: KinPersonId.make(owner.personId) },
          links: [
            {
              kind: "url",
              relation: "source",
              target: `https://github.com/${repo}/settings/actions`,
            },
          ],
        });
        return false;
      }),
    );
  },
  Effect.catch((error) =>
    Effect.logWarning("Kin couldn't update the checks follow-up", { error: error._tag }).pipe(
      Effect.as(false),
    ),
  ),
);

export const claimChecksOffer = Effect.fn("KinGitHubChecks.claimOffer")(function* (
  orgId: KinOrgId,
  repo: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const slug = repo.toLowerCase();
  const now = yield* Clock.currentTimeMillis;
  const rows =
    yield* sql`INSERT INTO kin_github_handled (org_id, trigger_key, repo, number, outcome, at)
    SELECT ${orgId}, ${`checks-offered:${slug}`}, ${slug}, 0, 'checks-offered', ${now}
    WHERE NOT EXISTS (
      SELECT 1 FROM kin_github_handled WHERE org_id = ${orgId} AND trigger_key = ${seenKey(repo)}
    )
    ON CONFLICT (org_id, trigger_key) DO NOTHING RETURNING trigger_key`;
  return rows.length > 0;
});
