import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type PullRequestListInput, PullRequestListResult } from "@t3tools/contracts/pullRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readStoredText, storedKeys, writeStoredText } from "../lib/storage.ts";

// apps/web's pull request list snapshots (state/pullRequests.ts), shared by both apps on this
// origin: each environment's first page per list scope, so a cold start shows the list at once.
const LIST_SCOPE_INDEX_KEY = "t3.pullRequests.listScopes";
const LIST_SCOPE_KEY_PREFIX = "t3.pullRequests.listScope:";
const LEGACY_SNAPSHOT_KEY_PREFIX = "t3.pullRequests.list:";
const LIST_ANSWER_MAX_ENTRIES = 99;
/**
 * A scope holds a page of rows per environment, so only the scopes visited most recently are
 * kept. Eviction drops a whole scope, never one environment's answer.
 */
const LIST_SCOPE_MAX_KEPT = 8;

const listScopeCodec = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.toCodecJson(PullRequestListResult)),
);
const decodeListScope = Schema.decodeUnknownOption(listScopeCodec);
const encodeListScope = Schema.encodeOption(listScopeCodec);
const decodeListScopeIndex = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/**
 * apps/web's listScopeKey. The project assignment is left out: each environment's answer covers
 * only its assigned projects, so the scope's answers together still cover the whole scope.
 */
const listScopeKey = ({ projectIds: _projectIds, ...scope }: PullRequestListInput) =>
  `${LIST_SCOPE_KEY_PREFIX}${JSON.stringify(scope)}`;

const readListScope = (key: string): Record<string, PullRequestListResult> =>
  Option.getOrElse(decodeListScope(readStoredText(key)), () => ({}));

let swept = false;
/** apps/web drops the single composite snapshot this replaced, once per page. */
const sweepLegacySnapshots = () => {
  if (swept) return;
  swept = true;
  for (const key of storedKeys()) {
    if (key.startsWith(LEGACY_SNAPSHOT_KEY_PREFIX)) writeStoredText(key, null);
  }
};

/**
 * apps/web's rememberPullRequestListAnswer: keeps an environment's first unsearched page for a
 * cold start. Failures and cursors are dropped, as they describe the moment of the read.
 */
export function rememberPullRequestListAnswer(
  environmentId: EnvironmentId,
  input: PullRequestListInput,
  answer: PullRequestListResult,
): void {
  if (input.query !== undefined || input.cursors !== undefined) return;
  if (input.limit !== undefined && input.limit > LIST_ANSWER_MAX_ENTRIES) return;
  const key = listScopeKey(input);
  sweepLegacySnapshots();
  const scope = readListScope(key);
  // An answer for some projects replaces only their rows.
  const assigned = input.projectIds === undefined ? undefined : new Set(input.projectIds);
  const retained =
    assigned === undefined
      ? []
      : (scope[environmentId]?.entries ?? []).filter((entry) => !assigned.has(entry.projectId));
  const encoded = encodeListScope({
    ...scope,
    [environmentId]: {
      ...answer,
      // The fresh rows come first, so retained rows only fill what is left of the page.
      entries: [...answer.entries, ...retained].slice(0, LIST_ANSWER_MAX_ENTRIES),
      errors: [],
      nextCursors: {},
    },
  });
  if (Option.isNone(encoded)) return;
  const index = Option.getOrElse(
    decodeListScopeIndex(readStoredText(LIST_SCOPE_INDEX_KEY)),
    (): ReadonlyArray<string> => [],
  );
  const kept = [key, ...index.filter((held) => held !== key)];
  for (const evicted of kept.slice(LIST_SCOPE_MAX_KEPT)) writeStoredText(evicted, null);
  writeStoredText(key, encoded.value);
  writeStoredText(LIST_SCOPE_INDEX_KEY, JSON.stringify(kept.slice(0, LIST_SCOPE_MAX_KEPT)));
}

/**
 * apps/web's restorePullRequestList: the kept answers of `environmentIds`, the machines the list
 * reads now, in that order. One without a kept answer is left out.
 */
export const restorePullRequestListAnswers = (
  input: PullRequestListInput,
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<readonly [EnvironmentId, PullRequestListResult]> => {
  const scope = readListScope(listScopeKey(input));
  return environmentIds.flatMap((environmentId) => {
    const answer = scope[environmentId];
    return answer === undefined ? [] : [[environmentId, answer] as const];
  });
};
