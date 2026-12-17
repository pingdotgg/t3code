import * as Stream from "effect/Stream";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, type ResourceMonitorProcessSample } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { TestClock } from "effect/testing";

import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";
import * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as CodexStallDiagnostics from "./CodexStallDiagnostics.ts";

const PID = process.pid + 100;
const secret = "private-prompt-token-and-command";
const input = { pid: PID, providerSessionId: ProviderSessionId.make("diagnostics-session") };
const host = {
  sampledAt: 0,
  cpuUtilization: 0.9,
  cpuCount: 4,
  availableMemoryBytes: 100,
  totalMemoryBytes: 1_000,
};

function layerTelemetry(children = 1) {
  const processes: Array<ResourceMonitorProcessSample> = Array.from(
    { length: children + 2 },
    (_, index) => ({
      pid: PID + index,
      ppid: index === 0 || index === children + 1 ? process.pid : PID,
      startTimeMs: 1,
      runTimeMs: 1_000,
      name: secret,
      command: secret,
      status: "Sleeping",
      cpuPercent: 12,
      cpuTimeMs: 20,
      residentBytes: 4_096,
      virtualBytes: 8_192,
      ioReadBytes: 0,
      ioWriteBytes: 0,
      ioSemantics: "storage",
    }),
  );
  return ResourceTelemetry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NativeTelemetryClient.layerTest({
          sampleNow: Effect.succeed({
            generation: 0,
            snapshot: {
              version: 3,
              type: "snapshot",
              sequence: 1,
              sampledAtUnixMs: 0,
              collectionDurationMicros: 1,
              scannedProcessCount: processes.length,
              retainedProcessCount: processes.length,
              inaccessibleProcessCount: 0,
              processes,
            },
          }),
        }),
        DesktopTelemetryReceiver.layerTest(),
        ResourceAttribution.layer,
      ),
    ),
  );
}
const layerHost = Layer.mock(HostResources.HostResources)({ read: Effect.succeed(host) });

describe("CodexStallDiagnostics", () => {
  it.effect(
    "persists request ages and process resources without protocol or command payloads",
    () =>
      Effect.gen(function* () {
        const diagnostics = yield* CodexStallDiagnostics.make(input);
        const outgoing = (id: number, method: string) =>
          diagnostics.observeProtocol({
            direction: "outgoing",
            stage: "decoded",
            payload: { id, method, params: { prompt: secret } },
          });
        yield* outgoing(1, "turn/start");
        yield* outgoing(2, "account/read");
        yield* diagnostics.observeProtocol({
          direction: "incoming",
          stage: "decoded",
          payload: { id: 2, result: { accessToken: secret } },
        });
        yield* diagnostics.observeProtocol({
          direction: "incoming",
          stage: "decoded",
          payload: { id: 1, method: "approval/request", params: { command: secret } },
        });
        yield* diagnostics.observeProtocol({
          direction: "incoming",
          stage: "decoded",
          payload: { id: 3, error: { code: -32_000, message: secret } },
        });
        yield* TestClock.adjust("2 seconds");
        const snapshot = yield* diagnostics.snapshot;
        assert.deepEqual(snapshot.pendingRequests, [{ method: "turn/start", ageMs: 2_000 }]);
        assert.equal(snapshot.lastIncomingAgeMs, 2_000);
        assert.deepEqual(snapshot.recentErrors, [{ at: 0, category: "rpc_error", code: -32_000 }]);
        assert.deepEqual(snapshot.host, host);
        assert.deepEqual(
          snapshot.resources?.entries.map((entry) => entry.pid),
          [PID, PID + 1],
        );
        assert.equal(snapshot.resources?.entries[0]?.residentBytes, 4_096);
        const messages: Array<unknown> = [];
        yield* diagnostics.capture().pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                messages.push(message);
              }),
            ]),
          ),
        );
        const log = JSON.stringify(messages);
        assert.include(log, "orchestration-v2.codex-stall-diagnostics");
        assert.include(log, "diagnostics-session");
        assert.notInclude(log, secret);
        assert.notInclude(JSON.stringify(snapshot), secret);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerTelemetry(), layerHost))),
  );

  it.effect(
    "caps retained metadata and recognizes transport markers split across stderr chunks",
    () =>
      Effect.gen(function* () {
        const diagnostics = yield* CodexStallDiagnostics.make(input);
        for (let id = 0; id < 100; id++) {
          yield* diagnostics.observeProtocol({
            direction: "outgoing",
            stage: "decoded",
            payload: { id, method: id === 0 ? secret : "turn/start", params: secret },
          });
          yield* diagnostics.observeProtocol({
            direction: "incoming",
            stage: "decoded",
            payload: { id: id + 1_000, error: { code: id, message: secret } },
          });
        }
        const encoder = new TextEncoder();
        yield* diagnostics.observeStderr(encoder.encode(`${secret} KeepAlive`));
        yield* diagnostics.observeStderr(encoder.encode(`TimedOut ${secret}`));
        yield* diagnostics.observeProtocol({
          direction: "incoming",
          stage: "decode_failed",
          payload: secret,
        });
        const snapshot = yield* diagnostics.snapshot;
        assert.lengthOf(snapshot.pendingRequests, 32);
        assert.equal(snapshot.droppedRequests, 68);
        assert.equal(snapshot.pendingRequests[0]?.method, "unknown");
        assert.lengthOf(snapshot.recentErrors, 8);
        assert.deepEqual(
          snapshot.recentErrors.slice(-2).map((error) => error.category),
          ["transport_timeout", "protocol_decode_failed"],
        );
        assert.lengthOf(snapshot.resources?.entries ?? [], 32);
        assert.isTrue(snapshot.resources?.truncated);
        assert.notInclude(JSON.stringify(snapshot), secret);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerTelemetry(40), layerHost))),
  );

  it.effect.each(["cached", "stuck", "failed"] as const)(
    "keeps evidence collection bounded when telemetry is %s",
    (condition) =>
      Effect.gen(function* () {
        const telemetry = yield* ResourceTelemetry.ResourceTelemetry;
        yield* telemetry.refresh;
        const diagnostics = yield* CodexStallDiagnostics.make(input).pipe(
          Effect.provideService(ResourceTelemetry.ResourceTelemetry, {
            ...telemetry,
            refresh: condition === "failed" ? Effect.die(secret) : Effect.never,
            latest:
              condition === "cached"
                ? telemetry.latest
                : condition === "failed"
                  ? Effect.die(secret)
                  : Effect.never,
          }),
          Effect.provideService(HostResources.HostResources, {
            read: condition === "failed" ? Effect.die(secret) : Effect.never,
            pressure: Stream.empty,
            readPressure: Effect.never,
          }),
        );
        const reading = yield* diagnostics.snapshot.pipe(Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        const snapshot = yield* Fiber.join(reading);
        assert.isNull(snapshot.host);
        if (condition === "cached") assert.equal(snapshot.resources?.entries[0]?.pid, PID);
        else assert.isNull(snapshot.resources);
        assert.notInclude(JSON.stringify(snapshot), secret);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerTelemetry(), layerHost))),
  );
});
