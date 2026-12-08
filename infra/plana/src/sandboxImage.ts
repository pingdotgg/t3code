import * as DaytonaV2 from "@alchemy.run/daytona/v2";
import { SANDBOX_REGION } from "@t3tools/sandbox-core/bootstrap/sandboxBlueprint";
import { planaSandboxImageBuildArgs } from "@t3tools/sandbox-core/bootstrap/sandboxImage";

/**
 * The image every new sandbox boots from. Its context holds `t3` from this checkout: run
 * `scripts/pack-sandbox-t3.ts` first.
 */
export const PlanaSandboxImage = DaytonaV2.Image("PlanaSandboxImage", {
  context: `${import.meta.dirname}/../sandbox-image`,
  build: { args: planaSandboxImageBuildArgs() },
  regionId: SANDBOX_REGION,
});
