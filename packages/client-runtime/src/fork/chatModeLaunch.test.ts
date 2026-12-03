import {
  CommandId,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { startThreadTurn } from "../operations/commands.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-chat-launch"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONNECTED_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  phase: "connected",
};

const makeSupervisorLayer = (launches: Array<OrchestrationV2ThreadLaunchInput>) =>
  Layer.effect(
    EnvironmentSupervisor.EnvironmentSupervisor,
    Effect.gen(function* () {
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.launchThread]: (
          launchInput: OrchestrationV2ThreadLaunchInput,
        ) =>
          Effect.sync(() => {
            launches.push(launchInput);
            return {
              threadId: launchInput.threadId ?? v2ThreadId,
              projection: v2Projection,
              resumed: false,
            };
          }),
      } as unknown as WsRpcProtocolClient;
      const session: RpcSession.RpcSession = {
        client,
        initialConfig: Effect.succeed({
          environment: { capabilities: { repositoryIdentity: true } },
        } as never),
        subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };
      return EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_STATE),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
    }),
  ).pipe(
    Layer.provideMerge(
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  );

it.effect("forwards bootstrap.createThread.chat into launchThread and omits it when unset", () =>
  Effect.gen(function* () {
    const launches: Array<OrchestrationV2ThreadLaunchInput> = [];
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.1-codex",
    };

    const run = (chat: boolean | undefined, suffix: string) =>
      startThreadTurn({
        commandId: CommandId.make(`cmd:launch-${suffix}`),
        threadId: ThreadId.make(`thread:launch-${suffix}`),
        message: {
          messageId: MessageId.make(`msg:launch-${suffix}`),
          role: "user",
          text: "Hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId: ProjectId.make("project:launch"),
            title: "Launch Test",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            ...(chat === undefined ? {} : { chat }),
            createdAt: "2026-12-02T10:00:00.000Z",
          },
        },
      });

    yield* run(true, "chat").pipe(Effect.provide(makeSupervisorLayer(launches)));
    yield* run(undefined, "classic").pipe(Effect.provide(makeSupervisorLayer(launches)));

    expect(launches).toHaveLength(2);
    expect(launches[0]?.chat).toBe(true);
    expect("chat" in launches[1]!).toBe(false);
  }),
);
