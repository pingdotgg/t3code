import {
  CloudEnvSnapshot,
  CloudPackages,
  CloudRepository,
  CloudProjectEnvSpec,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as CloudProjectEnvService from "../../../project/CloudProjectEnvService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const target = {
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optional(ProjectId),
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    CloudProjectEnvService.CloudProjectEnvService,
  ],
};
const proposal = {
  ...shared,
  success: Schema.Struct({
    outcome: Schema.Literals(["applied", "preview", "declined"]),
    changed: Schema.Array(Schema.String),
    proposed: CloudProjectEnvSpec,
    snapshot: CloudEnvSnapshot,
  }),
};
export const CloudEnvToolkit = Toolkit.make(
  Tool.make("t3_cloud_env_status", {
    ...shared,
    description:
      "Inspect cloud-env.json, Docker state and repository sync for this project on the target T3 host.",
    parameters: Schema.Struct(target),
    success: CloudEnvSnapshot,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make("t3_cloud_env_provision", {
    ...proposal,
    description:
      "Propose a project cloud-env.json and reconcile on this Docker host. Never include secrets. Requires interactive approval. Without elicitation returns a preview only.",
    parameters: Schema.Struct({ ...target, spec: CloudProjectEnvSpec }),
  }),
  Tool.make("t3_cloud_env_add_repo", {
    ...proposal,
    description:
      "Propose adding a GitHub HTTPS repository to this cloud project and sync after interactive approval.",
    parameters: Schema.Struct({ ...target, repository: CloudRepository }),
  }),
  Tool.make("t3_cloud_env_add_packages", {
    ...proposal,
    description:
      "Propose persistent package additions and reconcile after interactive approval. Use empty arrays for unused package managers.",
    parameters: Schema.Struct({ ...target, packages: CloudPackages }),
  }),
);
