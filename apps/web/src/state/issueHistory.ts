import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import {
  ISSUE_HISTORY_MAX_ITEMS,
  type EnvironmentId,
  type IssueHistory,
  type IssueHistoryInput,
  type IssueScopeRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { issueChildrenKey } from "./issueChildrenKey";
import { issueEnvironment } from "./issues";

/** Items asked about per request, so a board fills in as batches answer. */
const HISTORY_BATCH = 25;

export interface IssueHistoryRead {
  /** By `issueHistoryKey`. */
  readonly byKey: ReadonlyMap<string, IssueHistory>;
  readonly isLoading: boolean;
  /** Every batch failed, so there is no history to show. */
  readonly failed: boolean;
  /** Items asked about, and how many of them have no readable history. */
  readonly asked: number;
  readonly unavailable: number;
}

const NOTHING: IssueHistoryRead = {
  byKey: new Map(),
  isLoading: false,
  failed: false,
  asked: 0,
  unavailable: 0,
};

/** Where an item's history is found in `useBoardHistory`'s map. */
export function issueHistoryKey(entry: EnvironmentIssueEntry): string {
  return issueChildrenKey(entry.environmentId, entry, entry.key);
}

type ScopeTarget = IssueScopeRef & { readonly environmentId: EnvironmentId };
interface HistoryTarget {
  readonly scope: ScopeTarget;
  readonly batches: ReadonlyArray<IssueHistoryInput["items"]>;
}

/**
 * The batches to ask for: Azure DevOps rows only, the first ones given up to the contract's cap,
 * then per scope by ascending id so a board that loads more appends batches instead of
 * reshuffling them.
 */
export function historyTargets(
  rows: ReadonlyArray<EnvironmentIssueEntry>,
): ReadonlyArray<HistoryTarget> {
  const scopes = new Map<string, { scope: ScopeTarget; items: Map<string, string> }>();
  let total = 0;
  for (const row of rows) {
    if (row.tracker !== "azure-devops") continue;
    if (total >= ISSUE_HISTORY_MAX_ITEMS) break;
    const id = JSON.stringify([row.environmentId, row.projectId, row.host, row.scope]);
    let target = scopes.get(id);
    if (target === undefined) {
      target = {
        scope: {
          environmentId: row.environmentId,
          projectId: row.projectId,
          tracker: row.tracker,
          host: row.host,
          scope: row.scope,
        },
        items: new Map(),
      };
      scopes.set(id, target);
    }
    if (target.items.has(row.key)) continue;
    target.items.set(row.key, row.updatedAt);
    total += 1;
  }
  return [...scopes.values()].map(({ scope, items }) => {
    const all = [...items]
      .map(([key, changedAt]) => ({ key, changedAt }))
      .toSorted((left, right) => Number(left.key) - Number(right.key));
    const batches: Array<IssueHistoryInput["items"]> = [];
    for (let index = 0; index < all.length; index += HISTORY_BATCH) {
      batches.push(all.slice(index, index + HISTORY_BATCH));
    }
    return { scope, batches };
  });
}

const histories = Atom.family((key: string) =>
  Atom.make((get): IssueHistoryRead => {
    const targets = JSON.parse(key) as ReadonlyArray<HistoryTarget>;
    const byKey = new Map<string, IssueHistory>();
    let isLoading = false;
    let batches = 0;
    let failedBatches = 0;
    let asked = 0;
    let unavailable = 0;
    for (const { scope, batches: scopeBatches } of targets) {
      const { environmentId, ...ref } = scope;
      for (const items of scopeBatches) {
        batches += 1;
        asked += items.length;
        const result = get(issueEnvironment.history({ environmentId, input: { ...ref, items } }));
        isLoading ||= result.waiting || AsyncResult.isInitial(result);
        if (AsyncResult.isFailure(result)) {
          failedBatches += 1;
          unavailable += items.length;
          continue;
        }
        const answer = selectEnvironmentQueryData(result);
        if (answer === null) continue;
        unavailable += answer.unavailable.length;
        for (const history of answer.items) {
          byKey.set(issueChildrenKey(environmentId, ref, history.key), history);
        }
      }
    }
    return {
      byKey,
      isLoading,
      failed: batches > 0 && failedBatches === batches,
      asked,
      unavailable,
    };
  }).pipe(Atom.withLabel(`issues:history:${key}`)),
);

const empty = Atom.make(NOTHING).pipe(Atom.withLabel("issues:history:empty"));

/**
 * The history of the board's Azure DevOps items, read while the board is shown. Rows come in
 * priority order: past the cap, the last ones go without.
 */
export function useBoardHistory(
  rows: ReadonlyArray<EnvironmentIssueEntry>,
  enabled: boolean,
): IssueHistoryRead {
  const targets = enabled ? historyTargets(rows) : [];
  return useAtomValue(targets.length === 0 ? empty : histories(JSON.stringify(targets)));
}
