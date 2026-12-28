import {
  EMPTY_ISSUE_DRAFT,
  type IssueComposerDraft,
} from "@t3tools/client-runtime/cabricode-issue-composer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { issueEnvironment } from "../../state/issues";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";

export const newIssueDialogAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("cabricode:new-issue-dialog"),
);
export const openNewIssueDialog = () => appAtomRegistry.set(newIssueDialogAtom, true);

/** Outlives the dialog, so a stray Escape does not lose what someone typed. */
export const newIssueDraftAtom = Atom.make<IssueComposerDraft>(EMPTY_ISSUE_DRAFT).pipe(
  Atom.keepAlive,
  Atom.withLabel("cabricode:new-issue-draft"),
);

/** Connected machines where this device may file issues. */
export const newIssueEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  return get(environmentSummaries.environmentsAtom).flatMap(({ environmentId, connectionState }) =>
    connectionState === "connected" &&
    configs.get(environmentId)?.environment.capabilities.issues === true &&
    get(issueEnvironment.create.permissionAtom(environmentId))
      ? [environmentId]
      : [],
  );
}).pipe(Atom.withLabel("cabricode:new-issue-environments"));
