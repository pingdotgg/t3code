import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type AuthEnvironmentScope,
  clientRpcRequiredScopes,
  LABSERVANT_WS_METHODS,
  requiredScopesForServerSettingsPatch,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { layerTest, makeCheckouts, TestSettings } from "./LabServant.testkit.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantWs from "./LabServantWs.ts";

const tested = Object.values(LABSERVANT_WS_METHODS);
type Tested = (typeof tested)[number];
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, Tested> =>
      !(tested as ReadonlyArray<string>).includes(tag),
  ),
);

const makeClient = () => RpcTest.makeClient(group);

const ALL_SCOPES = [
  AuthOrchestrationReadScope,
  AuthTerminalReadScope,
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
] as const;

/** A WebSocket RPC client for the four LabServant methods, holding `scopes`. */
const withClient = <A, E>(
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  use: (input: {
    readonly client: Effect.Success<ReturnType<typeof makeClient>>;
    readonly settings: TestSettings["Service"];
    readonly checkouts: Effect.Success<ReturnType<typeof makeCheckouts>>;
  }) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const checkouts = yield* makeCheckouts();
    return yield* Effect.gen(function* () {
      const client = yield* makeClient();
      return yield* use({ client, settings: yield* TestSettings, checkouts });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(group.toLayer(LabServantWs.handlers), RpcAuthorization.layer(scopes)).pipe(
          Layer.provideMerge(
            layerTest({ home: checkouts.home, exec: LabServantExec.makeFake().layer }),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

describe("LabServant over the WebSocket RPC", () => {
  it.effect("subscribes, follows the switch and answers actions with typed refusals", () =>
    withClient(ALL_SCOPES, ({ client, settings, checkouts }) =>
      Effect.gen(function* () {
        const updates = yield* Queue.unbounded<unknown>();
        yield* client[LABSERVANT_WS_METHODS.subscribe]({}).pipe(
          Stream.runForEach((update) => Queue.offer(updates, update)),
          Effect.forkScoped,
        );
        expect(yield* Queue.take(updates)).toEqual({
          _tag: "snapshot",
          snapshot: { enabled: false },
        });
        const disabled = yield* client[LABSERVANT_WS_METHODS.act]({ _tag: "source.update" }).pipe(
          Effect.flip,
        );
        expect(disabled).toMatchObject({ _tag: "LabServantRefusal", reason: "disabled" });

        yield* settings.set({
          enabled: true,
          sourcePath: checkouts.sourcePath,
          environmentsRoot: checkouts.root,
        });
        expect(yield* Queue.take(updates)).toMatchObject({
          _tag: "snapshot",
          snapshot: { enabled: true, configured: { ok: true }, importNeeded: true },
        });
        // Creation reaches its service, which fails on the unscripted `git status`.
        const reached = yield* client[LABSERVANT_WS_METHODS.act]({
          _tag: "environment.create",
          name: "haarlem",
          client: "ACME",
        }).pipe(Effect.flip);
        expect(reached).toMatchObject({ _tag: "LabServantCommandError", command: "git" });
        const missing = yield* client[LABSERVANT_WS_METHODS.read]({
          _tag: "job",
          jobId: "missing",
        }).pipe(Effect.flip);
        expect(missing).toMatchObject({ _tag: "LabServantRefusal", reason: "not-found" });

        yield* settings.set({ enabled: false });
        expect(yield* Queue.take(updates)).toEqual({
          _tag: "snapshot",
          snapshot: { enabled: false },
        });
      }),
    ),
  );

  it.effect("needs terminal read for output and the base scope for each method", () =>
    withClient([AuthOrchestrationReadScope], ({ client }) =>
      Effect.gen(function* () {
        const output = yield* client[LABSERVANT_WS_METHODS.subscribeOutput]({
          _tag: "job",
          jobId: "j",
          step: 0,
        }).pipe(Stream.runCollect, Effect.flip);
        expect(output).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
        const read = yield* client[LABSERVANT_WS_METHODS.read]({ _tag: "clients" }).pipe(
          Effect.flip,
        );
        expect(read).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
        const act = yield* client[LABSERVANT_WS_METHODS.act]({ _tag: "source.update" }).pipe(
          Effect.flip,
        );
        expect(act).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
      }),
    ),
  );

  it("derives extra scopes from the payload", () => {
    expect(
      clientRpcRequiredScopes(LABSERVANT_WS_METHODS.read, { _tag: "job", jobId: "j" }),
    ).toEqual([AuthFilesystemReadScope]);
    expect(
      clientRpcRequiredScopes(LABSERVANT_WS_METHODS.read, {
        _tag: "job",
        jobId: "j",
        output: true,
      }),
    ).toEqual([AuthFilesystemReadScope, AuthTerminalReadScope]);
    expect(
      clientRpcRequiredScopes(LABSERVANT_WS_METHODS.act, {
        _tag: "import",
        stateFile: "/x",
        dryRun: true,
      }),
    ).toEqual([AuthSettingsWriteScope, AuthTerminalOperateScope]);
    expect(clientRpcRequiredScopes(LABSERVANT_WS_METHODS.act, { _tag: "source.update" })).toEqual([
      AuthTerminalOperateScope,
    ]);
    // Turning LabServant on or pointing it elsewhere decides where host commands run.
    for (const labservant of [{ enabled: true }, { sourcePath: "/x" }, { environmentsRoot: "/y" }])
      expect(requiredScopesForServerSettingsPatch({ labservant })).toContain(
        AuthTerminalOperateScope,
      );
    expect(requiredScopesForServerSettingsPatch({ labservant: { defaultClient: "ACME" } })).toEqual(
      [AuthSettingsWriteScope],
    );
  });
});
