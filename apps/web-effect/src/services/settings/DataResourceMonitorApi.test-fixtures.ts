import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { type DataResourceMonitorApi } from "./DataResourceMonitorApi.ts";
import {
  resourceTelemetryHistory,
  resourceTelemetrySnapshot,
} from "../../../testkit/fixtures/Diagnostics.ts";

/** Play-test data: a healthy native monitor in a browser session, as apps/web shows it. */
export const memory: DataResourceMonitorApi = {
  resourceTelemetry: Stream.make(resourceTelemetrySnapshot),
  resourceTelemetryHistory: (input) => Effect.succeed(resourceTelemetryHistory(input)),
  retryResourceTelemetry: Effect.void,
  sendProcessSignal: () => Effect.succeed({ signaled: true, message: null }),
};
