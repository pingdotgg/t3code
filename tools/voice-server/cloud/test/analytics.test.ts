import { createAnalytics, type Transport } from "@gils/analytics";
import { createMemoryIngest, memoryKeyValue, memoryPersistence } from "@gils/analytics/testing";
import { describe, expect, it } from "vitest";

import plan from "../../../../packages/client-runtime/src/problemAnalytics/plan.ts";
import { forwardAnalytics } from "../src/analytics.ts";

const post = (path: string, body: unknown) =>
  new Request(`https://gils-voice.test${path}`, { method: "POST", body: JSON.stringify(body) });

describe("analytics route", () => {
  it("passes T3 Code's planned events on to Gils Analytics", async () => {
    const ingest = createMemoryIngest();
    const sent: Array<{ route: string; status: number }> = [];
    const transport: Transport = {
      async batch(body) {
        const response = await forwardAnalytics(post("/v1/analytics/batch", body), ingest);
        sent.push({ route: "batch", status: response?.status ?? 0 });
        return response?.ok
          ? { kind: "ok", response: await response.json() }
          : { kind: "retry", status: response?.status ?? 0 };
      },
      beacon: () => true,
      delete: async () => true,
    };
    const analytics = createAnalytics({
      app: "t3code",
      appName: "T3 Code",
      plan,
      version: "0.1.13",
      locale: () => "en",
      platform: "web",
      transport,
      storage: memoryKeyValue(),
      queue: memoryPersistence(),
      auto: { vitals: false, lifecycle: false, pwa: false, connectivity: false, errors: false },
    });
    await analytics.consent.grant();
    analytics.track("voice_done", { ms: 9_000, audio_ms: 4_000, slow: true, handed_over: false });
    await analytics.flush();
    analytics.destroy();
    expect(sent).toEqual([{ route: "batch", status: 200 }]);
    expect(ingest.events.map((stored) => stored.event.name)).toContain("voice_done");
    expect(ingest.rejected).toEqual({});
  });

  it("leaves other paths to the rest of the Worker", async () => {
    expect(await forwardAnalytics(post("/v1/transcribe", {}), createMemoryIngest())).toBeNull();
  });
});
