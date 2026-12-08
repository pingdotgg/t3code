import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Effect from "effect/Effect";

import { PolicyControlPlane, PolicyStoreError, type StoredOrgPolicy } from "./service.ts";

/** The organization's policy, created from `STARTING_ORG_POLICY` the first time it is read. */
export const getOrStartOrgPolicy = Effect.fn("PolicyControlPlane.getOrStartOrgPolicy")(function* (
  orgId: string,
  actor: string,
) {
  const plane = yield* PolicyControlPlane;
  const stored = yield* plane.getOrgPolicy(orgId);
  if (stored !== null) return stored;
  return yield* plane
    .putOrgPolicy({ orgId, document: STARTING_ORG_POLICY, actor, expectedEtag: null })
    .pipe(
      // A concurrent first read created it.
      Effect.catchTags({
        PolicyConflictError: () =>
          plane.getOrgPolicy(orgId).pipe(
            Effect.filterOrFail(
              (created): created is StoredOrgPolicy => created !== null,
              () =>
                new PolicyStoreError({
                  operation: "getOrStartOrgPolicy",
                  message: "The organization's policy vanished while it was created.",
                }),
            ),
          ),
      }),
    );
});
