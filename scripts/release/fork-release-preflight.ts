import { planForkRelease } from "../../.github/scripts/fork-release-policy.cjs";
import { resolveProductConfig } from "../../packages/shared/src/productConfig.ts";
import type { ActionsCore, Environment } from "./githubScript.ts";

/** Plans a fork release; hosted Web is required only when this release deploys it. */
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
  const distribution = env.DISTRIBUTION || env.DEFAULT_DISTRIBUTION || "all";
  const plan = await planForkRelease({
    github,
    context,
    dispatchChannel: env.DISPATCH_CHANNEL || "preview",
    dispatchVersion: env.DISPATCH_VERSION,
    pauseNightly: env.PAUSE_NIGHTLY === "true",
    publishEnabled:
      (distribution === "cli" ? env.CLI_PUBLISH_ENABLED : env.PUBLISH_ENABLED) === "true",
    validateSigning: env.VALIDATE_SIGNING === "true",
    signingMode: env.T3CODEJP_RELEASE_SIGNING_MODE,
    distribution,
  });

  if (!plan.shouldBuild) {
    core.setOutput("should_build", false);
    core.setOutput("release_channel", plan.channel);
    core.notice(plan.reason);
    return;
  }

  const { hostedWeb } = resolveProductConfig(env);
  const deployWeb = plan.publish && !plan.draft && env.WEB_PUBLISH_ENABLED === "true";
  if (deployWeb && plan.distribution === "windows") {
    throw new Error(
      "Hosted Web deployment requires distribution=all because it validates all platform CLI archives.",
    );
  }
  if (deployWeb && hostedWeb.kind !== "enabled") {
    throw new Error(
      "Set the three fork hosted Web repository variables before publishing hosted Web.",
    );
  }

  for (const [name, value] of Object.entries({
    should_build: true,
    release_channel: plan.channel,
    ref: plan.ref,
    version: plan.version,
    tag: plan.tag,
    release_name: plan.name,
    draft: plan.draft,
    is_prerelease: plan.isPrerelease,
    make_latest: plan.makeLatest,
    has_update_feed: plan.hasUpdateFeed,
    manifest_platforms: plan.manifestPlatforms,
    publish: plan.publish,
    require_signing: plan.requireSigning,
    distribution: plan.distribution,
    desktop_matrix: JSON.stringify({ include: plan.desktopTargets }),
    cli_matrix: JSON.stringify({ include: plan.cliTargets }),
    has_cli_jobs: plan.cliTargets.length > 0,
    deploy_web: deployWeb,
  })) {
    core.setOutput(name, value);
  }
  core.notice(`Planned ${plan.name} at ${plan.ref}.`);
}
