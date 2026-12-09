import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_ENDPOINT_TUNNEL_RELEASED,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";

/** The mode a CLI link keeps: release on shutdown, status, and publish-only tunnel suppression. */
export const CLOUD_CLI_DESIRED_LINK_SECRET = "cloud-cli-desired-link";
/** A fresh CLI link request: the only permission startup has to enroll with the CLI token. */
export const CLOUD_CLI_LINK_REQUEST_SECRET = "cloud-cli-link-request";

export type CliDesiredLinkMode = "managed" | "publish_only";

const MANAGED_BYTES = new TextEncoder().encode("managed");
const PUBLISH_ONLY_BYTES = new TextEncoder().encode("publish_only");
const NO_REQUEST_BYTES = new TextEncoder().encode("none");

const decodeMode = (bytes: Uint8Array): CliDesiredLinkMode =>
  new TextDecoder().decode(bytes) === "publish_only" ? "publish_only" : "managed";

export const readCliDesiredCloudLink = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return Option.isSome(yield* secrets.get(CLOUD_CLI_DESIRED_LINK_SECRET));
});

export const readCliDesiredLinkMode = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const value = yield* secrets.get(CLOUD_CLI_DESIRED_LINK_SECRET);
  return Option.isNone(value) ? "managed" : decodeMode(value.value);
});

/** The mode of a pending CLI link request, or null when startup must not enroll. */
export const readCliLinkRequest = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const request = yield* secrets.get(CLOUD_CLI_LINK_REQUEST_SECRET);
  if (Option.isSome(request)) {
    const value = new TextDecoder().decode(request.value);
    return value === "managed" || value === "publish_only" ? value : null;
  }
  // Older versions wrote only the mode, so an unlinked mode is their pending first link. Any
  // trace of a link (even a revoked one) means it was linked once and must not enroll again.
  const [mode, linkedUser, credential, revoked] = yield* Effect.all([
    secrets.get(CLOUD_CLI_DESIRED_LINK_SECRET),
    secrets.get(CLOUD_LINKED_USER_ID),
    secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
    secrets.get(CLOUD_LINK_REVOKED),
  ]);
  return Option.isSome(mode) &&
    Option.isNone(linkedUser) &&
    Option.isNone(credential) &&
    Option.isNone(revoked)
    ? decodeMode(mode.value)
    : null;
});

/** Kept as "none", never removed, so the legacy inference above cannot come back. */
export const consumeCliLinkRequest = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* secrets.set(CLOUD_CLI_LINK_REQUEST_SECRET, NO_REQUEST_BYTES);
});

/**
 * Spends the request only if it is still `expected`. Startup decides long before it spends,
 * so a request the CLI wrote meanwhile stays pending for the next start. Run under the link lock.
 */
export const spendCliLinkRequest = Effect.fn("cloud.cli_state.spend_request")(function* (
  expected: CliDesiredLinkMode,
) {
  if ((yield* readCliLinkRequest) !== expected) return false;
  yield* consumeCliLinkRequest;
  return true;
});

/** Turning the link on is a fresh request; turning it off also drops any pending request. */
export const setCliDesiredCloudLink = Effect.fn("cloud.cli_state.set_desired")(function* (
  desired: boolean,
  mode: CliDesiredLinkMode = "managed",
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  if (desired) {
    const bytes = mode === "publish_only" ? PUBLISH_ONLY_BYTES : MANAGED_BYTES;
    yield* secrets.set(CLOUD_CLI_DESIRED_LINK_SECRET, bytes);
    yield* secrets.set(CLOUD_CLI_LINK_REQUEST_SECRET, bytes);
  } else {
    yield* consumeCliLinkRequest;
    yield* secrets.remove(CLOUD_CLI_DESIRED_LINK_SECRET);
  }
});

/** Puts back a mode and the request read before a change, for rollbacks that are not requests. */
export const restoreCliDesiredCloudLink = Effect.fn("cloud.cli_state.restore_desired")(function* (
  mode: CliDesiredLinkMode,
  request: CliDesiredLinkMode | null,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* secrets.set(
    CLOUD_CLI_DESIRED_LINK_SECRET,
    mode === "publish_only" ? PUBLISH_ONLY_BYTES : MANAGED_BYTES,
  );
  yield* secrets.set(
    CLOUD_CLI_LINK_REQUEST_SECRET,
    request === null
      ? NO_REQUEST_BYTES
      : request === "publish_only"
        ? PUBLISH_ONLY_BYTES
        : MANAGED_BYTES,
  );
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
      secrets.remove(CLOUD_MINT_PUBLIC_KEY),
      secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
      secrets.remove(CLOUD_ENDPOINT_TUNNEL_RELEASED),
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
      secrets.remove(CLOUD_MINT_PUBLIC_KEY),
      secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
      secrets.remove(CLOUD_ENDPOINT_TUNNEL_RELEASED),
      secrets.remove(PUBLISH_AGENT_ACTIVITY_SECRET),
      secrets.remove(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET),
      secrets.remove(CLOUD_LINK_REVOKED),
    ],
    { concurrency: "unbounded" },
  );
});
