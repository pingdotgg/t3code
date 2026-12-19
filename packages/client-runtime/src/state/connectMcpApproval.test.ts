import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { ConnectionTransientError } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { createConnectMcpApprovalCommand } from "./connectMcpApproval.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

const run = (renewFailure: ConnectionTransientError) => {
  const authorization = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
    authorizeDpopHttp: (request: { readonly rejectedAccessToken?: string }) =>
      request.rejectedAccessToken === undefined
        ? Effect.succeed({
            environmentId: ENVIRONMENT_ID,
            label: "Remote",
            httpBaseUrl: "https://remote.example.test",
            httpAuthorization: { _tag: "Dpop", accessToken: "stale", expiresAtEpochMs: 0 },
          })
        : Effect.fail(renewFailure),
  } as never);
  // Details without a CSRF token mean the session is stale, so the token is renewed.
  const client = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({ clientName: "Agent", redirectHost: "a.test", environmentHost: "e.test" }),
      ),
    ),
  );
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, authorization),
      Layer.succeed(HttpClient.HttpClient, client),
      Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
        thumbprint: Effect.succeed("thumbprint"),
        createProof: () => Effect.succeed("proof"),
      }),
    ),
  );
  const registry = AtomRegistry.make();
  return createConnectMcpApprovalCommand(runtime)
    .run(registry, { environmentId: ENVIRONMENT_ID, call: { kind: "approval", payload: {} } })
    .pipe(Effect.flip, Effect.ensuring(Effect.sync(() => registry.dispose())));
};

describe("connectMcpApproval", () => {
  it.effect("keeps a pending device approval found while renewing the session", () =>
    Effect.gen(function* () {
      const pending = new ConnectionTransientError({
        reason: "approval-pending",
        detail: "Approve this device on Remote. It shows code ABCD.",
      });
      expect(yield* run(pending)).toBe(pending);

      const other = yield* run(
        new ConnectionTransientError({ reason: "relay-unavailable", detail: "Relay is down." }),
      );
      expect(other._tag).toBe("ConnectMcpApprovalUnavailableError");
    }),
  );
});
