import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { AuthProvidersManageScope, EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FetchHttpClient } from "effect/http";

import { isLocalEnvironment, readSessionGrants } from "./Environments.ts";

const entry = (address: string | null, ssh?: boolean) => ({
  environmentId: EnvironmentId.make("env-1"),
  label: "Server",
  primary: false,
  phase: "connected",
  error: null,
  address,
  ...(ssh === undefined ? {} : { ssh }),
});

it("treats a loopback server as local unless an SSH tunnel reaches it, as apps/web", () => {
  assert.isTrue(isLocalEnvironment(entry("http://127.0.0.1:3773")));
  assert.isFalse(isLocalEnvironment(entry("http://127.0.0.1:41234", true)));
  assert.isFalse(isLocalEnvironment(entry("http://100.64.0.2:3773")));
  assert.isFalse(isLocalEnvironment(entry(null)));
  assert.isFalse(isLocalEnvironment(undefined));
});

const RELAY = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("env-relay"),
  label: "Relay box",
});
const RELAY_PREPARED = {
  environmentId: RELAY.environmentId,
  label: RELAY.label,
  httpBaseUrl: "https://relay-box.example",
  socketUrl: "wss://relay-box.example/ws",
  httpAuthorization: { _tag: "Dpop" as const, accessToken: "token", expiresAtEpochMs: 0 },
  target: RELAY,
};

it.effect("a relay session reads its grants with this device's signer, as apps/web", () =>
  Effect.gen(function* () {
    const proofs: Array<string> = [];
    const signer = ManagedRelay.ManagedRelayDpopSigner.of({
      thumbprint: Effect.succeed("thumbprint"),
      createProof: (input) =>
        Effect.sync(() => {
          proofs.push(input.url);
          return "proof";
        }),
    });
    const remoteAuthorization = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
      authorizeBearer: () => Effect.die("unexpected"),
      authorizeDpop: () => Effect.die("unexpected"),
      authorizeDirectDpop: () => Effect.die("unexpected"),
      authorizeDirectDpopHttp: () => Effect.die("unexpected"),
      authorizeDpopHttp: () =>
        Effect.succeed({
          environmentId: RELAY.environmentId,
          label: RELAY.label,
          httpBaseUrl: "https://relay-box.example",
          httpAuthorization: { _tag: "Dpop", accessToken: "token", expiresAtEpochMs: 3_600_000 },
        }),
      rememberCheckedDescriptor: () => Effect.void,
      renewDpopBeforeExpiry: () => Effect.die("unexpected"),
    });
    const fetchSession: typeof globalThis.fetch = async () =>
      Response.json({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["dpop-access-token"],
          sessionCookieName: "t3_session",
        },
        scopes: ["orchestration:read", "orchestration:operate"],
      });
    const grants = yield* readSessionGrants(RELAY_PREPARED, {
      signer: Option.some(signer),
      remoteAuthorization: Option.some(remoteAuthorization),
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetchSession),
    );

    assert.isTrue(grants.authenticated);
    assert.include(grants.scopes, AuthProvidersManageScope);
    assert.deepStrictEqual(proofs, ["https://relay-box.example/api/auth/session"]);
  }),
);
