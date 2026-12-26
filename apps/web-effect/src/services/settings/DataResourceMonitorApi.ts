import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type ResourceTelemetryHistory,
  type ResourceTelemetryHistoryInput,
  type ResourceTelemetrySnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { type ServerProcessSignal } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Environments from "../Environments.ts";
import * as T3Rpc from "../T3Rpc.ts";
import { incrementalHistory } from "../incrementalHistory.ts";

export class ResourceMonitorRequestError extends Schema.TaggedError<ResourceMonitorRequestError>()(
  "ResourceMonitorRequestError",
  {
    operation: Schema.Literals(["resourceTelemetry", "resourceTelemetryHistory", "retry"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Resource monitor operation '${this.operation}' failed`;
  }
}

/** Raised by both the resource monitor and SettingsDataApi.signalProcess. */
export class ProcessSignalError extends Schema.TaggedError<ProcessSignalError>()(
  "ProcessSignalError",
  {
    pid: Schema.Number,
    signal: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not send ${this.signal} to process ${this.pid}`;
  }
}

/** The Diagnostics resource monitor's half of SettingsDataApi: apps/web's resource telemetry. */
export interface DataResourceMonitorApi {
  /** Live native snapshots; the server samples only while someone follows this. */
  readonly resourceTelemetry: Stream.Stream<ResourceTelemetrySnapshot, ResourceMonitorRequestError>;
  readonly resourceTelemetryHistory: (
    input: ResourceTelemetryHistoryInput,
  ) => Effect.Effect<
    ResourceTelemetryHistory,
    ResourceMonitorRequestError | Environments.ClientError
  >;
  readonly retryResourceTelemetry: Effect.Effect<
    void,
    ResourceMonitorRequestError | Environments.ClientError
  >;
  /** `message` is the server's reason when it did not signal the process. */
  readonly sendProcessSignal: (input: {
    readonly pid: number;
    readonly startTimeMs: number;
    readonly signal: ServerProcessSignal;
  }) => Effect.Effect<
    { readonly signaled: boolean; readonly message: string | null },
    ProcessSignalError | Environments.ClientError
  >;
}

export const make = Effect.map(T3Rpc.T3Rpc, (rpc): DataResourceMonitorApi => {
  const readHistory = incrementalHistory((input: ResourceTelemetryHistoryInput) =>
    Effect.flatMap(rpc.client, (client) =>
      client[WS_METHODS.serverGetResourceTelemetryHistory](input),
    ),
  );
  return {
    resourceTelemetry: rpc
      .follow((client) => client[WS_METHODS.subscribeResourceTelemetry]({}))
      .pipe(
        Stream.mapError(
          (cause) => new ResourceMonitorRequestError({ operation: "resourceTelemetry", cause }),
        ),
      ),
    resourceTelemetryHistory: Effect.fn("SettingsDataApi.resourceTelemetryHistory")(
      function* (input) {
        return yield* readHistory(input).pipe(
          Effect.mapError(
            (cause) =>
              new ResourceMonitorRequestError({ operation: "resourceTelemetryHistory", cause }),
          ),
        );
      },
    ),
    retryResourceTelemetry: Effect.gen(function* () {
      const client = yield* rpc.client;
      yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(
        Effect.mapError((cause) => new ResourceMonitorRequestError({ operation: "retry", cause })),
      );
    }),
    sendProcessSignal: Effect.fn("SettingsDataApi.sendProcessSignal")(function* (input) {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.serverSignalProcess](input).pipe(
        Effect.mapError(
          (cause) => new ProcessSignalError({ pid: input.pid, signal: input.signal, cause }),
        ),
      );
      return { signaled: result.signaled, message: Option.getOrNull(result.message) };
    }),
  };
});
