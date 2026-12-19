import { SourceControlProviderError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const MISSING_REPOSITORY_RECHECK_MS = 15 * 60 * 1_000;
const isSourceControlProviderError = Schema.is(SourceControlProviderError);

/**
 * Repositories the host answered not-found for (missing, or the credential cannot see them).
 * GitManager backs off per branch, so without this every branch and turn in the project asks again.
 */
export function makeMissingRepositories() {
  const missingAtMs = new Map<string, number>();
  return {
    has: (key: string | null, nowMs: number): boolean => {
      if (key === null) return false;
      const atMs = missingAtMs.get(key);
      if (atMs === undefined) return false;
      if (nowMs - atMs < MISSING_REPOSITORY_RECHECK_MS) return true;
      missingAtMs.delete(key);
      return false;
    },
    record: (key: string | null, nowMs: number, error: unknown): void => {
      if (key !== null && isSourceControlProviderError(error) && error.reason === "not-found") {
        missingAtMs.set(key, nowMs);
      }
    },
  };
}
