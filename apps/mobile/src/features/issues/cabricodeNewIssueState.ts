import {
  EMPTY_ISSUE_DRAFT,
  type IssueComposerDraft,
} from "@t3tools/client-runtime/cabricode-issue-composer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { issueEnvironment } from "../../state/issues";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../state/presentation";

/** Outlives the sheet, so swiping it away does not lose what someone typed. */
export const newIssueDraftAtom = Atom.make<IssueComposerDraft>(EMPTY_ISSUE_DRAFT).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:cabricode:new-issue-draft"),
);

/** Connected machines where this device may file issues. */
export const newIssueEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  return get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      configs.get(environmentId)?.environment.capabilities.issues === true &&
      get(issueEnvironment.create.permissionAtom(environmentId)),
  );
}).pipe(Atom.withLabel("mobile:cabricode:new-issue-environments"));
