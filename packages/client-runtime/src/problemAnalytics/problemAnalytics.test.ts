import { createAnalytics, lintPlan, planJson } from "@gils/analytics";
import { createMemoryIngest, memoryKeyValue, memoryPersistence } from "@gils/analytics/testing";
import { analyticsProxy } from "@gils/analytics/worker";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import plan from "./plan.ts";
import { createRageClickDetector } from "./rageClicks.ts";
import { methodId, rpcFailureReason } from "./rpcFailure.ts";
import { batchResult, connectionTransport, type ProblemAnalyticsSend } from "./transport.ts";

describe("plan", () => {
  it("passes the Gils Analytics plan lint", () => {
    expect(lintPlan(planJson(plan))).toEqual([]);
  });
});

describe("connectionTransport", () => {
  it("keeps a batch when no server took it, drops one the service rejected", () => {
    expect(batchResult(null)).toEqual({ kind: "retry", status: 0 });
    expect(batchResult({ status: 0, body: null })).toEqual({ kind: "retry", status: 0 });
    expect(batchResult({ status: 503, body: null })).toEqual({ kind: "retry", status: 503 });
    expect(batchResult({ status: 429, body: null })).toEqual({ kind: "retry", status: 429 });
    expect(batchResult({ status: 400, body: null })).toEqual({ kind: "drop", status: 400 });
  });

  it("delivers the plan's events through the server to the service", async () => {
    const ingest = createMemoryIngest();
    // The Worker's route (tools/voice-server/cloud) behind the T3 server, with the JSON crossing.
    const proxy = analyticsProxy(ingest, {
      app: "t3code",
      env: "production",
      plan,
      base: "/v1/analytics",
    });
    const send: ProblemAnalyticsSend = async (route, body) => {
      const response = await proxy(
        new Request(`https://worker.test/v1/analytics/${route}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
      return response === null ? null : { status: response.status, body: await response.json() };
    };
    const analytics = createAnalytics({
      app: "t3code",
      appName: "T3 Code",
      plan,
      version: "0.1.13",
      locale: () => "de",
      platform: "android-native",
      os: "android",
      device: "phone",
      transport: connectionTransport(send),
      storage: memoryKeyValue(),
      queue: memoryPersistence(),
      auto: { vitals: false, lifecycle: false, pwa: false, connectivity: false, errors: false },
    });
    await analytics.consent.grant();
    analytics.track("voice_failed", { stage: "upload", reason: "stalled", audio_ms: 4_000 });
    analytics.track("rage_click", { target: "button", clicks: 4 });
    await analytics.flush();
    const names = ingest.events.map((stored) => stored.event.name);
    expect(names).toContain("voice_failed");
    expect(names).toContain("rage_click");
    expect(ingest.rejected).toEqual({});
    analytics.destroy();
  });
});

describe("createRageClickDetector", () => {
  it("reports a burst of three or more clicks on one control once, when it ends", () => {
    const reports: unknown[] = [];
    const detector = createRageClickDetector((rage) => reports.push(rage));
    const save = {};
    for (const at of [0, 300, 600, 900]) detector.click(save, "button", at);
    expect(reports).toEqual([]);
    detector.flush(2_000);
    expect(reports).toEqual([{ target: "button", clicks: 4 }]);
  });

  it("ignores slow clicks, double clicks and clicks spread over controls", () => {
    const reports: unknown[] = [];
    const detector = createRageClickDetector((rage) => reports.push(rage));
    const a = {};
    const b = {};
    detector.click(a, "button", 0);
    detector.click(a, "button", 200);
    detector.click(b, "link", 400);
    detector.click(a, "button", 600);
    detector.click(a, "button", 2_000);
    detector.click(a, "button", 3_500);
    detector.end();
    expect(reports).toEqual([]);
  });
});

describe("rpcFailureReason", () => {
  it("names how a command failed and skips interruptions", () => {
    expect(rpcFailureReason(Cause.interrupt())).toBeNull();
    expect(
      rpcFailureReason(
        Cause.fail(new EnvironmentRpcUnavailableError({ environmentId: "e", message: "gone" })),
      ),
    ).toBe("disconnected");
    expect(rpcFailureReason(Cause.fail({ _tag: "GitCommandError" }))).toBe("rejected");
    expect(rpcFailureReason(Cause.die(new Error("boom")))).toBe("server_error");
  });

  it("turns method names into the plan's id form", () => {
    expect(methodId("server.getHostResources")).toBe("server.get_host_resources");
  });
});
