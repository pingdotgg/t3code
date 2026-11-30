import { describe, expect, it } from "vite-plus/test";

import { parseAntigravityCliQuota } from "./antigravityCliQuota.ts";

describe("Antigravity CLI quota report", () => {
  const response = [
    "Gemini Models\tWeekly Limit Remaining\t76.5%\t2026-12-03T16:47:37Z",
    "Gemini Models\tFive Hour Limit Remaining\t100%\t2026-11-30T16:20:06Z",
    "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-04T23:50:12Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
    "Bad row\tWeekly Limit Remaining\t101%\t2026-12-03T16:47:37Z",
    "Unrecognized report line",
  ].join("\r\n");

  it("reads each model group and quota window, omitting unknown reset dates", () => {
    expect(
      parseAntigravityCliQuota(JSON.stringify({ status: "SUCCESS", num_turns: 0, response })),
    ).toMatchObject([
      {
        id: "gemini models:weekly",
        kind: "weekly",
        usedPercent: 23.5,
        resetsAt: "2026-12-03T16:47:37.000Z",
      },
      {
        id: "gemini models:session",
        kind: "session",
        usedPercent: 0,
        resetsAt: "2026-11-30T16:20:06.000Z",
      },
      {
        id: "claude and gpt models:weekly",
        kind: "weekly",
        usedPercent: 100,
        resetsAt: "2026-12-04T23:50:12.000Z",
      },
      { id: "claude and gpt models:session", kind: "session", usedPercent: 0 },
    ]);
    expect(
      parseAntigravityCliQuota(JSON.stringify({ status: "SUCCESS", num_turns: 0, response }))[3],
    ).not.toHaveProperty("resetsAt");
  });

  it("does not treat an agent response or failed read as an account quota", () => {
    expect(
      parseAntigravityCliQuota(JSON.stringify({ status: "SUCCESS", num_turns: 1, response })),
    ).toEqual([]);
    expect(
      parseAntigravityCliQuota(JSON.stringify({ status: "ERROR", num_turns: 0, response })),
    ).toEqual([]);
    expect(parseAntigravityCliQuota("not JSON")).toEqual([]);
  });
});
