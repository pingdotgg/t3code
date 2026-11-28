import { createVcsEnvironmentAtoms } from "@t3tools/client-runtime/state/vcs";

import { connectionAtomRuntime } from "../connection/runtime.ts";

/** Branches and worktrees of a project folder, as apps/mobile's new-task branch picker reads them. */
export const vcsEnvironment = createVcsEnvironmentAtoms(connectionAtomRuntime);
