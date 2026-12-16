import {
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RpcHttp from "../rpc/http.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { preparePairingRegistration } from "./onboarding.ts";

const CLIENT_PRESENTATION_LAYER = Layer.succeed(
  ClientCapabilities.ClientPresentation,
  ClientCapabilities.ClientPresentation.of({
    metadata: { label: "T3 Code Test", deviceType: "desktop", os: "Test OS" },
  }),
);

/** Serves only the environment descriptor, so any later pairing request fails the test. */
function descriptorOnlyHttpLayer(calls: Array<string>) {
  const fetchFn = ((input) => {
    const url = String(input);
    calls.push(url);
    if (!url.endsWith("/.well-known/t3/environment")) {
      return Promise.reject(new Error(`Unexpected request: ${url}`));
    }
    return Promise.resolve(
      Response.json({
        environmentId: "environment-paired",
        label: "Paired environment",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: { repositoryIdentity: true },
      }),
    );
  }) satisfies typeof fetch;
  return RpcHttp.layerRemoteHttpClient(fetchFn);
}

/** A host that renews access tokens: it grants DPoP to a request with a proof, else bearer. */
function renewingHostHttpLayer() {
  const fetchFn = ((input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/.well-known/t3/environment")) {
      return Promise.resolve(
        Response.json({
          environmentId: "environment-paired",
          label: "Paired environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: { repositoryIdentity: true, accessTokenRenewal: true },
        }),
      );
    }
    if (url.endsWith("/oauth/token")) {
      const dpop = new Headers(init.headers).has("dpop");
      return Promise.resolve(
        Response.json({
          access_token: dpop ? "dpop-token" : "bearer-token",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: dpop ? "DPoP" : "Bearer",
          expires_in: 3600,
          scope: AuthStandardClientScopes.join(" "),
        }),
      );
    }
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  }) satisfies typeof fetch;
  return RpcHttp.layerRemoteHttpClient(fetchFn);
}

const DEVICE_KEY_LAYER = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("device-key"),
    createProof: (proof) => Effect.succeed(`proof:${proof.url}`),
  }),
);

describe("connection onboarding for cloud boxes", () => {
  // The Namespace gateway strips the DPoP header, so a box given a DPoP token could not use it.
  it.effect.each([
    { name: "a host", box: false, credential: { _tag: "DpopConnectionCredential" } },
    { name: "a cloud box", box: true, credential: { _tag: "BearerConnectionCredential" } },
  ])("pairs $name that renews, with a device key, as $credential._tag", ({ box, credential }) =>
    Effect.gen(function* () {
      const registration = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
        ...(box ? { box: { managerId: EnvironmentId.make("host") } } : {}),
      });
      expect(registration.credential).toMatchObject(credential);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(CLIENT_PRESENTATION_LAYER, renewingHostHttpLayer(), DEVICE_KEY_LAYER),
      ),
    ),
  );

  it.effect("checks the discovered identity before consuming a pairing grant", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const error = yield* preparePairingRegistration({
        host: "remote.example.test",
        pairingCode: "pairing-token",
        expectedEnvironmentId: EnvironmentId.make("expected-environment"),
      }).pipe(
        Effect.provide(Layer.mergeAll(CLIENT_PRESENTATION_LAYER, descriptorOnlyHttpLayer(calls))),
        Effect.flip,
      );
      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
      expect(calls).toEqual(["https://remote.example.test/.well-known/t3/environment"]);
    }),
  );
});
