import { createGitEnvironmentAtoms } from "@t3tools/client-runtime/state/git";
import {
  createVcsActionManager,
  createVcsEnvironmentAtoms,
} from "@t3tools/client-runtime/state/vcs";

import { connectionAtomRuntime } from "../connection/runtime.ts";

/** Checks out a pull request's worktree for a thread started from it. */
export const gitEnvironment = createGitEnvironmentAtoms(connectionAtomRuntime);
/** Branches and worktrees of a project folder, as apps/mobile's new-task branch picker reads them. */
export const vcsEnvironment = createVcsEnvironmentAtoms(connectionAtomRuntime);
/** Runs and tracks git actions per checkout, like apps/mobile's; the thread shows their progress. */
export const vcsActionManager = createVcsActionManager(connectionAtomRuntime);
