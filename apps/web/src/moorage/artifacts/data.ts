import { useAtomValue } from "@effect/atom-react";
import { createMoorageArtifactsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-artifacts";
import type {
  EnvironmentId,
  MoorageArtifactSummary,
  MoorageArtifactsListInput,
  MoorageArtifactsListResult,
  RunId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { shallow } from "zustand/shallow";
import { mSource } from "gt-react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { formatEnvironmentQueryError } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { isPicture, type Artifact } from "./kinds";

export const artifactsEnvironment = createMoorageArtifactsEnvironmentAtoms(connectionAtomRuntime);

/** Whether a server keeps artifacts; null until it has said what it can do. */
export const keepsArtifactsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config === null ? null : config.environment.capabilities.moorageArtifacts === true;
  }),
);

export const useKeepsArtifacts = (environmentId: EnvironmentId) =>
  useAtomValue(keepsArtifactsAtom(environmentId)) === true;

export const useMayChangeArtifacts = (environmentId: EnvironmentId) =>
  useAtomValue(artifactsEnvironment.update.permissionAtom(environmentId));

/** `limit` is how long the first part is; the next ones are longer. */
export type ArtifactFilter = Omit<MoorageArtifactsListInput, "before">;

/** The part of a list that was read so far. */
export interface ArtifactList {
  readonly artifacts: ReadonlyArray<Artifact>;
  /** How many of each kind there are, read or not. Null until the first part is there. */
  readonly counts: MoorageArtifactsListResult["counts"] | null;
  readonly more: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  /** The part that could not be read, to ask for it again. */
  readonly failed?: MoorageArtifactsListInput;
}

const FIRST_PAGE = 60;
const NEXT_PAGE = 200;
const PAGE_STEP = 50;

/**
 * Later pages start at a round number, a little before the last row shown. A new artifact on top
 * moves where the first page ends, and the pages after it would otherwise all be asked for again.
 */
const pageInput = (filter: ArtifactFilter, next: number | null): MoorageArtifactsListInput =>
  next === null
    ? { limit: FIRST_PAGE, ...filter }
    : { ...filter, before: Math.ceil(next / PAGE_STEP) * PAGE_STEP, limit: NEXT_PAGE };

type Page = AsyncResult.AsyncResult<MoorageArtifactsListResult, unknown>;

/** Reads pages one after the other until `enough` of them are there. */
function readPages(
  get: Atom.AtomContext,
  environmentId: EnvironmentId,
  filter: ArtifactFilter,
  enough: (artifacts: ReadonlyArray<Artifact>, pages: number) => boolean,
): ArtifactList {
  const rows = new Map<number, Artifact>();
  let counts: ArtifactList["counts"] = null;
  let next: number | null = null;
  for (let pages = 1; ; pages += 1) {
    const input = pageInput(filter, next);
    const page: Page = get(artifactsEnvironment.list({ environmentId, input }));
    const read = Option.getOrNull(AsyncResult.value(page));
    const artifacts = [...rows.values()];
    if (read === null) {
      const error =
        page._tag === "Failure" ? formatEnvironmentQueryError(page.cause, mSource) : null;
      const state = { artifacts, counts, more: pages > 1, loading: error === null, error };
      return error === null ? state : { ...state, failed: input };
    }
    counts ??= read.counts;
    for (const artifact of read.artifacts)
      if (!rows.has(artifact.number)) rows.set(artifact.number, artifact);
    next = read.next;
    if (next === null || enough([...rows.values()], pages))
      return {
        artifacts: [...rows.values()],
        counts,
        more: next !== null,
        loading: false,
        error: null,
      };
  }
}

interface ListKey {
  readonly environmentId: EnvironmentId;
  readonly filter: ArtifactFilter;
  readonly pages: number;
}

const listAtom = Atom.family((key: string) => {
  const { environmentId, filter, pages } = JSON.parse(key) as ListKey;
  return Atom.make((get): ArtifactList => {
    const list = readPages(get, environmentId, filter, (_, read) => read >= pages);
    const before = Option.getOrNull(get.self<ArtifactList>());
    const last = list.artifacts.at(-1);
    // A page that is read again keeps its old rows, so a long list does not shrink and grow.
    if (!list.loading || last === undefined || before === null) return list;
    const kept = before.artifacts.filter(({ number }) => number < last.number);
    return kept.length === 0 ? list : { ...list, artifacts: [...list.artifacts, ...kept] };
  }).pipe(Atom.withLabel(`moorage-artifacts:${key}`));
});

const NOT_READ: ArtifactList = {
  artifacts: [],
  counts: null,
  more: false,
  loading: true,
  error: null,
};
const NOT_READ_ATOM = Atom.make(() => NOT_READ);

const narrowed = (list: ArtifactList, { kind, words }: ArtifactFilter): ArtifactList => {
  const needle = words?.toLowerCase() ?? "";
  return {
    ...list,
    more: false,
    artifacts: list.artifacts.filter(
      (entry) =>
        (kind === undefined || entry.kind === kind) &&
        `${entry.number} ${entry.title} ${entry.thread?.title ?? ""}`
          .toLowerCase()
          .includes(needle),
    ),
  };
};

/**
 * A list as far as it was scrolled. While another kind or other words are asked for, it shows
 * what it already has of them.
 */
export function useArtifactList(environmentId: EnvironmentId | null, filter: ArtifactFilter) {
  const { kind: _kind, words: _words, ...place } = filter;
  const placeKey = JSON.stringify([environmentId, place]);
  const filterKey = JSON.stringify([environmentId, filter]);
  const [paging, setPaging] = useState({ filterKey, pages: 1 });
  const pages = paging.filterKey === filterKey ? paging.pages : 1;
  const list = useAtomValue(
    environmentId === null
      ? NOT_READ_ATOM
      : listAtom(JSON.stringify({ environmentId, filter, pages } satisfies ListKey)),
  );
  const [held, setHeld] = useState<{ placeKey: string; list: ArtifactList } | null>(null);
  if (list.counts !== null && held?.list !== list) setHeld({ placeKey, list });
  const shown =
    list.counts === null && list.error === null && held?.placeKey === placeKey
      ? { ...narrowed(held.list, filter), loading: true }
      : list;
  return {
    ...shown,
    /** Reads the next part, unless one is being read. */
    readMore: () => {
      if (list.more && !list.loading && list.error === null)
        setPaging({ filterKey, pages: pages + 1 });
    },
    retry: () => {
      if (environmentId !== null && list.failed)
        appAtomRegistry.refresh(artifactsEnvironment.list({ environmentId, input: list.failed }));
    },
  };
}

const countsAtom = Atom.family((key: string) => {
  const { environmentId, filter } = JSON.parse(key) as Omit<ListKey, "pages">;
  return Atom.make(
    (get) =>
      Option.getOrNull(
        AsyncResult.value(
          get(artifactsEnvironment.list({ environmentId, input: { ...filter, limit: 1 } })),
        ),
      )?.counts,
  );
});
const NO_COUNTS_ATOM = Atom.make(() => undefined);

/** How many of each kind a place holds; undefined until it is known. */
export function useArtifactCounts(environmentId: EnvironmentId | null, filter: ArtifactFilter) {
  return useAtomValue(
    environmentId === null
      ? NO_COUNTS_ATOM
      : countsAtom(JSON.stringify({ environmentId, filter } satisfies Omit<ListKey, "pages">)),
  );
}

export const total = (counts: ReadonlyArray<{ readonly count: number }>) =>
  counts.reduce((sum, { count }) => sum + count, 0);

const NONE: ReadonlyArray<Artifact> = [];

/** The same array when it holds the same artifacts, so that nothing is drawn again. */
function unchanged(get: Atom.AtomContext, next: ReadonlyArray<Artifact>) {
  const before = Option.getOrNull(get.self<ReadonlyArray<Artifact>>());
  return before !== null && shallow(before, next) ? before : next;
}

const threadKey = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);
const readThreadKey = (key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ScopedThreadRef["threadId"]];
  return { environmentId, filter: { threadId } };
};

/** A thread's block shows an artifact made again once; what one reply made is listed whole. */
const newestOfThread = (key: string) => {
  const { environmentId, filter } = readThreadKey(key);
  return { environmentId, filter: { ...filter, newest: true } };
};

export interface ThreadSummary {
  readonly total: number;
  readonly rows: ReadonlyArray<Artifact>;
  readonly pictures: ReadonlyArray<Artifact>;
}
const EMPTY_THREAD: ThreadSummary = { total: 0, rows: NONE, pictures: NONE };
const ROWS = 4;
const PICTURES = 8;

/**
 * The newest few of a thread that are pictures, or that are not. Usually its first page holds them;
 * behind a long run of the other sort they are asked for by kind.
 */
const newestAtom = Atom.family((key: string) => {
  const [threadOf, pictures] = JSON.parse(key) as [string, boolean];
  const { environmentId, filter } = newestOfThread(threadOf);
  const want = pictures ? PICTURES : ROWS;
  return Atom.make((get) => {
    const first = readPages(get, environmentId, filter, () => true);
    const found = first.artifacts.filter((entry) => isPicture(entry) === pictures);
    if (found.length >= want || !first.more) return unchanged(get, found.slice(0, want));
    const behind = (first.counts ?? [])
      .filter(({ kind }) => isPicture({ kind }) === pictures)
      .filter(({ kind, count }) => found.filter((entry) => entry.kind === kind).length < count)
      .flatMap(({ kind }) => {
        const page: Page = get(
          artifactsEnvironment.list({ environmentId, input: { ...filter, kind, limit: want } }),
        );
        return Option.getOrNull(AsyncResult.value(page))?.artifacts ?? [];
      });
    const all = new Map([...found, ...behind].map((entry) => [entry.number, entry]));
    return unchanged(get, [...all.values()].toSorted((a, b) => b.number - a.number).slice(0, want));
  });
});

const threadSummaryAtom = Atom.family((key: string) =>
  Atom.make((get): ThreadSummary => {
    const { environmentId, filter } = newestOfThread(key);
    if (get(keepsArtifactsAtom(environmentId)) !== true) return EMPTY_THREAD;
    const { counts } = readPages(get, environmentId, filter, () => true);
    if (counts === null || counts.length === 0) return EMPTY_THREAD;
    const next = {
      total: total(counts),
      rows: get(newestAtom(JSON.stringify([key, false]))),
      pictures: get(newestAtom(JSON.stringify([key, true]))),
    };
    const before = Option.getOrNull(get.self<ThreadSummary>());
    return before !== null && shallow(before, next) ? before : next;
  }).pipe(Atom.withLabel(`moorage-thread-artifacts:${key}`)),
);

/** What a thread's small block shows: the newest few and how many there are. */
export const useThreadSummary = (ref: ScopedThreadRef) =>
  useAtomValue(threadSummaryAtom(threadKey(ref)));

type Named = Pick<Artifact, "number" | "title" | "kind" | "file">;

const titled = ({ title, file }: Artifact, name: string) =>
  title.toLowerCase() === name || file?.name.toLowerCase() === name;

/**
 * An artifact a thread's message names, by number or by its title or file name: from the thread's
 * first page, which its blocks read anyway. A number not there is read by itself. Null until known
 * and when it is not there.
 */
const namedArtifactAtom = Atom.family((key: string) => {
  const [threadOf, wanted] = JSON.parse(key) as [string, number | string];
  const { environmentId, filter } = readThreadKey(threadOf);
  return Atom.make((get): Named | null => {
    if (get(keepsArtifactsAtom(environmentId)) !== true) return null;
    const first = readPages(get, environmentId, filter, () => true);
    const own = first.artifacts.find((entry) =>
      typeof wanted === "number" ? entry.number === wanted : titled(entry, wanted),
    );
    if (own !== undefined || first.loading || typeof wanted === "string") return own ?? null;
    const read = get(artifactsEnvironment.artifact({ environmentId, input: { number: wanted } }));
    return Option.getOrNull(AsyncResult.value(read));
  }).pipe(Atom.withLabel(`moorage-named-artifact:${key}`));
});
const NO_ARTIFACT_ATOM = Atom.make((): Named | null => null);

export const useNamedArtifact = (
  ref: ScopedThreadRef | undefined,
  wanted: number | string | null,
) =>
  useAtomValue(
    ref === undefined || wanted === null
      ? NO_ARTIFACT_ATOM
      : namedArtifactAtom(
          JSON.stringify([
            threadKey(ref),
            typeof wanted === "string" ? wanted.toLowerCase() : wanted,
          ]),
        ),
  );

const madeInRunAtom = Atom.family((key: string) => {
  const [threadOf, runId, finishedAt] = JSON.parse(key) as [string, RunId, string];
  const { environmentId, filter } = readThreadKey(threadOf);
  const finished = Date.parse(finishedAt);
  return Atom.make((get): ReadonlyArray<Artifact> => {
    if (get(keepsArtifactsAtom(environmentId)) !== true) return NONE;
    // An older reply reads on until the list is past it.
    const { artifacts } = readPages(get, environmentId, filter, (read) => {
      const last = read.at(-1);
      return (
        last === undefined ||
        (last.runId !== null && last.runId !== runId && Date.parse(last.madeAt) < finished)
      );
    });
    const made = artifacts.filter((entry) => entry.runId === runId);
    return made.length === 0 ? NONE : unchanged(get, made);
  }).pipe(Atom.withLabel(`moorage-run-artifacts:${key}`));
});
const NONE_ATOM = Atom.make(() => NONE);

/** Everything one finished answer of an agent left behind, newest first. */
export const useMadeInRun = (
  ref: ScopedThreadRef | null,
  runId: RunId | null | undefined,
  finishedAt: string,
): ReadonlyArray<MoorageArtifactSummary> =>
  useAtomValue(
    ref === null || !runId
      ? NONE_ATOM
      : madeInRunAtom(JSON.stringify([threadKey(ref), runId, finishedAt])),
  );
