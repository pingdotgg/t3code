import {
  CommandId,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationRpcSchemas,
  TurnItemId,
  type OrchestrationCommand,
  type OrchestrationProjectedTurnItem,
  type OrchestrationThreadProjection,
  type OrchestrationTurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as RpcMessage from "effect/rpc/RpcMessage";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import * as RpcSession from "../rpc/session.ts";
import {
  fixtureNow,
  fixtureProjection,
  fixtureThreadId,
} from "../state/orchestrationTestFixtures.ts";
import { startThreadTurn } from "./commands.ts";

const ROW_COUNT = 600;
const OUTPUT_BYTES_PER_ROW = 8_192;

const HISTORICAL_FULL_PROJECTION_APPLICATION_BYTES = 10_371_419;
const HISTORICAL_FORMER_SEND_APPLICATION_BYTES = 10_371_678;
const FORMER_SEND_RPC_JSON_BYTES = 10_372_184;
const MAX_CURRENT_SEND_RPC_JSON_BYTES = 1_024;

const RPC_TRACE_CONTEXT = {
  traceId: "0".repeat(32),
  spanId: "0".repeat(16),
  sampled: true,
} as const;

const encodeGetThreadProjectionInput = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationRpcSchemas.getThreadProjection.input),
);
const encodeGetThreadProjectionOutput = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationRpcSchemas.getThreadProjection.output),
);
const encodeDispatchCommandInput = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationRpcSchemas.dispatchCommand.input),
);
const encodeDispatchCommandOutput = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationRpcSchemas.dispatchCommand.output),
);

function encodedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function encodedRpcRequestBytes(input: {
  readonly requestId: number;
  readonly tag: string;
  readonly payload: unknown;
}): number {
  const request = {
    _tag: "Request",
    id: input.requestId,
    tag: input.tag,
    payload: input.payload,
    ...RPC_TRACE_CONTEXT,
    headers: [],
  } satisfies RpcMessage.RequestEncoded;
  return encodedBytes(request);
}

function encodedRpcSuccessBytes(input: {
  readonly requestId: number;
  readonly value: unknown;
}): number {
  const response = {
    _tag: "Exit",
    requestId: input.requestId,
    exit: { _tag: "Success", value: input.value },
  } satisfies RpcMessage.ResponseExitEncoded;
  return encodedBytes(response);
}

function makeLargeProjection(): OrchestrationThreadProjection {
  const visibleTurnItems: OrchestrationProjectedTurnItem[] = Array.from(
    { length: ROW_COUNT },
    (_, index) => {
      const item: OrchestrationTurnItem = {
        id: TurnItemId.make(`item-${index}`),
        type: "command_execution",
        threadId: fixtureThreadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: index + 1,
        status: "completed",
        title: `Command ${index}`,
        input: `cmd-${index}`,
        output: "x".repeat(OUTPUT_BYTES_PER_ROW),
        exitCode: 0,
        startedAt: fixtureNow,
        completedAt: fixtureNow,
        updatedAt: fixtureNow,
      };
      return {
        position: index,
        visibility: "local",
        sourceThreadId: fixtureThreadId,
        sourceItemId: item.id,
        item,
      };
    },
  );

  return {
    ...fixtureProjection,
    turnItems: visibleTurnItems.map((row) => row.item),
    visibleTurnItems,
  };
}

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-perf"),
  label: "Performance fixture",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const layerTestRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(size)),
);

const makeSupervisor = Effect.fn("CommandPerformance.makeSupervisor")(function* (input: {
  readonly projection: OrchestrationThreadProjection;
  readonly projectionRequests: Array<unknown>;
  readonly projectionResponseBytes: { value: number };
  readonly commands: OrchestrationCommand[];
}) {
  const client = {
    [ORCHESTRATION_WS_METHODS.getThreadProjection]: (requestInput: unknown) =>
      Effect.sync(() => {
        input.projectionRequests.push(requestInput);
        input.projectionResponseBytes.value += encodedBytes(input.projection);
        return input.projection;
      }),
    [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command: OrchestrationCommand) =>
      Effect.sync(() => {
        input.commands.push(command);
        return { sequence: input.commands.length };
      }),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.succeed({
      environment: {
        capabilities: {
          repositoryIdentity: true,
          serverResolvedCommandContext: true,
        },
      },
    } as never),
    subscribeServerConfig: (requestInput = {}) => client.subscribeServerConfig(requestInput),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
});

describe("routine command transport budget", () => {
  it.effect("dispatches an implicit-auto message without a full projection round trip", () =>
    Effect.gen(function* () {
      const projection = makeLargeProjection();
      const projectionRequests: unknown[] = [];
      const projectionResponseBytes = { value: 0 };
      const commands: OrchestrationCommand[] = [];
      const supervisor = yield* makeSupervisor({
        projection,
        projectionRequests,
        projectionResponseBytes,
        commands,
      });

      const receipt = yield* startThreadTurn({
        commandId: CommandId.make("perf-send"),
        threadId: fixtureThreadId,
        message: {
          messageId: MessageId.make("message-perf"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        titleSeed: "continue",
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      const command = commands[0]!;
      if (command.type !== "message.dispatch") {
        throw new Error(`Expected message.dispatch, received ${command.type}`);
      }
      if ("projection" in receipt) {
        throw new Error("Expected a dispatch receipt");
      }
      const { deliveryIntent: _deliveryIntent, ...formerCommand } = command;

      const historicalApplicationBytes =
        encodedBytes(projection) + encodedBytes(formerCommand) + encodedBytes(receipt);
      const projectionRequestRpcJsonBytes = encodedRpcRequestBytes({
        requestId: 0,
        tag: ORCHESTRATION_WS_METHODS.getThreadProjection,
        payload: encodeGetThreadProjectionInput({ threadId: fixtureThreadId }),
      });
      const projectionResponseRpcJsonBytes = encodedRpcSuccessBytes({
        requestId: 0,
        value: encodeGetThreadProjectionOutput(projection),
      });
      const formerDispatchRequestRpcJsonBytes = encodedRpcRequestBytes({
        requestId: 1,
        tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
        payload: encodeDispatchCommandInput(formerCommand),
      });
      const currentDispatchRequestRpcJsonBytes = encodedRpcRequestBytes({
        requestId: 1,
        tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
        payload: encodeDispatchCommandInput(command),
      });
      const receiptRpcJsonBytes = encodedRpcSuccessBytes({
        requestId: 1,
        value: encodeDispatchCommandOutput(receipt),
      });
      const formerRpcJsonBytes =
        projectionRequestRpcJsonBytes +
        projectionResponseRpcJsonBytes +
        formerDispatchRequestRpcJsonBytes +
        receiptRpcJsonBytes;
      const currentRpcJsonBytes = currentDispatchRequestRpcJsonBytes + receiptRpcJsonBytes;

      expect(encodedBytes(projection)).toBe(HISTORICAL_FULL_PROJECTION_APPLICATION_BYTES);
      expect(historicalApplicationBytes).toBe(HISTORICAL_FORMER_SEND_APPLICATION_BYTES);
      expect(formerRpcJsonBytes).toBe(FORMER_SEND_RPC_JSON_BYTES);
      expect(projectionRequests).toEqual([]);
      expect(projectionResponseBytes.value).toBe(0);
      expect(command).toMatchObject({
        type: "message.dispatch",
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
      });
      expect(currentRpcJsonBytes).toBeLessThanOrEqual(MAX_CURRENT_SEND_RPC_JSON_BYTES);
      expect(currentRpcJsonBytes / formerRpcJsonBytes).toBeLessThanOrEqual(0.000_06);
    }).pipe(Effect.provide(layerTestRandom)),
  );
});
