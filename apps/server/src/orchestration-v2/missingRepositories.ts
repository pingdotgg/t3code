import { type RepositoryIdentity, SourceControlProviderError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

const MISSING_REPOSITORY_RECHECK_MS = 15 * 60 * 1_000;
const isSourceControlProviderError = Schema.is(SourceControlProviderError);

const keyOf = (identity: RepositoryIdentity | null) =>
  identity === null ? null : sourceControlDefinitions.canonicalRepositoryKey(identity.canonicalKey);

/**
 * Repositories the host answered not-found for (missing, or the credential cannot see them).
 * GitManager backs off per branch, so without this every branch and turn in the project asks again.
 */
export function makeMissingRepositories() {
  const missingAtMs = new Map<string, number>();
  return {
    has: (identity: RepositoryIdentity | null, nowMs: number): boolean => {
      const key = keyOf(identity);
      if (key === null) return false;
      const atMs = missingAtMs.get(key);
      if (atMs === undefined) return false;
      if (nowMs - atMs < MISSING_REPOSITORY_RECHECK_MS) return true;
      missingAtMs.delete(key);
      return false;
    },
    record: (identity: RepositoryIdentity | null, nowMs: number, error: unknown): void => {
      const key = keyOf(identity);
      // A branch tracking a remote on another forge is looked up there; its not-found says
      // nothing about this repository.
      if (
        key !== null &&
        identity?.provider !== undefined &&
        isSourceControlProviderError(error) &&
        error.reason === "not-found" &&
        error.provider === identity.provider
      ) {
        missingAtMs.set(key, nowMs);
      }
    },
  };
}
