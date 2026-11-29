import { isUpstreamHost, resolveProductConfig } from "../../packages/shared/src/productConfig.ts";
import type { ActionsCore, Environment } from "./githubScript.ts";

const ZONE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

function forkZone(env: Environment, name: string): string {
  const zone = env[name]?.trim().toLowerCase() ?? "";
  if (!ZONE.test(zone) || isUpstreamHost(zone)) {
    throw new Error("Set both relay DNS zones to fork-owned Cloudflare zones.");
  }
  return zone;
}

/** Resolves the fork relay deployment from its Connect configuration and Cloudflare zones. */
export function run({ core, env }: { readonly core: ActionsCore; readonly env: Environment }) {
  const { connect } = resolveProductConfig(env);
  if (connect.kind !== "enabled" || !env.CLERK_JWT_AUDIENCE?.trim()) {
    throw new Error(
      "Configure the fork Connect client settings and Clerk JWT audience before deploying.",
    );
  }
  const apiZone = forkZone(env, "RELAY_API_ZONE_NAME");
  const tunnelZone = forkZone(env, "RELAY_TUNNEL_ZONE_NAME");
  const domain = new URL(connect.relayUrl).hostname;
  if (domain !== apiZone && !domain.endsWith(`.${apiZone}`)) {
    throw new Error("The fork relay origin must use a hostname in the relay API zone.");
  }
  core.setOutput("domain", domain);
  core.setOutput("apiZone", apiZone);
  core.setOutput("tunnelZone", tunnelZone);
  core.setOutput("clerkPublishableKey", connect.clerkPublishableKey);
}
