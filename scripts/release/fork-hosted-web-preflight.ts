import { planForkWebRelease } from "../../.github/scripts/fork-release-web.cjs";
import type { ActionsCore, Environment } from "./githubScript.ts";

/** Validates the published release and the fork product configuration it deploys hosted Web with. */
export async function run({
  github,
  context,
  core,
  env,
}: {
  readonly github: unknown;
  readonly context: unknown;
  readonly core: ActionsCore;
  readonly env: Environment;
}): Promise<void> {
  const plan = await planForkWebRelease({
    github,
    context,
    tag: env.RELEASE_TAG ?? "",
    expectedSha: env.EXPECTED_RELEASE_SHA,
    env,
  });
  for (const [name, value] of Object.entries(plan)) core.setOutput(name, value);
  core.notice(`Deploying v${plan.version} from ${plan.sha} to the ${plan.channel} channel.`);
}
