import * as NodeOS from "node:os";
import type { OrchestrationProjectShell, ProjectId } from "@t3tools/contracts";

export const DEFAULT_FORGE_HOST = "github.com";

// Internal only. ProjectId's wire schema excludes the empty ID, so a client cannot select it.
export const environmentForgeProject: OrchestrationProjectShell = {
  id: "" as ProjectId,
  title: "Environment",
  workspaceRoot: NodeOS.homedir(),
  defaultModelSelection: null,
  repositoryIdentity: null,
  scripts: [],
  createdAt: "1970-01-01T00:00:00.000Z",
  updatedAt: "1970-01-01T00:00:00.000Z",
};
