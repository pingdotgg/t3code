import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationGetTurnDiffResult } from "@t3tools/contracts/checkpointDiff";
import {
  ReviewDiffPreviewError,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import * as Schema from "effect/Schema";

import { squashAtomCommandFailure, type AtomCommandResult } from "./state/runtime.ts";
import { turnDiffSections } from "./state/threadRepositories.ts";

/** Diagnostics for source loads. Never pass it source text. */
export interface DiffSourceTrace {
  readonly id: (value: unknown) => number;
  readonly event: (
    name: string,
    fields: Readonly<Record<string, number | boolean | string | undefined>>,
  ) => void;
}

const NO_TRACE: DiffSourceTrace = { id: () => 0, event: () => {} };

const MAX_SOURCE_FILES = 4;
// Bound retained UTF-16 text across files without discarding an already-fetched
// authoritative source just because it is large. Provider response limits still apply.
const MAX_CACHED_SOURCE_CHARACTERS = 8_000_000;

function isWeakKey(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function permanentSourceFailureReason(error: unknown): string | undefined {
  for (let depth = 0; depth < 8 && typeof error === "object" && error !== null; depth++) {
    const reason = "reason" in error ? error.reason : undefined;
    const name = "name" in error ? error.name : undefined;
    // Defect serialization preserves error names and causes, but drops custom fields.
    if (name === "GitCafeDiffSourceUnavailableError") return "gitcafe-source-unavailable";
    if (name === "GitHubDiffFileContentsUnavailableError") return "github-source-unavailable";
    for (const permanent of [
      "provider-unsupported",
      "repository-without-project",
      "unsupported",
      "oversized",
      "binary",
      "not-found",
    ]) {
      if (permanent === reason) return permanent;
    }
    if ("status" in error && error.status === 413) return "http-413";
    if ("status" in error && error.status === 501) return "http-501";
    // Older servers have no structured reason for an unsupported contents RPC.
    if (
      "detail" in error &&
      error.detail === "This host cannot expand unchanged pull request lines."
    )
      return "legacy-host-unsupported";
    error = "cause" in error ? error.cause : undefined;
  }
  return undefined;
}

function waitForSource(
  promise: Promise<ReviewDiffFileContentsResult | null>,
  signal?: AbortSignal,
): Promise<ReviewDiffFileContentsResult | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      resolve(null);
    };
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(
      (source) => {
        signal.removeEventListener("abort", abort);
        resolve(source);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export function createDiffSourceLoader<FileId>(
  fetchSource: (fileId: FileId) => Promise<ReviewDiffFileContentsResult>,
  trace: DiffSourceTrace = NO_TRACE,
) {
  const cached = new Map<FileId, ReviewDiffFileContentsResult>();
  let cachedCharacters = 0;
  type Failure = { attempts: number; unavailable: boolean };
  // Request closures can own parsed rows; failed versions must not retain them.
  const objectFailures = new WeakMap<object, Failure>();
  const primitiveFailures = new Map<FileId, Failure>();
  const pending = new Map<
    FileId,
    {
      readonly promise: Promise<ReviewDiffFileContentsResult | null>;
      readonly subscribers: Set<AbortSignal | undefined>;
    }
  >();
  // RPC commands cannot abort a request already sent. Serialize source fetches
  // and drop queued requests whose viewports have all been cancelled.
  let tail = Promise.resolve();
  const loader = trace.id(cached);

  return async (fileId: FileId, signal?: AbortSignal) => {
    const file = trace.id(fileId);
    const failure = (isWeakKey(fileId)
      ? objectFailures.get(fileId)
      : primitiveFailures.get(fileId)) ?? { attempts: 0, unavailable: false };
    if (signal?.aborted || failure.unavailable) {
      trace.event("source-skip", {
        loader,
        file,
        aborted: signal?.aborted ?? false,
        unavailable: failure.unavailable,
      });
      return null;
    }
    if (cached.has(fileId)) {
      trace.event("source-cache", { loader, file });
      const source = cached.get(fileId)!;
      cached.delete(fileId);
      cached.set(fileId, source);
      return source;
    }
    let request = pending.get(fileId);
    if (!request) {
      trace.event("source-queued", { loader, file, pending: pending.size });
      const subscribers = new Set<AbortSignal | undefined>();
      const promise = tail
        .then(async () => {
          if ([...subscribers].every((subscriber) => subscriber?.aborted)) {
            // A cancelled request must stop being shareable before its promise settles.
            pending.delete(fileId);
            trace.event("source-dropped", { loader, file });
            return null;
          }
          const attempt = ++failure.attempts;
          if (isWeakKey(fileId)) objectFailures.set(fileId, failure);
          else primitiveFailures.set(fileId, failure);
          trace.event("source-start", { loader, file, attempt });
          try {
            const contents = await fetchSource(fileId);
            trace.event("source-result", {
              loader,
              file,
              oldCharacters: contents.oldContents.length,
              newCharacters: contents.newContents.length,
            });
            const characters = contents.oldContents.length + contents.newContents.length;
            if (isWeakKey(fileId)) objectFailures.delete(fileId);
            else primitiveFailures.delete(fileId);
            if (characters <= MAX_CACHED_SOURCE_CHARACTERS) {
              cached.set(fileId, contents);
              cachedCharacters += characters;
              while (
                cached.size > MAX_SOURCE_FILES ||
                cachedCharacters > MAX_CACHED_SOURCE_CHARACTERS
              ) {
                const oldest = cached.keys().next().value!;
                const source = cached.get(oldest)!;
                cachedCharacters -= source.oldContents.length + source.newContents.length;
                cached.delete(oldest);
              }
            }
            return contents;
          } catch (error) {
            const reason = permanentSourceFailureReason(error);
            const permanent = reason !== undefined;
            trace.event("source-error", {
              loader,
              file,
              attempt,
              permanent,
              reason: reason ?? "transient",
            });
            if (permanent) {
              failure.unavailable = true;
              trace.event("source-unavailable", {
                loader,
                file,
                reason: "permanent-error",
              });
              return null;
            }
            // Only a later viewport request retries; never loop inside this request.
            throw error;
          }
        })
        .finally(() => {
          if (pending.get(fileId) === request) pending.delete(fileId);
        });
      tail = promise.then(
        () => {},
        () => {},
      );
      request = { promise, subscribers };
      pending.set(fileId, request);
    } else trace.event("source-shared", { loader, file });
    request.subscribers.add(signal);
    try {
      return await waitForSource(request.promise, signal);
    } finally {
      if (signal?.aborted) trace.event("source-wait-aborted", { loader, file });
      request.subscribers.delete(signal);
    }
  };
}

/** The parts of a client's parsed diff file that source loading reads. */
export interface DiffSourceFile {
  readonly id: string;
  readonly path: string;
  readonly previousPath: string | null;
  readonly changeType: ReviewDiffFileContentsInput["changeType"];
  readonly completePatchSource?: () => ReviewDiffFileContentsResult;
  readonly rows: ReadonlyArray<
    | { readonly kind: "hunk" }
    | {
        readonly kind: "line";
        readonly oldLineNumber: number | null;
        readonly newLineNumber: number | null;
      }
  >;
}

type DiffSourceParsed<File extends DiffSourceFile> =
  | { readonly kind: "empty" | "raw" }
  | {
      readonly kind: "files";
      readonly files: ReadonlyArray<File>;
      readonly notice: string | null;
    };

interface HighlightFile {
  readonly id: string;
  readonly loadContents?: (signal?: AbortSignal) => Promise<ReviewDiffFileContentsResult | null>;
}

type SourceRequest = () => Promise<ReviewDiffFileContentsResult>;

interface SourceSnapshot {
  readonly firstFile: DiffSourceFile;
  readonly scope: string;
  readonly load: ReturnType<typeof createDiffSourceLoader<SourceRequest>>;
  readonly requests: WeakMap<
    DiffSourceFile,
    { readonly completePatch: boolean; readonly request: SourceRequest }
  >;
}

export interface DiffHighlightCache {
  readonly trace: DiffSourceTrace | undefined;
  snapshot?: SourceSnapshot;
}

export function createDiffHighlightCache(trace?: DiffSourceTrace): DiffHighlightCache {
  return { trace };
}

/**
 * Gives each file a loader for its whole old and new contents, so a hunk that starts inside a
 * docstring or an embedded script block is tokenized with the lines above it. `scope` names
 * everything `fetchFile` reads; a new scope or a new first file starts a new snapshot.
 */
export function withDiffSourceLoaders<File extends DiffSourceFile, Native extends HighlightFile>(
  scope: string,
  parsed: DiffSourceParsed<File>,
  files: ReadonlyArray<Native>,
  fetchFile: (file: File) => Promise<ReviewDiffFileContentsResult>,
  cache: DiffHighlightCache,
): ReadonlyArray<Native> {
  if (parsed.kind !== "files" || !parsed.files[0]) return files;
  const byId = new Map(parsed.files.map((file) => [file.id, file]));
  const firstFile = parsed.files[0];
  // Appended pages share one loader budget; a new first file starts a new snapshot.
  let snapshot = cache.snapshot;
  if (!snapshot || snapshot.firstFile !== firstFile || snapshot.scope !== scope) {
    snapshot = {
      firstFile,
      scope,
      load: createDiffSourceLoader<SourceRequest>((request) => request(), cache.trace),
      requests: new WeakMap(),
    };
    cache.snapshot = snapshot;
  }
  const { load, requests } = snapshot;
  return files.map((nativeFile) => {
    const file = byId.get(nativeFile.id);
    if (!file) return nativeFile;
    const completePatch = parsed.notice === null && !!file.completePatchSource;
    const cached = requests.get(file);
    if (cached?.completePatch === completePatch)
      return { ...nativeFile, loadContents: (signal) => load(cached.request, signal) };
    const request: SourceRequest = async () =>
      completePatch && file.completePatchSource ? file.completePatchSource() : fetchFile(file);
    requests.set(file, { completePatch, request });
    return { ...nativeFile, loadContents: (signal) => load(request, signal) };
  });
}

/** Where a thread's review section reads its files' whole contents from. */
export interface ReviewDiffContentsSource extends Pick<
  ReviewDiffFileContentsInput,
  "cwd" | "sourceKind" | "baseRef" | "headRef"
> {
  readonly environmentId: EnvironmentId;
  /** Changes whenever the diff does, so contents read for an older diff are not reused. */
  readonly diffKey: string;
}

type TurnDiffSource = OrchestrationGetTurnDiffResult["source"];

/**
 * The revisions a turn diff compares. They name the thread folder's own patch, so a turn that
 * changed tracked repositories has none. Older servers send none either.
 */
export function reviewTurnDiffSource(
  diff: Pick<OrchestrationGetTurnDiffResult, "diff" | "repositories" | "source">,
): TurnDiffSource {
  return turnDiffSections(diff, "").every((section) => section.repositoryPath === null)
    ? diff.source
    : undefined;
}

export function reviewDiffContentsSource(input: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly sectionId: string | null | undefined;
  readonly cwd: string | null | undefined;
  readonly turnSource: TurnDiffSource;
  readonly gitSource:
    | Pick<ReviewDiffPreviewSource, "kind" | "baseRef" | "headRef" | "diffHash">
    | null
    | undefined;
}): ReviewDiffContentsSource | null {
  const { environmentId, sectionId, cwd, turnSource, gitSource } = input;
  if (!environmentId || !sectionId) return null;
  if (turnSource) {
    return { environmentId, ...turnSource, sourceKind: "revision-range", diffKey: sectionId };
  }
  if (!gitSource || !cwd) return null;
  return {
    environmentId,
    cwd,
    sourceKind: gitSource.kind,
    baseRef: gitSource.baseRef,
    headRef: gitSource.headRef,
    diffKey: gitSource.diffHash,
  };
}

const isServerAnswer = Schema.is(
  Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
);

// Only a hunk with lines hidden above it can open inside a docstring or script block.
function hidesLinesAboveAHunk(file: DiffSourceFile): boolean {
  let hunkStart = true;
  for (const row of file.rows) {
    if (row.kind === "hunk") hunkStart = true;
    else {
      if (hunkStart && Math.max(row.oldLineNumber ?? 0, row.newLineNumber ?? 0) > 1) return true;
      hunkStart = false;
    }
  }
  return false;
}

/** Adds whole-file loaders to the files of a review section whose patch hides lines above a hunk. */
export function createReviewDiffHighlightFiles<Native extends HighlightFile, E>(
  source: ReviewDiffContentsSource,
  parsed: DiffSourceParsed<DiffSourceFile>,
  files: ReadonlyArray<Native>,
  fetchContents: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: ReviewDiffFileContentsInput;
  }) => Promise<AtomCommandResult<ReviewDiffFileContentsResult, E>>,
  cache: DiffHighlightCache,
): ReadonlyArray<Native> {
  if (parsed.kind !== "files") return files;
  const { environmentId, cwd, sourceKind, baseRef, headRef, diffKey } = source;
  const needsContents = new Set(parsed.files.filter(hidesLinesAboveAHunk).map((file) => file.id));
  const loaded = withDiffSourceLoaders(
    JSON.stringify([environmentId, cwd, sourceKind, baseRef, headRef, diffKey]),
    parsed,
    files,
    async (file) => {
      const result = await fetchContents({
        environmentId,
        input: {
          cwd,
          sourceKind,
          changeType: file.changeType,
          baseRef,
          headRef,
          oldPath: file.previousPath ?? file.path,
          newPath: file.path,
        },
      });
      if (result._tag === "Success") return result.value;
      const error = squashAtomCommandFailure(result);
      // The server gives the same answer (too large, binary, no access) until the diff changes,
      // so the loader stops asking for this file instead of retrying on every scroll.
      throw isServerAnswer(error) ? { reason: "unsupported", cause: error } : error;
    },
    cache,
  );
  return loaded.map((file, index) => (needsContents.has(file.id) ? file : files[index]!));
}
