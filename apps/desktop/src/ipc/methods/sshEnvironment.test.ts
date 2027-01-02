import { assert, describe, it } from "@effect/vitest";
import { SshHttpBridgeError, SshReadinessError } from "@t3tools/ssh/errors";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as DesktopSshEnvironment from "../../ssh/DesktopSshEnvironment.ts";
import * as IpcChannels from "../channels.ts";
import {
  DesktopSshEnvironmentRequestError,
  disconnectSshEnvironment,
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

  it.effect("resolves with a Tailscale approval link, since Electron prints rejections", () => {
    const url = "https://login.tailscale.com/a/abc123example";
    const fail = () =>
      Effect.fail(new SshReadinessError({ message: "Timed out.", approvalUrl: url }));
    const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
    return Effect.gen(function* () {
      for (const result of [
        yield* ensureSshEnvironment.handler({ target }),
        yield* disconnectSshEnvironment.handler(target),
      ]) {
        assert.deepEqual(result, {
          type: IpcChannels.SSH_APPROVAL_REQUIRED_RESULT,
          message: `Timed out.\nTailscale SSH requires approval. Open ${url} to continue.`,
        });
      }
    }).pipe(
      Effect.provide(
        Layer.succeed(
          DesktopSshEnvironment.DesktopSshEnvironment,
          DesktopSshEnvironment.DesktopSshEnvironment.of({
            discoverHosts: () => Effect.succeed([]),
            resolveHost: () => Effect.succeed(target),
            ensureEnvironment: fail,
            finishTunnelClaim: () => Effect.void,
            disconnectEnvironment: fail,
            closeAllTunnels: Effect.void,
          }),
        ),
      ),
    );
  });
});
