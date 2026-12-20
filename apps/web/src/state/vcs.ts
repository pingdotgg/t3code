import type { EnvironmentId } from "@t3tools/contracts";
import {
  createVcsActionManager,
  createVcsEnvironmentAtoms,
  createVcsStatusRevalidationAtomFamily,
} from "@t3tools/client-runtime/state/vcs";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { subscribeDocumentReturn } from "../lib/documentActivity";
import { getClientSettings } from "../hooks/useSettings";

const vcs = createVcsEnvironmentAtoms(connectionAtomRuntime);
const statusWithEquality = Atom.family((status: ReturnType<typeof vcs.status>) =>
  Atom.withEquality(
    status,
    (previous, next) =>
      Object.is(previous, next) ||
      (AsyncResult.isSuccess(previous) &&
        AsyncResult.isSuccess(next) &&
        previous.waiting === next.waiting &&
        Equal.equals(previous.value, next.value)),
  ),
);

export const vcsEnvironment = {
  ...vcs,
  status: (target: Parameters<typeof vcs.status>[0]) => statusWithEquality(vcs.status(target)),
};
export const vcsActionManager = createVcsActionManager(
  connectionAtomRuntime,
  () => getClientSettings().uiLanguage,
);

/** Only what a chat view reads, so changing file counts don't re-render it on every edit. */
export const chatGitStatusAtom = Atom.family((status: ReturnType<typeof vcsEnvironment.status>) =>
  Atom.map(status, (result) => {
    const data = AsyncResult.getOrElse(result, () => null);
    if (data === null) return null;
    const { isRepo, refName, headSha, hasWorkingTreeChanges, pr } = data;
    return { isRepo, refName, headSha, hasWorkingTreeChanges, pr };
  }).pipe(Atom.withEquality(Equal.equals)),
);
export const NO_CHAT_GIT_STATUS_ATOM: ReturnType<typeof chatGitStatusAtom> = Atom.make(null);

const environmentConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      AsyncResult.getOrElse(get(environmentCatalog.stateAtom(environmentId)), () => null)?.phase ===
      "connected",
  ).pipe(Atom.withLabel(`web:vcs-environment-connected:${environmentId}`)),
);

/**
 * Refreshes a checkout's status when the user comes back to the window, where
 * edits made in another app or terminal may be waiting.
 */
export const vcsStatusRevalidation = createVcsStatusRevalidationAtomFamily({
  refreshStatus: vcsEnvironment.refreshStatus,
  makeInput: (cwd) => ({ cwd, omitResult: true }),
  connected: environmentConnectedAtom,
  refreshOnConnect: false,
  subscribeWake: subscribeDocumentReturn,
  wakeDebounceMs: 250,
});

export const vcsBranchRevalidation = createVcsStatusRevalidationAtomFamily({
  refreshStatus: vcsEnvironment.refreshBranch,
  connected: environmentConnectedAtom,
  refreshOnConnect: false,
  subscribeWake: subscribeDocumentReturn,
  wakeDebounceMs: 250,
  // Branch refreshes fan out across every visible sidebar row, so coalesce
  // across a cooldown and cap how many can run at once.
  wakeCooldownMs: 15_000,
  wakeMaxConcurrency: 3,
});
