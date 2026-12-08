import type { ManagedPolicyDocument } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { PolicyControlPlane, PolicyStoreError, type StoredOrgPolicy } from "./service.ts";

/**
 * The policy each new organization starts with: Plana's look on upstream's managed policy.
 * `defaultTheme` is locked to the published `"plana"` environment theme so servers stay on it;
 * every other entry is a default (`locked: false`) or a plain `ui` choice admins can edit.
 */
export const STARTING_ORG_POLICY = {
  schemaVersion: 1,
  organization: "Plana",
  settings: {
    defaultTheme: { value: "plana", locked: true },
    // Plana users do not update agents themselves; with checks off the sidebar offers no updates.
    enableProviderUpdateChecks: { value: false, locked: false },
  },
  clientSettings: {
    toolCallVisibility: { value: "zen", locked: false },
    language: { value: "sv", locked: false },
    // The web app bundles this face (apps/web/src/main.tsx).
    fontFamilySans: { value: "Instrument Sans Variable", locked: false },
    // One line per conversation: its title and status. Ids are client-runtime's thread-row-layout.
    sidebarRowLayout: {
      value: {
        top: ["title", "spacer", "time"],
        middle: [],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "environment",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "subagents",
        ],
      },
      locked: false,
    },
  },
  ui: {
    shell: "plana",
    hidden: [
      "git",
      "dev",
      "modelPicker",
      "accessControls",
      "workspaceDetails",
      "projectFilter",
      "settledShelf",
    ],
  },
} as const satisfies ManagedPolicyDocument;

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
