import * as Daytona from "@alchemy.run/daytona";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { SANDBOX_IMAGE_REGION } from "@t3tools/sandbox-core/bootstrap/sandboxBlueprint";
import { planaSandboxImageBuildArgs } from "@t3tools/sandbox-core/bootstrap/sandboxImage";

/**
 * The image every new sandbox boots from. Its context holds `t3` from this checkout: run
 * `scripts/pack-sandbox-t3.ts` first. Retain images because Daytona cannot delete one in use.
 */
export const PlanaSandboxImage = Daytona.Image("PlanaSandboxImage", {
  context: `${import.meta.dirname}/../sandbox-image`,
  build: { args: planaSandboxImageBuildArgs() },
  regionId: SANDBOX_IMAGE_REGION,
}).pipe(RemovalPolicy.retain());
