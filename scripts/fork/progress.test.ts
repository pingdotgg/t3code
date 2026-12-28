import { describe, expect, it } from "@effect/vitest";
import { ProgressReportHttpInput } from "@t3tools/contracts/progress";
import * as Schema from "effect/Schema";
import { afterEach, vi } from "vite-plus/test";

import { createBuildProgressReporter } from "./progress.ts";

const decodeReport = Schema.decodeUnknownSync(ProgressReportHttpInput);
const env = {
  T3CODE_PROGRESS_URL: "http://127.0.0.1:3773/api/progress",
  T3CODE_PROGRESS_TOKEN: "test-progress-token",
  T3CODE_THREAD_ID: "mcp:launch:build",
};
const lanes = [
  { id: "android", label: "Android" },
  { id: "web", label: "Web" },
];

function setup() {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  const reports: ProgressReportHttpInput[] = [];
  const respond = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe(env.T3CODE_PROGRESS_URL);
    expect(init.redirect).toBe("error");
    expect(init.headers).toMatchObject({ authorization: "Bearer " + env.T3CODE_PROGRESS_TOKEN });
    reports.push(decodeReport(JSON.parse(String(init.body))));
    return respond();
  });
  const reporter = createBuildProgressReporter({ id: "release", label: "Release", env });
  return { reporter, reports, respond };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("release progress", () => {
  it("recovers a failed registration, refreshes a quiet build and stops after finish", async () => {
    const { reporter, reports, respond } = setup();
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    respond.mockResolvedValueOnce(new Response(null, { status: 503 }));
    reporter.registerLanes(lanes, 180);
    await reporter.flush();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("HTTP 503"));
    expect(log.mock.calls.flat().join("")).not.toContain(env.T3CODE_PROGRESS_TOKEN);
    reporter.lane("android").ingestLogChunk("> Task :app:compileReleaseKotlin", 123);
    await reporter.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reports).toHaveLength(3);
    expect(reports.at(-1)).toMatchObject({
      threadId: env.T3CODE_THREAD_ID,
      etaSeconds: 120,
      lanes: [
        { id: "android", state: "normal", detail: "Gradle :app:compileReleaseKotlin", pid: 123 },
        { id: "web", state: "paused" },
      ],
    });
    await reporter.finish("error", "Stopped");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reports).toHaveLength(4);
    expect(reports.at(-1)).toMatchObject({ state: "error", detail: "Stopped" });
  });

  it("never lets late requests overwrite completion and coalesces updates while blocked", async () => {
    const { reporter, reports, respond } = setup();
    const first = Promise.withResolvers<Response>();
    respond.mockReturnValueOnce(first.promise);
    reporter.registerLanes(lanes);
    reporter.updateLane("android", { state: "normal", percent: 20 });
    reporter.updateLane("android", { state: "completed", percent: 100 });
    reporter.updateLane("web", { state: "completed", percent: 100 });
    const done = reporter.finish("completed");
    expect(reports).toHaveLength(1);
    first.resolve(new Response(null));
    await done;
    expect(reports).toHaveLength(2);
    expect(reports.at(-1)).toMatchObject({
      state: "completed",
      percent: 100,
      lanes: [
        { id: "android", state: "completed" },
        { id: "web", state: "completed" },
      ],
    });
  });

  it("retries a lost final snapshot once without delaying later work indefinitely", async () => {
    const { reporter, reports, respond } = setup();
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    reporter.registerLanes(lanes);
    await reporter.flush();
    respond.mockRejectedValueOnce(new Error("offline"));
    await reporter.finish("completed");
    expect(reports).toHaveLength(3);
    expect(reports[2]).toEqual(reports[1]);
    expect(reports[2]?.state).toBe("completed");
  });

  it("explains missing service context without disclosing the token", () => {
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const reporter = createBuildProgressReporter({
      id: "release",
      label: "Release",
      env: { INVOCATION_ID: "service", T3CODE_PROGRESS_TOKEN: env.T3CODE_PROGRESS_TOKEN },
    });
    reporter.registerLanes(lanes);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("scripts/fork/progress-service"));
    expect(log.mock.calls.flat().join("")).not.toContain(env.T3CODE_PROGRESS_TOKEN);
  });
});
