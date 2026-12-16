import {
  changeCloudEnv,
  cloudEnvDiff,
  serializeCloudEnv,
  OrchestratorMcpFailure,
  type CloudEnvError,
  type CloudPackages,
  type CloudProjectEnvSpec,
  type CloudRepository,
  type ProjectId,
} from "@t3tools/contracts";
import { cloudEnvDigest } from "@t3tools/shared/cloudProjectEnv";
import * as Effect from "effect/Effect";
import * as CloudProjectEnvService from "../../../project/CloudProjectEnvService.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, resolveProjectId } from "../../threadAccess.ts";
import { CloudEnvToolkit } from "./tools.ts";

const failure = (error: CloudEnvError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
const inspect = Effect.fn("CloudEnvTools.inspect")(function* (requested: ProjectId | undefined) {
  const caller = yield* readCaller();
  const projectId = yield* resolveProjectId(caller, requested);
  const service = yield* CloudProjectEnvService.CloudProjectEnvService;
  const snapshot = yield* service.status(projectId).pipe(Effect.mapError(failure));
  return { service, projectId, snapshot, environmentId: caller.scope.environmentId };
});
const propose = Effect.fn("CloudEnvTools.propose")(function* <R>(
  requested: ProjectId | undefined,
  change: CloudProjectEnvSpec | CloudPackages | CloudRepository,
  check: Effect.Effect<unknown, OrchestratorMcpFailure, R>,
) {
  const { service, projectId, snapshot, environmentId } = yield* inspect(requested);
  const expected = snapshot.spec;
  const proposed = yield* Effect.try({
    try: () =>
      "projectSlug" in change ? change : expected ? changeCloudEnv(expected, change) : null,
    catch: () =>
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Invalid cloud manifest or duplicate repository folder.",
      }),
  });
  if (!proposed || (expected && expected.projectSlug !== proposed.projectSlug))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Provision this project first and keep its projectSlug stable.",
    });
  const changed = cloudEnvDiff(expected, proposed);
  const approval = yield* McpClientInput.askApproval({
    key: "cloudEnv",
    state: cloudEnvDigest({ environmentId, projectId, expected, proposed }),
    message: `Write cloud-env.json and run this image, package installers and setup commands on ${environmentId} for project ${projectId}? Changed: ${changed.join(", ") || "none"}.\n${serializeCloudEnv(proposed)}`,
  });
  if (approval !== "accepted")
    return {
      outcome:
        approval === "declined" || approval === "unconfirmed"
          ? ("declined" as const)
          : ("preview" as const),
      changed,
      proposed,
      snapshot,
    };
  yield* check;
  const updated = yield* service
    .apply({ projectId, expected, spec: proposed, action: "reconcile" })
    .pipe(Effect.mapError(failure));
  return { outcome: "applied" as const, changed, proposed, snapshot: updated };
});

export const layer = McpToolAccess.toLayer(CloudEnvToolkit, {
  t3_cloud_env_status: McpToolAccess.reads((input) =>
    inspect(input.projectId).pipe(Effect.map((result) => result.snapshot)),
  ),
  t3_cloud_env_provision: McpToolAccess.writesEnvironment((input, check) =>
    propose(input.projectId, input.spec, check),
  ),
  t3_cloud_env_add_repo: McpToolAccess.writesEnvironment((input, check) =>
    propose(input.projectId, input.repository, check),
  ),
  t3_cloud_env_add_packages: McpToolAccess.writesEnvironment((input, check) =>
    propose(input.projectId, input.packages, check),
  ),
});
