import { assert, describe, it } from "@effect/vitest";
import {
  DesktopSshEnvironmentEnsureInputSchema,
  EnvironmentId,
  type DesktopSshEnvironmentEnsureOptions,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { SshHttpBridgeError } from "@t3tools/ssh/errors";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as DesktopSshEnvironment from "../../ssh/DesktopSshEnvironment.ts";
import {
  DesktopSshEnvironmentRequestError,
  ensureSshEnvironment,
  fetchSshEnvironmentDescriptor,
} from "./sshEnvironment.ts";

function jsonResponse(request: HttpClientRequest.HttpClientRequest, body: unknown, status = 200) {
  return HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function layerHttpClient(
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, never>,
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );
}

describe("SSH environment IPC", () => {
  const TARGET: DesktopSshEnvironmentTarget = {
    alias: "devbox",
    hostname: "devbox.internal",
    username: null,
    port: null,
  };

  const decodeEnsureInput = Schema.decodeSync(DesktopSshEnvironmentEnsureInputSchema);

  it("keeps the environment a reconnect must reach when decoding the ensure payload", () => {
    const decoded = decodeEnsureInput({
      target: TARGET,
      options: { issuePairingToken: true, expectedEnvironmentId: "environment-of-this-home" },
    });
    assert.equal(decoded.options?.expectedEnvironmentId, "environment-of-this-home");
  });

  it("rejects an empty expected environment id", () => {
    assert.throws(() =>
      decodeEnsureInput({ target: TARGET, options: { expectedEnvironmentId: "" } }),
    );
  });

  it.effect("hands the expected environment id to the SSH environment service", () => {
    const received: Array<DesktopSshEnvironmentEnsureOptions | undefined> = [];
    const layer = Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {
      ensureEnvironment: (_target, options) =>
        Effect.sync(() => {
          received.push(options);
          return {
            target: TARGET,
            httpBaseUrl: "http://127.0.0.1:41773/",
            wsBaseUrl: "ws://127.0.0.1:41773/",
            pairingToken: null,
          };
        }),
    });
    return Effect.gen(function* () {
      const input = decodeEnsureInput({
        target: TARGET,
        options: { expectedEnvironmentId: "environment-of-this-home" },
      });
      yield* ensureSshEnvironment.handler(input);
      assert.deepEqual(received, [
        { expectedEnvironmentId: EnvironmentId.make("environment-of-this-home") },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects non-loopback HTTP endpoints before issuing a request", () => {
    let requestCount = 0;
    const layer = layerHttpClient((request) =>
      Effect.sync(() => {
        requestCount += 1;
        return jsonResponse(request, {});
      }),
    );

    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        fetchSshEnvironmentDescriptor.handler({
          httpBaseUrl: "http://remote.example.com:41773/",
        }),
      );
      assert(Exit.isFailure(exit));
      const failure = Cause.findErrorOption(exit.cause);
      assert(Option.isSome(failure));
      const error = failure.value;

      assert.instanceOf(error, DesktopSshEnvironmentRequestError);
      assert.instanceOf(error.cause, SshHttpBridgeError);
      assert.equal(requestCount, 0);
    }).pipe(Effect.provide(layer));
  });
});
