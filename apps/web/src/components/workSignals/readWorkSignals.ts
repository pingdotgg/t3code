import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import { workSignalsGit } from "~/state/workSignals";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { workSignalsJson } from "./workSignals.logic";

/**
 * The work signals JSON for a prompt: the project's git facts, read fresh from the server, and
 * the app's own agent threads linked to Azure DevOps items. A git read that fails says why.
 */
export async function readWorkSignals(
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null,
): Promise<string> {
  const threads = appAtomRegistry.get(environmentThreadShells.quietThreadShellsAtom);
  if (project === null) return workSignalsJson({ git: null, gitError: null, threads });
  const read = await executeAtomQuery(
    appAtomRegistry,
    workSignalsGit({
      environmentId: project.environmentId,
      input: { projectId: project.projectId },
    }),
    { refresh: true, reportFailure: false },
  );
  return read._tag === "Success"
    ? workSignalsJson({ git: read.value, gitError: null, threads })
    : workSignalsJson({
        git: null,
        gitError: readableFailure(squashAtomCommandFailure(read), "Git facts could not be read."),
        threads,
      });
}
