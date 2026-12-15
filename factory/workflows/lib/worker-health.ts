export interface WorkerRow {
  readonly dispatchId?: unknown;
}

export interface WorkerPage {
  readonly workers: ReadonlyArray<WorkerRow>;
  readonly totalCount: number | null;
  readonly nextCursor: string | null;
}

type PageOutput<E extends string> =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly errorCategory: E };

const WORKER_PAGE_SIZE = 100;
const MAX_WORKER_PAGES = 20;
const MAX_WORKER_ROWS = 1_000;
const WORKER_CURSOR = /^[A-Za-z0-9_=.:+/]{1,512}$/;

const isRow = (value: unknown): value is WorkerRow & Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** Reads the stable page fields without retaining any CLI envelope or metadata. */
export const parseWorkerPage = (text: string): WorkerPage | undefined => {
  let output: unknown;
  try {
    output = JSON.parse(text);
  } catch {
    return undefined;
  }
  const result = isRow(output) && isRow(output.result) ? output.result : undefined;
  if (!result || !Array.isArray(result.workers)) return undefined;
  const nextCursor =
    result.nextCursor === undefined || result.nextCursor === null
      ? null
      : typeof result.nextCursor === "string" &&
          WORKER_CURSOR.test(result.nextCursor) &&
          !result.nextCursor.startsWith("-")
        ? result.nextCursor
        : undefined;
  if (nextCursor === undefined) return undefined;
  return {
    workers: result.workers.filter(isRow),
    totalCount:
      typeof result.totalCount === "number" &&
      Number.isSafeInteger(result.totalCount) &&
      result.totalCount >= 0
        ? result.totalCount
        : null,
    nextCursor,
  };
};

/** Drops duplicate dispatches if a changing list overlaps two cursor pages. */
export const uniqueWorkerRows = <A extends WorkerRow>(rows: ReadonlyArray<A>): Array<A> => {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const id = row.dispatchId;
    if (typeof id !== "string" || id.length === 0) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};

export const countOmittedWorkers = (totalCount: number | null, observed: number): number =>
  totalCount === null || !Number.isSafeInteger(observed) || observed < 0
    ? 0
    : Math.max(0, totalCount - observed);

/** Fetches bounded pages through an injected runner and keeps partial results on error. */
export const readWorkerList = async <E extends string>(
  run: (args: ReadonlyArray<string>) => Promise<PageOutput<E>>,
): Promise<{
  readonly rows: ReadonlyArray<WorkerRow>;
  readonly omitted: number;
  readonly errorCategory?: E | "bad-output" | "failed" | "too-large";
}> => {
  const rows: Array<WorkerRow> = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let totalCount: number | null = null;
  let errorCategory: E | "bad-output" | "failed" | "too-large" | undefined;
  try {
    let pagesRead = 0;
    while (true) {
      if (pagesRead >= MAX_WORKER_PAGES || rows.length >= MAX_WORKER_ROWS) {
        errorCategory = "too-large";
        break;
      }
      const args = [
        "orchestration",
        "worker-list",
        "--full",
        "--json",
        "--limit",
        String(WORKER_PAGE_SIZE),
        ...(cursor === undefined ? [] : ["--cursor", cursor]),
      ];
      const output = await run(args);
      if (!output.ok) {
        errorCategory = output.errorCategory;
        break;
      }
      const page = parseWorkerPage(output.stdout);
      if (page === undefined) {
        errorCategory = "bad-output";
        break;
      }
      pagesRead += 1;
      if (page.totalCount !== null) totalCount = Math.max(totalCount ?? 0, page.totalCount);
      const remaining = MAX_WORKER_ROWS - rows.length;
      const pageRows = page.workers.slice(0, Math.min(WORKER_PAGE_SIZE, remaining));
      for (const row of pageRows) rows.push(row);
      if (page.workers.length > pageRows.length) {
        errorCategory = "too-large";
        break;
      }
      if (page.nextCursor === null) break;
      if (seenCursors.has(page.nextCursor)) {
        errorCategory = "bad-output";
        break;
      }
      if (pagesRead >= MAX_WORKER_PAGES || rows.length >= MAX_WORKER_ROWS) {
        errorCategory = "too-large";
        break;
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  } catch {
    errorCategory = "failed";
  }
  let unique: ReadonlyArray<WorkerRow>;
  try {
    unique = uniqueWorkerRows(rows);
  } catch {
    unique = rows;
    errorCategory ??= "failed";
  }
  return {
    rows: unique,
    omitted: countOmittedWorkers(totalCount, unique.length),
    ...(errorCategory === undefined ? {} : { errorCategory }),
  };
};

export const workerFlag = (
  stage: string,
  liveness: string,
  reason: unknown,
  updatedAt: number,
  now: number,
): "failed" | "exited" | "stalled" | "unverifiable" | null => {
  if (stage === "failed") return "failed";
  if (stage === "done" || stage === "stopped") return null;
  if (liveness === "exited" && stage !== "needs-you") return "exited";
  if (reason === "stale_status") return "stalled";
  if (liveness === "unverifiable") return "unverifiable";
  const quiet = updatedAt > 0 && now - updatedAt >= 30 * 60_000;
  return liveness === "live" && quiet ? "stalled" : null;
};
