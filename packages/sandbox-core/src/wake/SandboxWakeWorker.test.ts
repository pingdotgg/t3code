import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcError,
  EnvironmentWakeRpcs,
  type SandboxEnsureRequest,
  type SandboxProviderRef,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";

import * as DaytonaV2SandboxPool from "../daytona/DaytonaV2SandboxPool.ts";
import * as DaytonaV2SandboxProvider from "../daytona/DaytonaV2SandboxProvider.ts";
import * as SandboxProvider from "../SandboxProvider.ts";
import * as SandboxWakeWorker from "./SandboxWakeWorker.ts";

const SANDBOX_REF: SandboxProviderRef = {
  providerKind: "daytona_v2",
  providerInstanceId: "plana-prod-acme",
  externalId: "daytona-sbx-99",
};

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;
const isEnvironmentWakeRpcError = Schema.is(EnvironmentWakeRpcError);

const layerStaticSandboxRegistry = (entries: Readonly<Record<string, SandboxProviderRef>>) =>
  Layer.succeed(
    SandboxWakeWorker.EnvironmentSandboxRegistry,
    SandboxWakeWorker.EnvironmentSandboxRegistry.of({
      findByEnvironment: (target) =>
        target.environmentId === "env-lookup-fails"
          ? Effect.fail(
              new SandboxWakeWorker.EnvironmentSandboxRegistryError({
                environmentId: target.environmentId,
                cause: "daytona unavailable",
              }),
            )
          : Effect.succeed(
              Object.hasOwn(entries, target.environmentId)
                ? Option.some(entries[target.environmentId]!)
                : Option.none(),
            ),
    }),
  );

describe("SandboxWakeWorker", () => {
  it.effect(
    "round-trips EnvironmentWakeRpcs over RpcServer <-> RpcClient using DaytonaV2SandboxProvider",
    () => {
      let resumed = false;
      const fakeCreateSandboxClient = {
        get: (sandboxId: string) => {
          if (sandboxId === "missing-sbx") {
            return Effect.undefined;
          }
          return Effect.succeed({
            sandboxId,
            getSandbox: () =>
              Effect.succeed({
                id: sandboxId,
                status: resumed ? "running" : "paused",
              }),
            resumeSandbox: () =>
              Effect.sync(() => {
                resumed = true;
                return { id: sandboxId, status: "running" };
              }),
          });
        },
      } as unknown as DaytonaV2.CreateSandboxClient;

      const serverLayer = SandboxWakeWorker.layerEnvironmentWakeRpcHandlers.pipe(
        Layer.provide(
          layerStaticSandboxRegistry({
            "env-sandbox": SANDBOX_REF,
            "env-missing": { ...SANDBOX_REF, externalId: "missing-sbx" },
          }),
        ),
        Layer.provide(
          DaytonaV2SandboxProvider.layer.pipe(
            Layer.provide(
              DaytonaV2SandboxPool.layerCreateSandbox(
                fakeCreateSandboxClient,
                FAKE_RUNTIME_CONTEXT,
              ),
            ),
            Layer.provide(DaytonaV2SandboxProvider.layerDefaultConfig),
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

        expect(yield* client.wake({ userId: "user-1", environmentId: "env-laptop" })).toEqual({
          outcome: "noop",
        });
        expect(
          yield* client.retainIdleTunnel({ userId: "user-1", environmentId: "env-laptop" }),
        ).toBe(false);

        expect(yield* client.wake({ userId: "user-1", environmentId: "env-lookup-fails" })).toEqual(
          { outcome: "noop" },
        );

        expect(
          yield* client.retainIdleTunnel({ userId: "user-1", environmentId: "env-sandbox" }),
        ).toBe(true);
        expect(yield* client.wake({ userId: "user-1", environmentId: "env-sandbox" })).toEqual({
          outcome: "woken",
        });
        expect(yield* client.wake({ userId: "user-1", environmentId: "env-sandbox" })).toEqual({
          outcome: "already_running",
        });

        const missingResult = yield* Effect.result(
          client.wake({ userId: "user-1", environmentId: "env-missing" }),
        );
        expect(Result.isFailure(missingResult)).toBe(true);
        if (Result.isFailure(missingResult)) {
          expect(isEnvironmentWakeRpcError(missingResult.failure)).toBe(true);
          expect(missingResult.failure).toMatchObject({
            environmentId: "env-missing",
            reason: "wake_failed",
          });
        }
      }).pipe(Effect.scoped);
    },
  );
});

const USER_ID = "user_1";
const USER_ENVIRONMENT_ID = sandboxEnvironmentIdForUser(USER_ID);
const PROMPT = {
  verificationUri: "https://accounts.clerk.dev/oauth/device?user_code=ABCD-EFGH",
  userCode: "ABCD-EFGH",
};

/** One Daytona project: sandboxes found by owner and environment labels, names unique. */
const makeEnsureHarness = (options: {
  readonly sandboxes?: ReadonlyArray<{ readonly userId: string; readonly paused?: boolean }>;
  readonly provisioning?: boolean;
  /** The create loses to another call, whose sandbox the search then shows. */
  readonly createConflict?: boolean;
  /** The sandbox holds a credential, so its process needs no approval. */
  readonly authorized?: boolean;
}) => {
  const sandboxes = new Map(
    (options.sandboxes ?? []).map((sandbox) => [
      sandbox.userId,
      { ref: { ...SANDBOX_REF, externalId: `sbx-${sandbox.userId}` }, paused: !!sandbox.paused },
    ]),
  );
  const calls: Array<string> = [];
  const provider = SandboxProvider.SandboxProvider.of({
    capabilities: () => SandboxProvider.UNSUPPORTED_SANDBOX_CAPABILITIES,
    create: (request) => {
      const userId = request.labels?.["t3.user_id"] ?? "";
      calls.push(`create:${userId}:${request.environmentId}`);
      sandboxes.set(userId, {
        ref: { ...SANDBOX_REF, externalId: `sbx-${userId}` },
        paused: false,
      });
      return options.createConflict
        ? Effect.fail(
            new SandboxProvider.SandboxProvisionError({
              environmentId: request.environmentId,
              providerKind: "daytona_v2",
              operation: "create",
              reason: "provider_failure",
            }),
          )
        : Effect.succeed({
            environmentId: request.environmentId,
            ref: sandboxes.get(userId)!.ref,
            state: "running",
            capabilities: SandboxProvider.UNSUPPORTED_SANDBOX_CAPABILITIES,
            createdAt: "2026-12-04T00:00:00.000Z",
          });
    },
    wake: (request) => {
      const sandbox = [...sandboxes.values()].find(
        (entry) => entry.ref.externalId === request.ref.externalId,
      )!;
      calls.push(`wake:${request.ref.externalId}`);
      const outcome = sandbox.paused ? ("woken" as const) : ("already_running" as const);
      sandbox.paused = false;
      return Effect.succeed({
        environmentId: request.environmentId,
        ref: request.ref,
        state: "running",
        outcome,
        wokeAt: "2026-12-04T00:00:00.000Z",
      });
    },
    pause: () => Effect.die("unused"),
    status: () => Effect.die("unused"),
    destroy: () => Effect.die("unused"),
  });
  const layer = SandboxWakeWorker.layerEnvironmentWakeRpcHandlers.pipe(
    Layer.provide(
      Layer.succeed(
        SandboxWakeWorker.EnvironmentSandboxRegistry,
        SandboxWakeWorker.EnvironmentSandboxRegistry.of({
          findByEnvironment: (target) =>
            Effect.sync(() => {
              const sandbox = sandboxes.get(target.userId);
              return sandbox !== undefined &&
                target.environmentId === sandboxEnvironmentIdForUser(target.userId)
                ? Option.some(sandbox.ref)
                : Option.none();
            }),
        }),
      ),
    ),
    Layer.provide(Layer.succeed(SandboxProvider.SandboxProvider, provider)),
    Layer.provide(
      options.provisioning === false
        ? Layer.empty
        : Layer.succeed(
            SandboxWakeWorker.SandboxProvisioner,
            SandboxWakeWorker.SandboxProvisioner.of({
              createRequest: ({ userId, environmentId }) => ({
                environmentId,
                providerKind: "daytona_v2",
                providerInstanceId: SANDBOX_REF.providerInstanceId,
                labels: { "t3.user_id": userId },
              }),
              startLink: ({ userId, environmentId, ref, linked }) => {
                calls.push(
                  `link:${ref.externalId}:${environmentId}:${userId}:${linked ? "linked" : "unlinked"}`,
                );
                return Effect.succeed(
                  options.authorized
                    ? { status: "authorized" as const }
                    : { status: "needs_approval" as const, ...PROMPT },
                );
              },
            }),
          ),
    ),
  );
  const ensure = (request: SandboxEnsureRequest) =>
    EnvironmentWakeRpcs.accessHandler("ensureSandbox").pipe(
      Effect.flatMap((handler) => handler(request, {} as never)),
      Effect.provide(layer),
    );
  return { calls, ensure };
};

describe("SandboxWakeWorker.ensureSandbox", () => {
  const needsApproval = {
    status: "needs_approval",
    environmentId: USER_ENVIRONMENT_ID,
    ...PROMPT,
  };

  it.effect("creates the account's sandbox when it has none and starts the link", () =>
    Effect.gen(function* () {
      // Another account's sandbox is in the same project and stays untouched.
      const { calls, ensure } = makeEnsureHarness({ sandboxes: [{ userId: "user_2" }] });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual(needsApproval);
      expect(calls).toEqual([
        `create:${USER_ID}:${USER_ENVIRONMENT_ID}`,
        `link:sbx-${USER_ID}:${USER_ENVIRONMENT_ID}:${USER_ID}:unlinked`,
      ]);
    }),
  );

  it.effect("wakes a paused linked sandbox, makes sure its server runs, then answers ready", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({
        sandboxes: [{ userId: USER_ID, paused: true }],
        authorized: true,
      });
      expect(yield* ensure({ userId: USER_ID, linked: true })).toEqual({
        status: "ready",
        environmentId: USER_ENVIRONMENT_ID,
      });
      expect(calls).toEqual([
        `wake:sbx-${USER_ID}`,
        `link:sbx-${USER_ID}:${USER_ENVIRONMENT_ID}:${USER_ID}:linked`,
      ]);
    }),
  );

  it.effect("asks for approval again when a linked sandbox lost its credential", () =>
    Effect.gen(function* () {
      const { ensure } = makeEnsureHarness({ sandboxes: [{ userId: USER_ID }] });
      expect(yield* ensure({ userId: USER_ID, linked: true })).toEqual(needsApproval);
    }),
  );

  it.effect("answers starting while an authorized sandbox is not linked at the relay yet", () =>
    Effect.gen(function* () {
      const { ensure } = makeEnsureHarness({ sandboxes: [{ userId: USER_ID }], authorized: true });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual({
        status: "starting",
        environmentId: USER_ENVIRONMENT_ID,
      });
    }),
  );

  it.effect("starts the link again for a sandbox that is not linked", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({ sandboxes: [{ userId: USER_ID }] });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual(needsApproval);
      expect(calls).toEqual([
        `wake:sbx-${USER_ID}`,
        `link:sbx-${USER_ID}:${USER_ENVIRONMENT_ID}:${USER_ID}:unlinked`,
      ]);
    }),
  );

  it.effect("uses the sandbox another call created when its own create conflicts", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({ createConflict: true });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual(needsApproval);
      expect(calls).toEqual([
        `create:${USER_ID}:${USER_ENVIRONMENT_ID}`,
        `link:sbx-${USER_ID}:${USER_ENVIRONMENT_ID}:${USER_ID}:unlinked`,
      ]);
    }),
  );

  it.effect("answers unavailable and touches nothing when provisioning is off", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({
        provisioning: false,
        sandboxes: [{ userId: USER_ID, paused: true }],
      });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual({
        status: "unavailable",
      });
      expect(calls).toEqual([]);
    }),
  );

  it("derives an environment id that is a valid EnvironmentId", () => {
    expect(EnvironmentId.make(USER_ENVIRONMENT_ID)).toBe(USER_ENVIRONMENT_ID);
  });
});
