import { findProjectOnChangeRequestHost } from "@t3tools/client-runtime/change-request-links";
import {
  mergePullRequestLists,
  type EnvironmentPullRequestEntry,
  type MergedPullRequestList,
} from "@t3tools/client-runtime/pull-request-list-merge";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  applyPullRequestSummaryEdits,
  acceptsObservedMergeability,
  comparePullRequestSummaries,
  createLinkedPullRequestSummaryAtomFamily,
  newestPullRequestSummary,
  createPullRequestEnvironmentAtoms,
  createPullRequestStackAtomFamily,
  editHeldPullRequestListEntries,
  heldPullRequestListEntriesAtom,
  pullRequestPendingEditsFor,
  pullRequestHostAnswer,
  type PullRequestPendingEdit,
} from "@t3tools/client-runtime/state/pull-requests";
import { isAwaitingAnswer } from "@t3tools/client-runtime/state/runtime";

export { newestPullRequestSummary };
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  PullRequestListResult,
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestCheck,
  type PullRequestChecksState,
  type PullRequestFilesViewedResult,
  type PullRequestListInput,
  type PullRequestFilterOptionsInput,
  type PullRequestListStatsInput,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestRef,
  type PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  resolveThreadPullRequestBadge,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import { useMessages } from "gt-react";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { EnvironmentPullRequestStat } from "../components/pullRequest/pullRequestList.logic";
import {
  UNDATED_PULL_REQUEST_UPDATED_AT,
  readPullRequestDetailSnapshot,
  writePullRequestDetailSnapshot,
} from "../components/pullRequest/pullRequestSnapshotStorage";
import { pullRequestChecksState } from "../components/pullRequest/pullRequestPresentation";
import { useGuideRunStore } from "../components/pullRequest/guide/guideRunStore";
import { formatEnvironmentQueryError } from "./query";
import { environmentProjects } from "./projects";
import { environmentThreadShells } from "./threads";

export interface ObservedPullRequestSummary {
  readonly summary: PullRequestSummary;
  /** Client arrival time, the only ordering older servers leave us for same-dated snapshots. */
  readonly observedAt: number;
  readonly rows?: ObservedPullRequestChecks["rows"];
}

/** A stored snapshot carries no edit, so a shared summary dated the same wins over it. */
export function newestDisplayedPullRequestSummary(
  detail: PullRequestSummary | null,
  fromSnapshot: boolean,
  shared: PullRequestSummary | null,
  reference: PullRequestRef,
  edits: ReadonlyArray<PullRequestPendingEdit>,
): PullRequestSummary | null {
  // With no shared summary the snapshot is all there is, and no answer applied its edits yet.
  return applyPullRequestSummaryEdits(
    reference,
    fromSnapshot
      ? newestPullRequestSummary(detail, shared)
      : newestPullRequestSummary(shared, detail),
    edits,
  );
}

export function pullRequestListEntryToSummary(entry: PullRequestListEntry): PullRequestSummary {
  return {
    provider: entry.provider,
    projectId: entry.projectId,
    repository: entry.repository,
    number: entry.number,
    title: entry.title,
    url: entry.url,
    state: entry.state,
    isDraft: entry.isDraft,
    headBranch: entry.headBranch,
    baseBranch: entry.baseBranch,
    updatedAt: entry.updatedAt,
    ...(entry.observedAt === undefined ? {} : { observedAt: entry.observedAt }),
    author: entry.author,
    ...(entry.reviewDecision === undefined ? {} : { reviewDecision: entry.reviewDecision }),
    ...(entry.checksState === undefined ? {} : { checksState: entry.checksState }),
    mergeability: entry.mergeability,
  };
}

function projectRepositoryIdentity(
  get: <A>(atom: Atom.Atom<A>) => A,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
) {
  return get(environmentProjects.projectAtom(scopeProjectRef(environmentId, reference.projectId)))
    ?.repositoryIdentity;
}

export function pullRequestObservationReference(
  reference: PullRequestRef,
  identity: RepositoryIdentity | null | undefined,
): PullRequestRef {
  const host = identity?.provider
    ? sourceControlClients.changeRequestHost(identity, identity.provider)
    : null;
  const selector = identity?.provider
    ? sourceControlClients.get(identity.provider).repositorySelector?.(identity)
    : undefined;
  if (selector !== undefined && !reference.repository.includes("/")) {
    if (
      selector?.toLowerCase() !== reference.repository.toLowerCase() ||
      (reference.host !== undefined && reference.host.toLowerCase() !== host)
    )
      return reference;
    const [projectHost, ...path] = identity?.canonicalKey.split("/") ?? [];
    if (projectHost && path.length > 0) {
      return { ...reference, host: projectHost, repository: path.join("/") };
    }
  }
  return host === null || reference.host !== undefined ? reference : { ...reference, host };
}

const summaryKeys = new WeakMap<
  PullRequestRef,
  { readonly environmentId: EnvironmentId; readonly key: string }
>();

// Every list change asks for each row's key, and canonicalizing the repository costs far more
// than the rest of that read.
function pullRequestSummaryKey(environmentId: EnvironmentId, reference: PullRequestRef): string {
  const known = summaryKeys.get(reference);
  if (known?.environmentId === environmentId) return known.key;
  const key = JSON.stringify([
    environmentId,
    reference.projectId,
    reference.host === undefined
      ? [reference.repository.toLowerCase(), reference.number]
      : threadPullRequestKeyOf({ ...reference, host: reference.host }),
  ]);
  summaryKeys.set(reference, { environmentId, key });
  return key;
}

function checkoutObservationKey(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): string {
  return pullRequestSummaryKey(
    environmentId,
    pullRequestObservationReference(
      reference,
      projectRepositoryIdentity((atom) => registry.get(atom), environmentId, reference),
    ),
  );
}

export function newestPullRequestObservation(
  current: ObservedPullRequestSummary | null,
  incoming: ObservedPullRequestSummary | null,
): ObservedPullRequestSummary | null {
  if (current === null) return incoming;
  if (incoming === null) return current;
  let order = comparePullRequestSummaries(current.summary, incoming.summary);
  if (
    order === 0 &&
    current.summary.observedAt === undefined &&
    incoming.summary.observedAt === undefined
  ) {
    order = incoming.observedAt - current.observedAt;
  }
  if (!(order > 0)) return current;
  // A sparse summary must not erase known status, or carry old detail stats into a new list read.
  return {
    ...incoming,
    summary: {
      ...incoming.summary,
      isDraft: incoming.summary.isDraft ?? current.summary.isDraft,
      mergeability: incoming.summary.mergeability ?? current.summary.mergeability,
      reviewDecision:
        incoming.summary.reviewDecision === undefined
          ? current.summary.reviewDecision
          : incoming.summary.reviewDecision,
      checksState:
        incoming.summary.checksState === undefined
          ? current.summary.checksState
          : incoming.summary.checksState,
    },
  };
}

export interface ObservedPullRequestChecks {
  readonly checksState: PullRequestChecksState | null;
  /** Server read time, when the server reports one. */
  readonly readAt: number | undefined;
  /** Client arrival time. */
  readonly observedAt: number;
  /** Shows which required checks are unreported; absent when the read cannot tell. */
  readonly rows?: ReadonlyArray<PullRequestCheck> | undefined;
}

/**
 * Checks are reread far more often than the rest of a pull request, so they keep their own
 * freshness: a checks read must not carry old metadata forward, and a list read must not take
 * back newer checks.
 */
export interface PullRequestObservations {
  readonly metadata: ObservedPullRequestSummary | null;
  readonly checks: ObservedPullRequestChecks | null;
  /** The newest read with rows. A list can be newer than it and still know less. */
  readonly checkRows?: ObservedPullRequestChecks | null;
}

const noObservations: PullRequestObservations = { metadata: null, checks: null };

const pullRequestObservationsAtom = Atom.family((key: string) =>
  Atom.make<PullRequestObservations>(noObservations).pipe(
    Atom.setIdleTTL(5 * 60_000),
    Atom.withLabel(`web-pull-requests:observations:${key}`),
  ),
);

// Checks poll independently and should not regroup the list.
const observedMetadataAtom = Atom.family((key: string) =>
  Atom.make((get) => get(pullRequestObservationsAtom(key)).metadata?.summary),
);

const observedMergeabilityRows = new WeakMap<
  PullRequestListEntry,
  WeakMap<PullRequestSummary, PullRequestListEntry>
>();

// A detail read can settle a conflict while the page still holds an older list or continuation.
export function withObservedMergeability<Entry extends PullRequestListEntry>(
  get: <A>(atom: Atom.Atom<A>) => A,
  environmentId: EnvironmentId,
  entry: Entry,
): Entry {
  if (entry.state !== "open") return entry;
  const reference = entry.repository.includes("/")
    ? entry
    : pullRequestObservationReference(entry, projectRepositoryIdentity(get, environmentId, entry));
  const summary = get(observedMetadataAtom(pullRequestSummaryKey(environmentId, reference)));
  if (summary?.mergeability === undefined || !acceptsObservedMergeability(entry, summary)) {
    return entry;
  }
  // The same row for the same observation, so list readers can compare rows by identity.
  let bySummary = observedMergeabilityRows.get(entry);
  if (bySummary === undefined) {
    bySummary = new WeakMap();
    observedMergeabilityRows.set(entry, bySummary);
  }
  let row = bySummary.get(summary) as Entry | undefined;
  if (row === undefined) {
    row = { ...entry, mergeability: summary.mergeability };
    bySummary.set(summary, row);
  }
  return row;
}

type HeldRows = ReadonlyMap<string, EnvironmentPullRequestEntry>;

interface HeldBatch {
  readonly environmentId: EnvironmentId;
  readonly shared: boolean;
  readonly rows: Map<string, EnvironmentPullRequestEntry>;
}

interface HeldRowReader {
  readonly rows: Atom.Atom<HeldRows>;
  readonly key: string;
}

const heldRowReaders = new WeakMap<EnvironmentPullRequestEntry, Map<string, HeldRowReader>>();

function heldRowsAtom(
  environmentId: EnvironmentId,
  input: PullRequestListInput,
  held: HeldRows,
): Atom.Atom<HeldRows> {
  const reader = heldPullRequestListEntriesAtom(
    environmentId,
    // Held rows are never read again. As a continuation page, a reply that brings a removed row
    // back cannot reset the others to what the host first said.
    { ...input, cursors: {} },
    Array.from(held.values()),
  );
  return Atom.make((get) => {
    const previous = Option.getOrElse(get.self<HeldRows>(), () => held);
    const shown = AsyncResult.getOrElse(get(reader), () => []);
    return new Map(
      shown.map((row) => {
        const key = pullRequestSummaryKey(environmentId, row);
        const before = previous.get(key) ?? held.get(key);
        // A reply that moves rows can copy the unchanged ones; readers compare them by identity.
        const unchanged =
          before !== undefined && row !== before && JSON.stringify(row) === JSON.stringify(before);
        return [key, unchanged ? before : row];
      }),
    );
  });
}

/**
 * Held rows with edits in flight, accepted edits and action replies applied, without the rows that
 * left the listing. Rows first read together share a reader, and each row object keeps its reader
 * across refreshes and appended pages.
 */
export function readHeldPullRequestListEntries(
  get: <A>(atom: Atom.Atom<A>) => A,
  input: PullRequestListInput,
  entries: ReadonlyArray<EnvironmentPullRequestEntry>,
): ReadonlyArray<EnvironmentPullRequestEntry> {
  const inputKey = JSON.stringify(input);
  const arrived = entries.filter((entry) => !heldRowReaders.get(entry)?.has(inputKey));
  const listed = new Set(editHeldPullRequestListEntries(input, arrived, () => []));
  const batches: Array<HeldBatch> = [];
  for (const entry of new Set(arrived)) {
    const { environmentId } = entry;
    const key = pullRequestSummaryKey(environmentId, entry);
    // A second copy of a pull request reads apart, and so does a row the filters leave out now:
    // an accepted edit to another row in its batch would drop it for good.
    const shared = listed.has(entry);
    let batch = batches.find(
      (held) =>
        shared && held.shared && held.environmentId === environmentId && !held.rows.has(key),
    );
    if (batch === undefined) {
      batch = { environmentId, shared, rows: new Map() };
      batches.push(batch);
    }
    batch.rows.set(key, entry);
  }
  for (const batch of batches) {
    const rows = heldRowsAtom(batch.environmentId, input, batch.rows);
    for (const [key, entry] of batch.rows) {
      const readers = heldRowReaders.get(entry) ?? new Map<string, HeldRowReader>();
      heldRowReaders.set(entry, readers.set(inputKey, { rows, key }));
    }
  }
  const read = new Map<Atom.Atom<HeldRows>, HeldRows>();
  return entries.flatMap((entry) => {
    const reader = heldRowReaders.get(entry)?.get(inputKey);
    if (reader === undefined) return [];
    const rows = read.get(reader.rows) ?? get(reader.rows);
    read.set(reader.rows, rows);
    return rows.get(reader.key) ?? [];
  });
}

function isNewerChecksRead(
  previous: ObservedPullRequestChecks | null | undefined,
  incoming: ObservedPullRequestChecks,
): boolean {
  return (
    previous == null ||
    (previous.readAt !== undefined && incoming.readAt !== undefined
      ? incoming.readAt >= previous.readAt
      : incoming.observedAt >= previous.observedAt)
  );
}

export function observePullRequestChecks(
  current: PullRequestObservations,
  incoming: ObservedPullRequestChecks,
): PullRequestObservations {
  const newer = isNewerChecksRead(current.checks, incoming);
  const newerRows = incoming.rows !== undefined && isNewerChecksRead(current.checkRows, incoming);
  if (!newer && !newerRows) return current;
  return {
    ...current,
    ...(newer ? { checks: incoming } : {}),
    ...(newerRows ? { checkRows: incoming } : {}),
  };
}

// The host's rollup passes while a required check has yet to report.
function observedChecksState({ checks, checkRows }: PullRequestObservations) {
  return checks?.checksState === "passing" &&
    checkRows?.checksState !== "passing" &&
    checkRows?.rows?.some((check) => check.unreported)
    ? "pending"
    : checks?.checksState;
}

export function observePullRequestMetadata(
  current: PullRequestObservations,
  incoming: ObservedPullRequestSummary,
): PullRequestObservations {
  const metadata = newestPullRequestObservation(current.metadata, incoming);
  const next = metadata === current.metadata ? current : { ...current, metadata };
  const { checksState } = incoming.summary;
  return checksState === undefined
    ? next
    : observePullRequestChecks(next, {
        checksState,
        readAt: incoming.summary.observedAt,
        observedAt: incoming.observedAt,
        rows: incoming.rows,
      });
}

const summariesWithChecks = new WeakMap<PullRequestSummary, PullRequestSummary>();

/**
 * One object per metadata and checks state: checks are reread often, and every sidebar row on the
 * pull request re-renders for a new summary.
 */
export function observedPullRequestSummary(
  observations: PullRequestObservations,
): PullRequestSummary | null {
  const { metadata } = observations;
  if (metadata === null) return null;
  const checksState = observedChecksState(observations);
  if (checksState === undefined) return metadata.summary;
  const cached = summariesWithChecks.get(metadata.summary);
  if (cached?.checksState === checksState) return cached;
  const summary = { ...metadata.summary, checksState };
  summariesWithChecks.set(metadata.summary, summary);
  return summary;
}

function recordObservation(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  observe: (current: PullRequestObservations) => PullRequestObservations,
): void {
  registry.modify(pullRequestObservationsAtom(key), (previous) => {
    const next = observe(previous);
    return next === previous ? [false, previous] : [true, next];
  });
}

function observePullRequestSummary(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  summary: PullRequestSummary,
  observedAt: number,
  rows: ObservedPullRequestChecks["rows"],
): void {
  recordObservation(registry, key, (current) =>
    observePullRequestMetadata(current, { summary, observedAt, rows }),
  );
}

// Reading localStorage throws where the browser blocks storage; that must not break the page.
function snapshotStorage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

type ListAnswerStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

const LIST_SCOPE_INDEX_KEY = "t3.pullRequests.listScopes";
const LIST_SCOPE_KEY_PREFIX = "t3.pullRequests.listScope:";
const LEGACY_SNAPSHOT_KEY_PREFIX = "t3.pullRequests.list:";
const LIST_ANSWER_MAX_ENTRIES = 99;
/**
 * A scope holds a page of rows per environment, so only the scopes visited most recently are
 * kept. Eviction drops a whole scope, never one environment's answer, so a restored list is never
 * missing environments that did answer.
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
const sweptStorages = new WeakSet<ListAnswerStorage>();

/**
 * The project assignment is left out: a cold start asks before the project shells load, when
 * every environment is asked for all of its projects, while the answers were remembered after
 * overlapping projects were split between environments. Each environment's answer covers only
 * its assigned projects, so the scope's answers together still cover the whole scope.
 */
const listScopeKey = ({ projectIds: _projectIds, ...scope }: PullRequestListInput) =>
  `${LIST_SCOPE_KEY_PREFIX}${JSON.stringify(scope)}`;

function readListScope(storage: ListAnswerStorage | undefined, key: string) {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {}
  return Option.getOrElse(decodeListScope(raw), (): Record<string, PullRequestListResult> => ({}));
}

/** The single composite snapshot this replaced is never read again. */
function sweepLegacySnapshots(storage: ListAnswerStorage): void {
  if (sweptStorages.has(storage)) return;
  sweptStorages.add(storage);
  const legacy: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(LEGACY_SNAPSHOT_KEY_PREFIX)) legacy.push(key);
  }
  for (const key of legacy) storage.removeItem(key);
}

/**
 * Keeps what a cold start can show before the host answers again. Searches, continuation pages
 * and grown pages are never shown that way, so only first-page reads are kept. Failures and
 * cursors are dropped: they describe the moment of the read, and a restored list must not
 * continue from it.
 */
export function rememberPullRequestListAnswer(
  storage: ListAnswerStorage | undefined,
  target: EnvironmentQueryTarget<PullRequestListInput>,
  answer: PullRequestListResult,
): void {
  const { input } = target;
  if (storage === undefined || input.query !== undefined || input.cursors !== undefined) return;
  if (input.limit !== undefined && input.limit > LIST_ANSWER_MAX_ENTRIES) return;
  const key = listScopeKey(input);
  try {
    sweepLegacySnapshots(storage);
    const scope = readListScope(storage, key);
    // An answer for some projects replaces only their rows. A repository this environment no
    // longer owns stays covered until the environment that took it over answers; the next answer
    // for all of the environment's projects, which every cold start asks for, drops them.
    const assigned = input.projectIds === undefined ? undefined : new Set(input.projectIds);
    const retained =
      assigned === undefined
        ? []
        : (scope[target.environmentId]?.entries ?? []).filter(
            (entry) => !assigned.has(entry.projectId),
          );
    const encoded = encodeListScope({
      ...scope,
      [target.environmentId]: {
        ...answer,
        // The fresh rows come first, so retained rows only fill what is left of the page.
        entries: [...answer.entries, ...retained].slice(0, LIST_ANSWER_MAX_ENTRIES),
        errors: [],
        nextCursors: {},
      },
    });
    if (Option.isNone(encoded)) return;
    const index = Option.getOrElse(
      decodeListScopeIndex(storage.getItem(LIST_SCOPE_INDEX_KEY)),
      () => [],
    );
    const kept = [key, ...index.filter((held) => held !== key)];
    for (const evicted of kept.slice(LIST_SCOPE_MAX_KEPT)) storage.removeItem(evicted);
    storage.setItem(key, encoded.value);
    storage.setItem(LIST_SCOPE_INDEX_KEY, JSON.stringify(kept.slice(0, LIST_SCOPE_MAX_KEPT)));
  } catch {}
}

/**
 * The kept answers for these reads, merged the way live answers are. An environment without a
 * kept answer is left out rather than failing the restore: one whose projects were all assigned
 * to another environment was never asked, and its pull requests are in that environment's answer.
 */
export function restorePullRequestList(
  storage: ListAnswerStorage | undefined,
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestList | null {
  const scopes = new Map<string, Record<string, PullRequestListResult>>();
  const answers: Array<readonly [EnvironmentId, PullRequestListResult]> = [];
  for (const target of targets) {
    const key = listScopeKey(target.input);
    const scope = scopes.get(key) ?? readListScope(storage, key);
    scopes.set(key, scope);
    const answer = scope[target.environmentId];
    if (answer !== undefined) answers.push([target.environmentId, answer]);
  }
  const merged = mergePullRequestLists(answers);
  if (merged === null) return null;
  // Answers kept before the projects were reassigned between environments can overlap.
  const seen = new Set<string>();
  const entries = merged.entries.filter((entry) => {
    const key = `${entry.host}:${entry.repository}#${entry.number}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...merged, entries };
}

export function restoredPullRequestList(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestList | null {
  return restorePullRequestList(snapshotStorage(), targets);
}

const filesViewedAnswerListeners = new Map<
  string,
  Set<(answer: PullRequestFilesViewedResult) => void>
>();

function filesViewedAnswerKey({ environmentId, input }: EnvironmentQueryTarget<PullRequestRef>) {
  return JSON.stringify([
    environmentId,
    input.projectId,
    input.host,
    input.expectedAccountId,
    input.allowStale,
    input.repository,
    input.number,
  ]);
}

export function subscribePullRequestFilesViewedAnswers(
  target: EnvironmentQueryTarget<PullRequestRef>,
  onAnswer: (answer: PullRequestFilesViewedResult) => void,
) {
  const key = filesViewedAnswerKey(target);
  let listeners = filesViewedAnswerListeners.get(key);
  if (listeners === undefined) filesViewedAnswerListeners.set(key, (listeners = new Set()));
  listeners.add(onAnswer);
  return () => {
    listeners.delete(onAnswer);
    if (listeners.size === 0) filesViewedAnswerListeners.delete(key);
  };
}

// Answers are stamped on arrival: older servers leave no other ordering for same-dated reads.
export const pullRequestEnvironment = createPullRequestEnvironmentAtoms(connectionAtomRuntime, {
  acceptedEdit: ({ environmentId, input }, edit, registry) =>
    Effect.map(Clock.currentTimeMillis, (observedAt) => {
      const reference = pullRequestObservationReference(
        input,
        projectRepositoryIdentity((atom) => registry.get(atom), environmentId, input),
      );
      const saved = registry.get(
        savedPullRequestSummaryAtom(savedPullRequestKey(environmentId, reference)),
      );
      recordObservation(registry, pullRequestSummaryKey(environmentId, reference), (current) => {
        const summary = applyPullRequestSummaryEdits(
          input,
          newestPullRequestSummary(saved, observedPullRequestSummary(current)),
          [edit],
        );
        return summary === null ? current : { ...current, metadata: { summary, observedAt } };
      });
    }),
  filesViewed: (target, answer) =>
    Effect.sync(() => {
      for (const listener of filesViewedAnswerListeners.get(filesViewedAnswerKey(target)) ?? [])
        listener(answer);
    }),
  list: ({ environmentId, input }, answer, registry) =>
    Effect.map(Clock.currentTimeMillis, (observedAt) => {
      rememberPullRequestListAnswer(snapshotStorage(), { environmentId, input }, answer);
      for (const entry of answer.entries) {
        observePullRequestSummary(
          registry,
          checkoutObservationKey(registry, environmentId, entry),
          pullRequestListEntryToSummary(entry),
          observedAt,
          // Nothing is awaited once a pull request is closed.
          entry.state === "open" ? undefined : [],
        );
      }
    }),
  detail: ({ environmentId, input }, detail, registry) =>
    Effect.map(Clock.currentTimeMillis, (at) => {
      // Only fresh reads seed the cold-start snapshot; a stale one could replace a newer record.
      if (input.allowStale === false) {
        writePullRequestDetailSnapshot(snapshotStorage(), environmentId, input, detail);
      }
      observePullRequestSummary(
        registry,
        checkoutObservationKey(registry, environmentId, input),
        { ...detail, checksState: pullRequestChecksState(detail.checks) },
        at,
        detail.checks,
      );
    }),
  checks: ({ environmentId, input }, checks, registry) =>
    Effect.map(Clock.currentTimeMillis, (observedAt) => {
      if (checks === null) return;
      recordObservation(
        registry,
        checkoutObservationKey(registry, environmentId, input),
        (current) =>
          observePullRequestChecks(current, {
            checksState: pullRequestChecksState(checks.checks),
            readAt: checks.observedAt,
            observedAt,
            rows: checks.checks,
          }),
      );
    }),
  // Covers runs started elsewhere (another client, an agent) as well as this client's own.
  reviewGuide: ({ environmentId, input }, guide) =>
    Effect.map(Clock.currentTimeMillis, (since) => {
      if (guide.run?._tag !== "Running") return;
      useGuideRunStore.getState().watch({
        environmentId,
        reference: input,
        title: null,
        previousGuideAt: guide.guide?.generatedAt ?? null,
        previousFailedAt: null,
        since,
        answeredRunning: true,
      });
    }),
});

export const linkedPullRequestDetailAtom = createLinkedPullRequestSummaryAtomFamily(
  connectionAtomRuntime,
  pullRequestEnvironment.refreshes,
  ({ environmentId, input }, summary, registry) =>
    Effect.map(Clock.currentTimeMillis, (observedAt) =>
      observePullRequestSummary(
        registry,
        checkoutObservationKey(registry, environmentId, input),
        summary,
        observedAt,
        // Linked summaries count required checks, so passing means every one reported.
        summary.checksState === "passing" ? [] : undefined,
      ),
    ),
);

export function threadPullRequestLinkToSummary(
  link: ThreadPullRequestLink,
  projectId: ProjectId,
): PullRequestSummary | null {
  if (link.snapshot === null) return null;
  return {
    ...link.snapshot,
    provider: (
      sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined)
    ).kind,
    projectId,
    repository: link.repository,
    number: link.number,
    url: link.url,
    // Undated links supply fallback fields and can still establish a final merged state.
    updatedAt: link.snapshot.updatedAt ?? UNDATED_PULL_REQUEST_UPDATED_AT,
  };
}

function savedPullRequestKey(
  environmentId: EnvironmentId,
  reference: Pick<PullRequestRef, "host" | "repository" | "number">,
): string {
  return reference.host === undefined
    ? ""
    : `${environmentId}:${threadPullRequestKeyOf({ ...reference, host: reference.host })}`;
}

interface SavedPullRequestThreadSource {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
}

export interface SavedPullRequestSummariesState {
  readonly sources: ReadonlyArray<SavedPullRequestThreadSource>;
  readonly summaries: ReadonlyMap<string, PullRequestSummary>;
}

export function deriveSavedPullRequestSummaries(
  threads: ReadonlyArray<SavedPullRequestThreadSource>,
  previous: SavedPullRequestSummariesState | null,
): SavedPullRequestSummariesState {
  if (previous !== null) {
    let matched = 0;
    let unchanged = true;
    for (const thread of threads) {
      if (thread.pullRequests === undefined || thread.pullRequests.length === 0) continue;
      const prior = previous.sources[matched];
      if (
        prior === undefined ||
        prior.environmentId !== thread.environmentId ||
        prior.projectId !== thread.projectId ||
        prior.pullRequests !== thread.pullRequests
      ) {
        unchanged = false;
        break;
      }
      matched += 1;
    }
    if (unchanged && matched === previous.sources.length) {
      return previous;
    }
  }
  const sources: Array<SavedPullRequestThreadSource> = [];
  const summaries = new Map<string, PullRequestSummary>();
  for (const thread of threads) {
    if (thread.pullRequests === undefined || thread.pullRequests.length === 0) continue;
    sources.push({
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      pullRequests: thread.pullRequests,
    });
    for (const link of visibleThreadPullRequests(thread.pullRequests)) {
      const summary = threadPullRequestLinkToSummary(link, thread.projectId);
      if (summary === null) continue;
      const key = savedPullRequestKey(thread.environmentId, link);
      summaries.set(key, newestPullRequestSummary(summaries.get(key) ?? null, summary) ?? summary);
    }
  }
  return { sources, summaries };
}

const savedPullRequestSummariesAtom = Atom.make((get) =>
  deriveSavedPullRequestSummaries(
    get(environmentThreadShells.threadShellsAtom),
    Option.getOrNull(get.self<SavedPullRequestSummariesState>()),
  ),
);

const savedPullRequestSummaryAtom = Atom.family((key: string) =>
  Atom.make((get) => get(savedPullRequestSummariesAtom).summaries.get(key) ?? null).pipe(
    Atom.withEquality(
      (previous, next) => previous === next || JSON.stringify(previous) === JSON.stringify(next),
    ),
    Atom.setIdleTTL(5 * 60_000),
  ),
);

const emptyHasSavedPullRequestSummaryAtom = Atom.make(false);

const hasSavedPullRequestSummaryAtom = Atom.family((key: string) =>
  Atom.make((get) => get(savedPullRequestSummariesAtom).summaries.has(key)).pipe(
    Atom.setIdleTTL(5 * 60_000),
  ),
);

export function useHasSavedPullRequestSummary(
  environmentId: EnvironmentId | null,
  reference: Pick<PullRequestRef, "host" | "repository" | "number"> | null,
): boolean {
  const key =
    environmentId === null || reference === null
      ? ""
      : savedPullRequestKey(environmentId, reference);
  return useAtomValue(
    key === "" ? emptyHasSavedPullRequestSummaryAtom : hasSavedPullRequestSummaryAtom(key),
  );
}

export function observedPullRequestTitle(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): string | null {
  return (
    registry.get(
      pullRequestObservationsAtom(checkoutObservationKey(registry, environmentId, reference)),
    ).metadata?.summary.title ?? null
  );
}

function restoreSharedPullRequestDetail(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  observationReference: PullRequestRef,
  identity: RepositoryIdentity | null | undefined,
): PullRequestSummary | null {
  const storage = snapshotStorage();
  let detail = readPullRequestDetailSnapshot(storage, environmentId, reference);
  if (!identity?.provider || observationReference.host === undefined) return detail;

  const provider = sourceControlClients.get(identity.provider);
  const hosted = { ...observationReference, host: observationReference.host };
  // A hostless cache entry can predate a change to the checkout's remote, so share only its own.
  const matches = (cached: PullRequestDetail | null): cached is PullRequestDetail => {
    const link =
      cached === null ? undefined : sourceControlClients.parseChangeRequestUrl(cached.url)?.link;
    return link !== undefined && threadPullRequestKeyOf(link) === threadPullRequestKeyOf(hosted);
  };
  if (!matches(detail)) detail = null;
  const [projectHost, ...projectPath] = identity.canonicalKey.split("/");
  if (!projectHost || projectPath.length === 0) return detail;
  const ownKey = threadPullRequestKeyOf({
    host: projectHost,
    repository: projectPath.join("/"),
    number: reference.number,
  });
  if (threadPullRequestKeyOf(hosted) !== ownKey) return detail;

  const checkout = {
    ...reference,
    host: provider.checkoutChangeRequestHost(identity) ?? undefined,
    repository: sourceControlClients.repositorySelector(identity) ?? hosted.repository,
  };
  // Each cache key still uses the original RPC selector.
  for (const alternate of [hosted, checkout]) {
    const cached = readPullRequestDetailSnapshot(storage, environmentId, alternate);
    if (matches(cached) && newestPullRequestSummary(detail, cached) === cached) detail = cached;
  }
  return detail;
}

const emptyPullRequestSummaryAtom = Atom.make(null);

const sharedPullRequestSummaries = Atom.family((key: string) => {
  const [environmentId, reference, restoreDetail] = JSON.parse(key) as [
    EnvironmentId,
    PullRequestRef,
    boolean,
  ];
  return Atom.make((get) => {
    const identity = projectRepositoryIdentity(get, environmentId, reference);
    const observationReference = pullRequestObservationReference(reference, identity);
    const observed = observedPullRequestSummary(
      get(pullRequestObservationsAtom(pullRequestSummaryKey(environmentId, observationReference))),
    );
    const saved = get(
      savedPullRequestSummaryAtom(savedPullRequestKey(environmentId, observationReference)),
    );
    const cached = restoreDetail
      ? restoreSharedPullRequestDetail(environmentId, reference, observationReference, identity)
      : null;
    const remembered = newestPullRequestSummary(saved, cached);
    const summary = newestPullRequestSummary(remembered, observed);
    const withDraft =
      summary !== null && summary.isDraft === undefined && remembered?.isDraft !== undefined
        ? { ...summary, isDraft: remembered.isDraft }
        : summary;
    return applyPullRequestSummaryEdits(
      reference,
      withDraft,
      get(pullRequestPendingEditsFor(environmentId, reference)),
    );
  }).pipe(Atom.withEquality((previous, next) => JSON.stringify(previous) === JSON.stringify(next)));
});

/** Reconciles list, detail, checks and linked-summary answers with the thread's saved link. */
export function sharedPullRequestSummaryAtom(
  environmentId: EnvironmentId | null,
  reference: PullRequestRef | null,
  restoreDetail = false,
): Atom.Atom<PullRequestSummary | null> {
  if (environmentId === null || reference === null) return emptyPullRequestSummaryAtom;
  const { projectId, host, repository, number } = reference;
  return sharedPullRequestSummaries(
    JSON.stringify([environmentId, { projectId, host, repository, number }, restoreDetail]),
  );
}

export function useSharedPullRequestSummary(
  environmentId: EnvironmentId | null,
  reference: PullRequestRef | null,
  options: { readonly restoreDetail?: boolean } = {},
): PullRequestSummary | null {
  return useAtomValue(
    sharedPullRequestSummaryAtom(environmentId, reference, options.restoreDetail),
  );
}
type LinkedPullRequestIdentity = Pick<ThreadPullRequestLink, "host" | "repository" | "number">;

export function linkedThreadPullRequestReference(
  projects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
  threadProjectId: ProjectId | null,
  { host, repository, number }: LinkedPullRequestIdentity,
): PullRequestRef | null {
  const link = { host, repository, number };
  const candidates = projects.filter((project) => project.environmentId === environmentId);
  const own = candidates.find((candidate) => candidate.id === threadProjectId);
  const ordered =
    own === undefined ? candidates : [own, ...candidates.filter((candidate) => candidate !== own)];
  const projectId = findProjectOnChangeRequestHost(ordered, link)?.id ?? threadProjectId;
  return projectId === null ? null : { projectId, ...link };
}

const linkedThreadPullRequestSummaries = Atom.family((key: string) => {
  const [environmentId, projectId, link] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId | null,
    LinkedPullRequestIdentity,
  ];
  return Atom.make((get) =>
    get(
      sharedPullRequestSummaryAtom(
        environmentId,
        linkedThreadPullRequestReference(
          get(environmentProjects.projectsAtom),
          environmentId,
          projectId,
          link,
        ),
        true,
      ),
    ),
  );
});

function linkedThreadPullRequestSummaryAtom(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  link: LinkedPullRequestIdentity | null,
) {
  if (environmentId === null || link === null) return emptyPullRequestSummaryAtom;
  const { host, repository, number } = link;
  return linkedThreadPullRequestSummaries(
    JSON.stringify([environmentId, projectId, { host, repository, number }]),
  );
}

export function useLinkedThreadPullRequestSummary(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  link: LinkedPullRequestIdentity | null,
) {
  return useAtomValue(linkedThreadPullRequestSummaryAtom(environmentId, projectId, link));
}

const emptyThreadPullRequestBadge = Atom.make(null);
const threadPullRequestBadges = Atom.family((key: string) => {
  const [environmentId, projectId, links] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId,
    ReadonlyArray<ThreadPullRequestLink>,
  ];
  return Atom.make((get) =>
    resolveThreadPullRequestBadge(
      links,
      (link) =>
        get(linkedThreadPullRequestSummaryAtom(environmentId, projectId, link)) ?? link.snapshot,
    ),
  ).pipe(Atom.withEquality((previous, next) => JSON.stringify(previous) === JSON.stringify(next)));
});

export function useSharedThreadPullRequestBadge(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
) {
  return useAtomValue(
    projectId === undefined || !links?.length
      ? emptyThreadPullRequestBadge
      : threadPullRequestBadges(JSON.stringify([environmentId, projectId, links])),
  );
}

export const pullRequestStackAtom = createPullRequestStackAtomFamily(
  connectionAtomRuntime,
  pullRequestEnvironment.refreshes,
);

export interface EnvironmentQueryTarget<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

interface EnvironmentQueryError {
  readonly environmentId: EnvironmentId;
  readonly message: string;
  readonly failure: unknown;
}

interface MergedEnvironmentQueryView<Input, A> {
  readonly observations: ReadonlyArray<readonly [EnvironmentId, A, number]>;
  readonly values: ReadonlyArray<readonly [EnvironmentId, A]>;
  readonly error: {
    readonly environmentId: EnvironmentId;
    readonly cause: Cause.Cause<unknown>;
  } | null;
  /** Targets whose latest read failed, even when an earlier answer is still shown. */
  readonly failed: ReadonlyArray<EnvironmentQueryTarget<Input>>;
  readonly isPending: boolean;
  /** A target is reading and has not failed; a retry after a failure is pending but not this. */
  readonly awaitingFirstAnswer: boolean;
}

const failedListObservedAt = new WeakMap<object, number>();
const isUnavailableList = Schema.is(PullRequestUnavailableError);
const isFailedList = Schema.is(PullRequestOperationError);

export function observeFailedPullRequestList(
  result: AsyncResult.Failure<PullRequestListResult, unknown>,
): { readonly value: PullRequestListResult; readonly observedAt: number } | undefined {
  if (result.waiting) return undefined;
  const error = Option.getOrNull(Cause.findErrorOption(result.cause));
  if ((!isUnavailableList(error) && !isFailedList(error)) || error.listResult === undefined) {
    return undefined;
  }
  let observedAt = failedListObservedAt.get(result.cause);
  if (observedAt === undefined) {
    observedAt = Date.now();
    failedListObservedAt.set(result.cause, observedAt);
  }
  return { value: error.listResult, observedAt };
}

// Use one derived atom for variable fan-out; unreachable environments must not hide other rows.
function createMergedEnvironmentQuery<Input, A>(
  label: string,
  atomFor: (
    target: EnvironmentQueryTarget<Input>,
  ) => Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
  observeFailure?: (
    result: AsyncResult.Failure<A, unknown>,
  ) => { readonly value: A; readonly observedAt: number } | undefined,
) {
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedEnvironmentQueryView<Input, A> => {
      const targets = JSON.parse(key) as ReadonlyArray<EnvironmentQueryTarget<Input>>;
      const values: Array<readonly [EnvironmentId, A]> = [];
      const observations: Array<readonly [EnvironmentId, A, number]> = [];
      const pendingEnvironments = new Set<EnvironmentId>();
      const failed: Array<EnvironmentQueryTarget<Input>> = [];
      let error: MergedEnvironmentQueryView<Input, A>["error"] = null;
      let isPending = false;
      let awaitingFirstAnswer = false;
      for (const target of targets) {
        const result = get(atomFor(target));
        isPending ||= result.waiting;
        awaitingFirstAnswer ||= isAwaitingAnswer(result);
        if (result.waiting) pendingEnvironments.add(target.environmentId);
        if (result._tag === "Failure" && error === null) {
          error = {
            environmentId: target.environmentId,
            cause: result.cause,
          };
        }
        const value = AsyncResult.getOrElse(result, () => null);
        if (value !== null) values.push([target.environmentId, value]);
        if (result._tag === "Failure") failed.push(target);
        if (result._tag === "Success") {
          observations.push([target.environmentId, result.value, result.timestamp]);
        } else if (result._tag === "Failure") {
          const observation = observeFailure?.(result);
          if (observation !== undefined) {
            observations.push([target.environmentId, observation.value, observation.observedAt]);
          }
        }
      }
      return {
        values,
        error,
        failed,
        isPending,
        awaitingFirstAnswer,
        // Another batch can still find a readable checkout on this environment.
        observations: observations.filter(
          ([environmentId]) => !pendingEnvironments.has(environmentId),
        ),
      };
    }).pipe(Atom.withLabel(`${label}:${key}`)),
  );
  const empty = Atom.make<MergedEnvironmentQueryView<Input, A>>({
    observations: [],
    values: [],
    error: null,
    failed: [],
    isPending: false,
    awaitingFirstAnswer: false,
  }).pipe(Atom.withLabel(`${label}:empty`));
  return function useMergedQuery(targets: ReadonlyArray<EnvironmentQueryTarget<Input>>) {
    const key = JSON.stringify(targets);
    const view = useAtomValue(targets.length === 0 ? empty : family(key));
    const refresh = (override?: ReadonlyArray<EnvironmentQueryTarget<Input>>) => {
      const refreshTargets =
        override ?? (JSON.parse(key) as ReadonlyArray<EnvironmentQueryTarget<Input>>);
      for (const atom of new Set(refreshTargets.map(atomFor))) {
        appAtomRegistry.refresh(atom);
      }
    };
    // Retry reloads only failed environments, so a read still in flight elsewhere is not restarted.
    const retry = () => {
      for (const atom of new Set(
        (JSON.parse(key) as ReadonlyArray<EnvironmentQueryTarget<Input>>).map(atomFor),
      )) {
        const result = appAtomRegistry.get(atom);
        if (result._tag === "Failure" && !result.waiting) appAtomRegistry.refresh(atom);
      }
    };
    const m = useMessages();
    const error =
      view.error === null
        ? null
        : {
            environmentId: view.error.environmentId,
            message: formatEnvironmentQueryError(view.error.cause, m),
            failure: Cause.squash(view.error.cause),
          };
    return { ...view, error, refresh, retry };
  };
}

const usePullRequestHostListsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:host-list",
  (target: EnvironmentQueryTarget<PullRequestListInput>) =>
    pullRequestHostAnswer(pullRequestEnvironment.list(target)),
  observeFailedPullRequestList,
);

const usePullRequestListsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:list",
  pullRequestEnvironment.list,
  observeFailedPullRequestList,
);

const usePullRequestStatsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:list-stats",
  pullRequestEnvironment.listStats,
);

const usePullRequestFilterOptionsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:filter-options",
  pullRequestEnvironment.filterOptions,
);

const usePullRequestTurnRefreshQuery = createMergedEnvironmentQuery(
  "web-pull-requests:turn-refreshes",
  ({ environmentId }: EnvironmentQueryTarget<Readonly<Record<string, never>>>) =>
    pullRequestEnvironment.refreshes({ environmentId, input: {} }),
);

export function usePullRequestTurnRefreshes(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<readonly [EnvironmentId, number]> {
  return usePullRequestTurnRefreshQuery(
    environmentIds.map((environmentId) => ({ environmentId, input: {} })),
  ).values;
}

export function usePullRequestTurnRefresh(
  environmentId: EnvironmentId,
  reference?: PullRequestRef | undefined,
): number | null {
  const result = useAtomValue(
    reference === undefined
      ? pullRequestEnvironment.refreshes({ environmentId, input: {} })
      : pullRequestEnvironment.refreshesForRef({ environmentId, input: reference }),
  );
  return AsyncResult.getOrElse(result, () => null);
}

export interface MergedPullRequestListView {
  readonly data: MergedPullRequestList | null;
  readonly error: EnvironmentQueryError | null;
  readonly failed: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>;
  readonly isPending: boolean;
  readonly awaitingFirstAnswer: boolean;
  readonly observations: ReadonlyArray<readonly [EnvironmentId, PullRequestListResult, number]>;
  readonly refresh: (targets?: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>) => void;
  readonly retry: () => void;
}

// Merge inside each hook: the React Compiler memoizes it on `query.values` only there, and
// PullRequestsPage sets state when the merged list's identity changes.
export function usePullRequestList(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestListView {
  const query = usePullRequestListsQuery(targets);
  const data = mergePullRequestLists(query.values);
  return {
    data,
    error: query.error,
    failed: query.failed,
    isPending: query.isPending,
    awaitingFirstAnswer: query.awaitingFirstAnswer,
    observations: query.observations,
    refresh: query.refresh,
    retry: query.retry,
  };
}

export function usePullRequestHostList(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestListView {
  const query = usePullRequestHostListsQuery(targets);
  const data = mergePullRequestLists(query.values);
  return {
    data,
    error: query.error,
    failed: query.failed,
    isPending: query.isPending,
    awaitingFirstAnswer: query.awaitingFirstAnswer,
    observations: query.observations,
    refresh: query.refresh,
    retry: query.retry,
  };
}

export function usePullRequestListStats(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListStatsInput>>,
): {
  readonly stats: ReadonlyArray<EnvironmentPullRequestStat> | null;
  readonly isPending: boolean;
  readonly refresh: (
    targets?: ReadonlyArray<EnvironmentQueryTarget<PullRequestListStatsInput>>,
  ) => void;
} {
  const query = usePullRequestStatsQuery(targets);
  const stats =
    query.values.length === 0
      ? null
      : query.values.flatMap(([environmentId, result]) =>
          result.stats.map((stat) => ({ ...stat, environmentId })),
        );
  return { stats, isPending: query.isPending, refresh: query.refresh };
}

export function usePullRequestFilterOptions(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestFilterOptionsInput>>,
) {
  const query = usePullRequestFilterOptionsQuery(targets);
  return {
    labels: query.values.flatMap(([, options]) => options.labels),
    authors: query.values.flatMap(([, options]) => options.authors),
    references: query.values.flatMap(([, options]) => options.references),
    error: query.error,
    isPending: query.isPending,
  };
}
