import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import { turnChanges } from "@t3tools/client-runtime/state/thread-repositories";
import { EnvironmentThreads } from "@t3tools/client-runtime/state/threads";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { isThreadActiveStatus } from "../../model.ts";

// apps/web's useProactivePanels: the right panel opens on its own on a turn's diff or the thread's
// pull requests. Each thread's offers are kept in apps/web's right-panel store record, so a tab
// the user closed stays closed on a revisit.

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : {};

type OfferField = "proactiveDiffTurnId" | "proactivePullRequestsKey" | "proactiveSubagentsKey";

/** The offer `threadKey`'s panel last made of `field`, as apps/web's store keeps it. */
export const proactiveOfferIn = (
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
  field: OfferField,
): string | null => {
  const value = recordOf(recordOf(recordOf(store.state).byThreadKey)[threadKey])[field];
  return typeof value === "string" ? value : null;
};

/** The right-panel store with `threadKey`'s offer of `field` recorded, every other field kept. */
export function withProactiveOffer(
  store: Readonly<Record<string, unknown>>,
  threadKey: string,
  field: OfferField,
  value: string,
): Readonly<Record<string, unknown>> {
  const state = recordOf(store.state);
  const byThreadKey = recordOf(state.byThreadKey);
  return {
    ...store,
    state: {
      ...state,
      byThreadKey: {
        ...byThreadKey,
        [threadKey]: { ...recordOf(byThreadKey[threadKey]), [field]: value },
      },
    },
  };
}

const subagentsKeyIds = (key: string | null) =>
  key === null ? [] : key.split(",").filter((entry) => entry.length > 0);

/**
 * apps/web rightPanelStore subagentsKeyAlreadySeen: every child in `next` was offered, by any of
 * its records (a follow-up adds a record to an entry already offered).
 */
export function subagentsKeyAlreadySeen(seen: string | null, next: string): boolean {
  const nextIds = subagentsKeyIds(next);
  if (nextIds.length === 0) return true;
  const seenIds = new Set(subagentsKeyIds(seen).flatMap((entry) => entry.split("|")));
  return nextIds.every((entry) => entry.split("|").some((id) => seenIds.has(id)));
}

/** apps/web mergeSubagentsKeys: every record offered so far, so a seen child stays seen. */
export const mergeSubagentsKeys = (seen: string | null, next: string): string =>
  [
    ...new Set(
      [...subagentsKeyIds(seen), ...subagentsKeyIds(next)].flatMap((entry) => entry.split("|")),
    ),
  ]
    .toSorted()
    .join(",");

/** apps/web's proactivePullRequestsKey: the thread's visible pull requests, as one key. */
export function pullRequestsOffer(links: ReadonlyArray<ThreadPullRequestLink>) {
  const visible = visibleThreadPullRequests(links);
  if (visible.length === 0) return null;
  return {
    key: JSON.stringify(
      visible.map((link) => [link.host, link.repository, link.number] as const).toSorted(),
    ),
    links: visible,
  };
}

/** apps/web resolveProactiveTurnDiffAction: a turn worth showing changed 3 files or 50 lines. */
export function turnDiffWorthShowing(
  projection: Pick<OrchestrationV2ThreadProjection, "checkpoints" | "checkpointScopes">,
  runId: RunId,
): boolean {
  const summary = deriveThreadCheckpointSummaries({ ...projection, messages: [] }).find(
    (candidate) => candidate.runId === runId,
  );
  if (summary === undefined) return false;
  if (
    summary.repositories === undefined &&
    (summary.status !== "ready" || summary.files.length === 0)
  ) {
    return false;
  }
  const { totals } = turnChanges(summary);
  return totals.count >= 3 || totals.additions + totals.deletions >= 50;
}

/** What the thread's latest run says about a proactive diff. */
export type RunObservation =
  | { readonly _tag: "Running"; readonly runId: RunId }
  | { readonly _tag: "Completed"; readonly runId: RunId };

function observeRun(projection: OrchestrationV2ThreadProjection): RunObservation | null {
  const active = projection.runs.find((run) => isThreadActiveStatus(run.status));
  if (active !== undefined) return { _tag: "Running", runId: active.id };
  const latest = projection.runs.reduce<(typeof projection.runs)[number] | null>(
    (best, run) => (best === null || run.ordinal > best.ordinal ? run : best),
    null,
  );
  // A turn's checkpoint can land after it completes; it is offered once it shows.
  return latest !== null &&
    latest.status === "completed" &&
    turnDiffWorthShowing(projection, latest.id)
    ? { _tag: "Completed", runId: latest.id }
    : null;
}

/**
 * The thread's runs as the proactive diff reads them: each run that starts, then each completed
 * run whose diff is worth showing. Empty where the environment's thread state isn't available.
 */
export const proactiveRunObservations = (environmentId: EnvironmentId, threadId: ThreadId) =>
  Stream.unwrap(
    Effect.map(Effect.serviceOption(EnvironmentThreads.EnvironmentThreads), (threads) =>
      Option.match(threads, {
        onNone: () => Stream.empty,
        onSome: (service) =>
          service.changes({ environmentId, threadId }).pipe(
            Stream.map((state) => Option.getOrNull(state.data)),
            Stream.filter((projection) => projection !== null),
            Stream.map(observeRun),
            Stream.filter((observation) => observation !== null),
            Stream.changesWith((a, b) => a._tag === b._tag && a.runId === b.runId),
          ),
      }),
    ),
  );
