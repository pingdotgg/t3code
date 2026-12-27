import {
  EMPTY_ISSUE_DRAFT,
  type IssueComposerDraft,
} from "@t3tools/client-runtime/cabricode-issue-composer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { forgeEnvironmentsAtom, issues } from "../../state/forge.ts";

/** Outlives the sheet, so swiping it away does not lose what someone typed. */
export const newIssueDraftAtom = Atom.make<IssueComposerDraft>(EMPTY_ISSUE_DRAFT).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:cabricode:new-issue-draft"),
);

/** Connected machines where this device may file issues. */
export const newIssueEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(forgeEnvironmentsAtom)
    .filter(
      (environment) =>
        environment.connected &&
        environment.issues &&
        get(issues.create.permissionAtom(environment.environmentId)),
    )
    .map(({ environmentId }) => environmentId),
).pipe(Atom.withLabel("nitro:cabricode:new-issue-environments"));
