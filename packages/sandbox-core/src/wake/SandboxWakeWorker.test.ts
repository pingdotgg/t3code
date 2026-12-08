import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcs,
  type SandboxEnsureRequest,
  SandboxEnsureRpcError,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";

import * as SandboxWakeWorker from "./SandboxWakeWorker.ts";

const isSandboxEnsureRpcError = Schema.is(SandboxEnsureRpcError);

class DaytonaFailed extends Schema.TaggedError<DaytonaFailed>()("DaytonaFailed", {
  message: Schema.String,
}) {}

const layerStaticSandboxRegistry = (environmentIds: ReadonlyArray<string>) =>
  Layer.succeed(
    SandboxWakeWorker.EnvironmentSandboxRegistry,
    SandboxWakeWorker.EnvironmentSandboxRegistry.of({
      hasSandbox: (target) =>
        target.userId === "user-lookup-fails"
          ? Effect.fail(
              new SandboxWakeWorker.EnvironmentSandboxRegistryError({
                environmentId: target.environmentId,
                cause: "daytona unavailable",
              }),
            )
          : Effect.succeed(environmentIds.includes(target.environmentId)),
    }),
  );

describe("SandboxWakeWorker", () => {
  it.effect("round-trips EnvironmentWakeRpcs over RpcServer <-> RpcClient", () => {
    const restarted: Array<string> = [];
    const keptAwake: Array<string> = [];
    const serverLayer = SandboxWakeWorker.layerEnvironmentWakeRpcHandlers.pipe(
      Layer.provide(layerStaticSandboxRegistry([sandboxEnvironmentIdForUser("user-1")])),
      Layer.provide(
        Layer.succeed(
          SandboxWakeWorker.SandboxProvisioner,
          SandboxWakeWorker.SandboxProvisioner.of({
            ensure: () => Effect.succeed({ link: () => Effect.void }),
            restart: ({ userId, environmentId }) =>
              userId === "user-1"
                ? Effect.sync(() => void restarted.push(environmentId))
                : Effect.fail(new DaytonaFailed({ message: "Daytona refused the restart" })),
            keepAwake: ({ environmentId }) => Effect.sync(() => void keptAwake.push(environmentId)),
            delete: () => Effect.void,
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const httpHandler = yield* SandboxWakeWorker.makeSandboxWakeHttpEffect.pipe(
        Effect.provide(serverLayer),
      );

      const inMemoryHttpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          const body =
            request.body._tag === "Uint8Array" ? new Uint8Array(request.body.body) : undefined;
          const webRequest = new Request(request.url, {
            method: request.method,
            headers: request.headers,
            ...(body === undefined ? {} : { body }),
          });
          const serverResponse = yield* httpHandler.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(webRequest),
            ),
            Effect.scoped,
          );
          return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(serverResponse));
        }),
      );

      const clientProtocol = RpcClient.layerProtocolHttp({
        url: "https://sandbox-wake.internal/rpc",
      }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, inMemoryHttpClient)),
        // Same serialization as `Cloudflare.RpcWorker.bind`, the relay's real client.
        Layer.provide(RpcSerialization.layerNdjson),
      );

      const client = yield* RpcClient.make(EnvironmentWakeRpcs).pipe(
        Effect.provide(clientProtocol),
      );

      expect(
        yield* client.retainIdleTunnel({ userId: "user-1", environmentId: "env-laptop" }),
      ).toBe(false);
      expect(
        yield* client.retainIdleTunnel({
          userId: "user-1",
          environmentId: sandboxEnvironmentIdForUser("user-1"),
        }),
      ).toBe(true);
      // Another account's sandbox id is not this account's sandbox.
      expect(
        yield* client.retainIdleTunnel({
          userId: "user-2",
          environmentId: sandboxEnvironmentIdForUser("user-1"),
        }),
      ).toBe(false);
      expect(
        yield* client.retainIdleTunnel({
          userId: "user-lookup-fails",
          environmentId: sandboxEnvironmentIdForUser("user-lookup-fails"),
        }),
      ).toBe(true);

      yield* client.restartSandbox({ userId: "user-1" });
      expect(restarted).toEqual([sandboxEnvironmentIdForUser("user-1")]);
      yield* client.keepSandboxAwake({ userId: "user-1" });
      expect(keptAwake).toEqual([sandboxEnvironmentIdForUser("user-1")]);

      const refused = yield* Effect.result(client.restartSandbox({ userId: "user-2" }));
      expect(Result.isFailure(refused)).toBe(true);
      if (Result.isFailure(refused)) {
        expect(isSandboxEnsureRpcError(refused.failure)).toBe(true);
        expect(refused.failure).toMatchObject({
          reason: "restart_failed",
          detail: "Daytona refused the restart",
        });
      }
    }).pipe(Effect.scoped);
  });
});

const USER_ID = "user_1";
const USER_ENVIRONMENT_ID = sandboxEnvironmentIdForUser(USER_ID);
const GRANT = "grant-1";

/** One Daytona project, where every account's ensures converge on its one named sandbox. */
const makeEnsureHarness = (options: {
  readonly sandboxes?: ReadonlyArray<string>;
  readonly provisioning?: boolean;
  /** The sandbox runs, but its server has not answered yet. */
  readonly serverStarting?: boolean;
  readonly ensureFails?: boolean;
}) => {
  const sandboxes = new Set(options.sandboxes ?? []);
  const calls: Array<string> = [];
  const layer = SandboxWakeWorker.layerEnvironmentWakeRpcHandlers.pipe(
    Layer.provide(layerStaticSandboxRegistry([])),
    Layer.provide(
      options.provisioning === false
        ? Layer.empty
        : Layer.succeed(
            SandboxWakeWorker.SandboxProvisioner,
            SandboxWakeWorker.SandboxProvisioner.of({
              ensure: ({ userId, environmentId }) => {
                if (options.ensureFails) {
                  return Effect.fail(
                    new DaytonaFailed({ message: "Daytona v2 sandbox did not reach running" }),
                  );
                }
                calls.push(`${sandboxes.has(userId) ? "wake" : "create"}:${environmentId}`);
                sandboxes.add(userId);
                return Effect.succeed({
                  link: (linkGrant) => {
                    if (options.serverStarting) {
                      return Effect.fail(
                        new SandboxWakeWorker.SandboxServerNotReady({
                          sandboxId: "sbx_1",
                          timeout: "20s",
                        }),
                      );
                    }
                    calls.push(`link:${environmentId}:${linkGrant}`);
                    return Effect.void;
                  },
                });
              },
              restart: ({ environmentId }) =>
                Effect.sync(() => void calls.push(`restart:${environmentId}`)),
              keepAwake: () => Effect.void,
              delete: ({ environmentId }) =>
                Effect.sync(() => void calls.push(`delete:${environmentId}`)),
            }),
          ),
    ),
  );
  const ensure = (request: SandboxEnsureRequest) =>
    EnvironmentWakeRpcs.accessHandler("ensureSandbox").pipe(
      Effect.flatMap((handler) => handler(request, {} as never)),
      Effect.provide(layer),
    );
  const restart = (userId: string) =>
    EnvironmentWakeRpcs.accessHandler("restartSandbox").pipe(
      Effect.flatMap((handler) => handler({ userId }, {} as never)),
      Effect.provide(layer),
    );
  return { calls, ensure, restart };
};

describe("SandboxWakeWorker.ensureSandbox", () => {
  const unlinked = { userId: USER_ID, linked: false, linkGrant: GRANT } as const;

  it.effect("creates the account's sandbox when it has none and links it with the grant", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({ sandboxes: ["user_2"] });
      expect(yield* ensure(unlinked)).toEqual({
        status: "starting",
        environmentId: USER_ENVIRONMENT_ID,
      });
      expect(calls).toEqual([
        `create:${USER_ENVIRONMENT_ID}`,
        `link:${USER_ENVIRONMENT_ID}:${GRANT}`,
      ]);
    }),
  );

  it.effect("wakes a linked sandbox and answers ready without linking it again", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({ sandboxes: [USER_ID] });
      expect(yield* ensure({ userId: USER_ID, linked: true })).toEqual({
        status: "ready",
        environmentId: USER_ENVIRONMENT_ID,
      });
      expect(calls).toEqual([`wake:${USER_ENVIRONMENT_ID}`]);
    }),
  );

  it.effect("fails as link_failed, so the caller retries, when the server never answers", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({ serverStarting: true });
      const result = yield* Effect.result(ensure(unlinked));
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "SandboxEnsureRpcError",
        environmentId: USER_ENVIRONMENT_ID,
        reason: "link_failed",
      });
      expect(calls).toEqual([`create:${USER_ENVIRONMENT_ID}`]);
    }),
  );

  it.effect("reports a sandbox Daytona could not bring up as ensure_failed", () =>
    Effect.gen(function* () {
      const { ensure } = makeEnsureHarness({ ensureFails: true });
      const result = yield* Effect.result(ensure(unlinked));
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "SandboxEnsureRpcError",
        environmentId: USER_ENVIRONMENT_ID,
        reason: "ensure_failed",
        detail: "Daytona v2 sandbox did not reach running",
      });
    }),
  );

  it.effect("answers unavailable and touches nothing when provisioning is off", () =>
    Effect.gen(function* () {
      const { calls, ensure, restart } = makeEnsureHarness({
        provisioning: false,
        sandboxes: [USER_ID],
      });
      expect(yield* ensure(unlinked)).toEqual({ status: "unavailable" });
      expect(Result.isFailure(yield* Effect.result(restart(USER_ID)))).toBe(true);
      expect(calls).toEqual([]);
    }),
  );

  it.effect("restarts only the account's own sandbox", () =>
    Effect.gen(function* () {
      const { calls, restart } = makeEnsureHarness({ sandboxes: [USER_ID, "user_2"] });
      yield* restart(USER_ID);
      expect(calls).toEqual([`restart:${USER_ENVIRONMENT_ID}`]);
    }),
  );

  it("derives an environment id that is a valid EnvironmentId", () => {
    expect(EnvironmentId.make(USER_ENVIRONMENT_ID)).toBe(USER_ENVIRONMENT_ID);
  });
});
