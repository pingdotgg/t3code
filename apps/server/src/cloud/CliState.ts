import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  CLOUD_DIRECT_ACCESS,
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_KEY_MANIFEST,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";

export const CLOUD_CLI_DESIRED_LINK_SECRET = "cloud-cli-desired-link";

/**
 * Set by a link command until the machine is linked. Without it, a start only renews the link it
 * has, so it cannot undo a removal.
 */
export const CLOUD_CLI_LINK_REQUESTED_SECRET = "cloud-cli-link-requested";

/**
 * What the user asked for: remote access with a tunnel when one is free ("managed"), remote access
 * without one ("direct"), or only publishing agent activity.
 */
export type CliDesiredLinkMode = "managed" | "direct" | "publish_only";

export const readCliDesiredCloudLink = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return Option.isSome(yield* secrets.get(CLOUD_CLI_DESIRED_LINK_SECRET));
});

export const readCliDesiredLinkMode = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const value = yield* secrets.get(CLOUD_CLI_DESIRED_LINK_SECRET);
  if (Option.isNone(value)) {
    return "managed" as CliDesiredLinkMode;
  }
  const mode = new TextDecoder().decode(value.value);
  return mode === "publish_only" || mode === "direct" ? mode : ("managed" as CliDesiredLinkMode);
});

export const setCliDesiredCloudLink = Effect.fn("cloud.cli_state.set_desired")(function* (
  desired: boolean,
  mode: CliDesiredLinkMode = "managed",
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  if (desired) {
    yield* secrets.set(CLOUD_CLI_DESIRED_LINK_SECRET, new TextEncoder().encode(mode));
  } else {
    yield* secrets.remove(CLOUD_CLI_DESIRED_LINK_SECRET);
    yield* secrets.remove(CLOUD_CLI_LINK_REQUESTED_SECRET);
  }
});

export const dropRevokedCloudLink = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  if (Option.isNone(yield* secrets.get(CLOUD_LINK_REVOKED))) {
    return false;
  }
  yield* Effect.all(
    [
      secrets.remove(CLOUD_LINKED_USER_ID),
      secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      // Pin before manifest: verification reads them in the other order (CloudMintKeys.ts).
      secrets
        .remove(CLOUD_MINT_PUBLIC_KEY)
        .pipe(Effect.andThen(secrets.remove(CLOUD_MINT_KEY_MANIFEST))),
      secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
      secrets.remove(CLOUD_DIRECT_ACCESS),
      secrets.remove(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET),
    ],
    { concurrency: "unbounded" },
  );
  // Last, so a failed removal above leaves the mark for the next attempt.
  yield* secrets.remove(CLOUD_LINK_REVOKED);
  return true;
});

export const clearPersistedCloudLink = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* Effect.all(
    [
      secrets.remove(CLOUD_CLI_DESIRED_LINK_SECRET),
      secrets.remove(CLOUD_LINKED_USER_ID),
      secrets.remove(RELAY_URL_SECRET),
      secrets.remove(RELAY_ISSUER_SECRET),
      secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      // Pin before manifest: verification reads them in the other order (CloudMintKeys.ts).
      secrets
        .remove(CLOUD_MINT_PUBLIC_KEY)
        .pipe(Effect.andThen(secrets.remove(CLOUD_MINT_KEY_MANIFEST))),
      secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
      secrets.remove(CLOUD_DIRECT_ACCESS),
      secrets.remove(PUBLISH_AGENT_ACTIVITY_SECRET),
      secrets.remove(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET),
      secrets.remove(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET),
      secrets.remove(CLOUD_LINK_REVOKED),
    ],
    { concurrency: "unbounded" },
  );
});
