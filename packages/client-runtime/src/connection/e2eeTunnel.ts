import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { e2eeKeyFingerprint } from "@t3tools/shared/e2eeTunnel";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";

import { translatableDetail } from "../errors/translatable.ts";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { E2eeHostPin, e2eeHostPinKey } from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "./model.ts";
import { isLoopbackAddress, isPrivateTransportAddress } from "./routes.ts";

export interface Endpoint {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}

/** An endpoint after `secureEndpoint`, with the host key pin its tunnel trusts, if it has one. */
export interface SecuredEndpoint extends Endpoint {
  readonly pin?: string;
  /** The host's own address. `httpBaseUrl` is the local forwarder when tunnelled. */
  readonly addressHttpBaseUrl: string;
}

/**
 * Swaps a host's address for the local end of its encrypted tunnel, where this client can run
 * one, so nothing after it (codes, tokens, RPC, images) crosses a relay in the clear.
 */
export const makeSecureEndpoint = Effect.gen(function* () {
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const tunnel = yield* ClientCapabilities.E2eeTunnel;
  const httpClient = yield* HttpClient.HttpClient;
  // Forwarders proven on connect, so per-request authorization skips the extra handshake.
  // Every tunnel connection still checks the pin.
  const proven = new Map<string, string>();
  // Hosts without a key that a connect allowed in the clear, so requests don't re-read them.
  const allowedPlain = new Set<string>();

  /**
   * A pin from a pairing link wins: it came from the host, not through the relay. Otherwise
   * the pin this device already trusts, else the one the host advertises, kept from then on,
   * so a key that later changes fails the tunnel instead of being trusted.
   */
  const hostPin = Effect.fn("clientRuntime.connection.e2eeTunnel.hostPin")(function* (
    environmentId: EnvironmentId,
    httpBaseUrl: string,
    known: SecureEndpointHints,
  ) {
    const key = e2eeHostPinKey(environmentId);
    // Kept only once pairing succeeds (see `rememberLinkPin`), so a failed link changes nothing.
    if (known.linkPin !== undefined) return { pin: known.linkPin };
    const stored = yield* credentials.get(key);
    if (Option.isSome(stored) && stored.value._tag === "E2eeHostPin") {
      const offered = known.descriptor?.e2eeTunnelPin;
      // Not trusted on its own: a reinstalled host and a relay in the middle look the same here.
      if (offered !== undefined && offered !== stored.value.pin) {
        return yield* hostIdentityChangedError(known.descriptor?.label, offered);
      }
      return { pin: stored.value.pin };
    }
    const descriptor =
      known.descriptor ??
      (yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(
        Effect.mapError(mapRemoteEnvironmentError),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ));
    if (descriptor.e2eeTunnelPin === undefined) return undefined;
    return { pin: descriptor.e2eeTunnelPin, firstContact: true };
  });

  return Effect.fn("clientRuntime.connection.e2eeTunnel.secureEndpoint")(function* (
    endpoint: Endpoint,
    environmentId: EnvironmentId,
    known: SecureEndpointHints = {},
  ): Effect.fn.Return<SecuredEndpoint, ConnectionAttemptError> {
    const plain = { ...endpoint, addressHttpBaseUrl: endpoint.httpBaseUrl };
    if (isLoopbackAddress(endpoint.httpBaseUrl)) return plain;
    if (Option.isNone(tunnel.forward)) {
      // Refused here so a browser never sends a code or token the host would turn away.
      if (
        known.descriptor?.requiresEncryptedConnections === true &&
        !isPrivateTransportAddress(endpoint.httpBaseUrl)
      ) {
        return yield* encryptionRequiredError(known.descriptor.label);
      }
      return plain;
    }
    const plainKey = `${environmentId}\u0000${endpoint.httpBaseUrl}`;
    if (known.reuseProven === true && allowedPlain.has(plainKey)) return plain;
    allowedPlain.delete(plainKey);
    const trusted = yield* hostPin(environmentId, endpoint.httpBaseUrl, known);
    if (trusted === undefined) {
      // Over a relay or a network that isn't Tailscale, a missing key may be one the relay
      // stripped from the descriptor, so a host without one is refused rather than trusted.
      if (isPrivateTransportAddress(endpoint.httpBaseUrl)) {
        allowedPlain.add(plainKey);
        return plain;
      }
      return yield* hostWithoutEncryptionError(known.descriptor?.label);
    }
    const { pin } = trusted;
    const provenKey = `${endpoint.httpBaseUrl}\u0000${pin}`;
    const cached = known.reuseProven === true ? proven.get(provenKey) : undefined;
    // A forwarder that lost its port leaves the old address free for any app to bind.
    const reused =
      cached === undefined ||
      tunnel.isForwarding === undefined ||
      (yield* tunnel.isForwarding({
        httpBaseUrl: endpoint.httpBaseUrl,
        pin,
        localHttpBaseUrl: cached,
      }))
        ? cached
        : undefined;
    const httpBaseUrl =
      reused ??
      (yield* tunnel.forward.value({ httpBaseUrl: endpoint.httpBaseUrl, pin }).pipe(
        Effect.mapError((error) =>
          error.reason === "key-mismatch"
            ? hostKeyUnverifiedError(known.descriptor?.label)
            : new ConnectionTransientError({
                reason: "remote-unavailable",
                ...translatableDetail(
                  msg`Could not open the encrypted tunnel: ${{ cause: error.detail }}`,
                ),
              }),
        ),
      ));
    // Not before the handshake: a made-up key would lock this device out of the real host.
    if (trusted.firstContact === true) {
      yield* credentials.put(e2eeHostPinKey(environmentId), new E2eeHostPin({ pin }));
    }
    proven.set(provenKey, httpBaseUrl);
    const wsBaseUrl = new URL(endpoint.wsBaseUrl);
    wsBaseUrl.protocol = "ws:";
    wsBaseUrl.host = new URL(httpBaseUrl).host;
    return {
      httpBaseUrl,
      wsBaseUrl: wsBaseUrl.toString(),
      pin,
      addressHttpBaseUrl: endpoint.httpBaseUrl,
    };
  });
});

/**
 * The base URL for a request on a prepared connection. The connection keeps its forwarder's
 * address, but a forwarder that stopped leaves that port free for any app on the device to bind
 * and read what is sent there, so a stopped one is reopened before anything is.
 */
export const currentHttpBaseUrl = Effect.fn(
  "clientRuntime.connection.e2eeTunnel.currentHttpBaseUrl",
)(function* (
  prepared: Pick<PreparedConnection, "httpBaseUrl" | "addressHttpBaseUrl" | "e2eeTunnelPin">,
) {
  const { httpBaseUrl, addressHttpBaseUrl, e2eeTunnelPin: pin } = prepared;
  const tunnel = yield* ClientCapabilities.E2eeTunnel;
  if (
    pin === undefined ||
    addressHttpBaseUrl === undefined ||
    tunnel.isForwarding === undefined ||
    Option.isNone(tunnel.forward) ||
    (yield* tunnel.isForwarding({
      httpBaseUrl: addressHttpBaseUrl,
      pin,
      localHttpBaseUrl: httpBaseUrl,
    }))
  ) {
    return httpBaseUrl;
  }
  return yield* tunnel.forward.value({ httpBaseUrl: addressHttpBaseUrl, pin });
});

/**
 * Trusts the host key a pairing link named, once that pairing has succeeded. A pairing link
 * comes from the host itself, so it replaces a key trusted earlier, as a fresh pairing should.
 */
export const rememberLinkPin = Effect.fn("clientRuntime.connection.e2eeTunnel.rememberLinkPin")(
  function* (environmentId: EnvironmentId, pin: string) {
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    yield* credentials.put(e2eeHostPinKey(environmentId), new E2eeHostPin({ pin }));
  },
);

const hostIdentityChangedError = (hostLabel: string | undefined, offeredHostKeyPin: string) =>
  new ConnectionBlockedError({
    reason: "host-identity-changed",
    ...translatableDetail(
      msg`${{ host: hostLabel ?? "The environment" }}'s encryption key changed. Trust the new key only if its fingerprint matches the one in ${{ host: hostLabel ?? "The environment" }}'s Settings, under Sharing & access: ${{ fingerprint: e2eeKeyFingerprint(offeredHostKeyPin) }}.`,
    ),
    offeredHostKeyPin,
    hop: "server",
  });

const hostKeyUnverifiedError = (hostLabel: string | undefined) =>
  new ConnectionBlockedError({
    reason: "host-key-unverified",
    ...translatableDetail(
      msg`Could not verify ${{ host: hostLabel ?? "the environment" }}'s encryption key. Something between this device and ${{ host: hostLabel ?? "the environment" }} answered with a different key, so T3 Code did not connect.`,
    ),
    hop: "tunnel",
  });

const hostWithoutEncryptionError = (hostLabel: string | undefined) =>
  new ConnectionBlockedError({
    reason: "unencrypted",
    ...translatableDetail(
      msg`${{ host: hostLabel ?? "The environment" }} runs a version of T3 Code without end-to-end encryption. Update T3 Code on ${{ host: hostLabel ?? "The environment" }} to connect from here.`,
    ),
    hop: "server",
  });

const encryptionRequiredError = (hostLabel: string) =>
  new ConnectionBlockedError({
    reason: "unencrypted",
    ...translatableDetail(
      msg`${{ host: hostLabel }} only accepts encrypted connections. Open it in the T3 Code desktop or mobile app.`,
    ),
    hop: "server",
  });

export interface SecureEndpointHints {
  readonly descriptor?: ExecutionEnvironmentDescriptor | undefined;
  readonly linkPin?: string | undefined;
  /** Reuse a forwarder an earlier connect proved, instead of proving the key again. */
  readonly reuseProven?: boolean;
}
