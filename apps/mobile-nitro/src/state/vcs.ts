import { createGitEnvironmentAtoms } from "@t3tools/client-runtime/state/git";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  createVcsActionManager,
  createVcsEnvironmentAtoms,
} from "@t3tools/client-runtime/state/vcs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { appAtomRegistry } from "./registry.ts";

/** Checks out a pull request's worktree for a thread started from it. */
export const gitEnvironment = createGitEnvironmentAtoms(connectionAtomRuntime);
/** Branches and worktrees of a project folder, as apps/mobile's new-task branch picker reads them. */
export const vcsEnvironment = createVcsEnvironmentAtoms(connectionAtomRuntime);
/** As each of apps/mobile's branch pickers opens: a quick local status read, so it shows current worktrees. */
export function useRefreshBranchesOnOpen(environmentId: EnvironmentId | null, cwd: string | null) {
  useEffect(() => {
    if (environmentId === null || !cwd) return;
    void runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.refreshLocalStatusForPicker,
      { environmentId, input: { cwd } },
      { reportFailure: false },
    );
  }, [cwd, environmentId]);
}
/** Runs and tracks git actions per checkout, like apps/mobile's; the thread shows their progress. */
export const vcsActionManager = createVcsActionManager(connectionAtomRuntime);
