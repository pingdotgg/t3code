import { describe, expect, it } from "@effect/vitest";

import { parseAntigravityUsageLimitsOutput } from "./AntigravityUsageLimits.ts";

describe("parseAntigravityUsageLimitsOutput", () => {
  it("parses Gemini and Claude/GPT quota buckets, omits epoch-0 resets, and orders Gemini before third-party", () => {
    const sample = JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.6950893402099609,
                  reset_time: "2026-12-09T17:46:24Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.7938048243522644,
                  reset_time: "2026-12-03T03:46:24Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAntigravityUsageLimitsOutput(sample, {
      checkedAt: "2026-12-02T23:28:12.000Z",
      credentialFingerprint: "instance:antigravity_xidet",
    });

    expect(parsed).toEqual({
      checkedAt: "2026-12-02T23:28:12.000Z",
      credentialFingerprint: "instance:antigravity_xidet",
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini 5h",
          usedPercent: 20.6,
          resetsAt: "2026-12-03T03:46:24.000Z",
          windowDurationMins: 300,
        },
        {
          id: "third-party-5h",
          kind: "session",
          label: "Claude/GPT 5h",
          usedPercent: 0,
          windowDurationMins: 300,
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini weekly",
          usedPercent: 30.5,
          resetsAt: "2026-12-09T17:46:24.000Z",
          windowDurationMins: 10080,
        },
        {
          id: "third-party-weekly",
          kind: "weekly",
          label: "Claude/GPT weekly",
          usedPercent: 0,
          windowDurationMins: 10080,
        },
      ],
    });
  });

  it("returns null on invalid JSON, non-SUCCESS status, or empty groups", () => {
    expect(
      parseAntigravityUsageLimitsOutput("not json", { checkedAt: "2026-12-02T23:28:12.000Z" }),
    ).toBeNull();
    expect(
      parseAntigravityUsageLimitsOutput(
        JSON.stringify({ status: "ERROR", command: { data: { groups: [] } } }),
        { checkedAt: "2026-12-02T23:28:12.000Z" },
      ),
    ).toBeNull();
    expect(
      parseAntigravityUsageLimitsOutput(
        JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }),
        { checkedAt: "2026-12-02T23:28:12.000Z" },
      ),
    ).toBeNull();
  });

  it("clamps out-of-range remaining fractions safely", () => {
    const sample = JSON.stringify({
      status: "SUCCESS",
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: -0.2,
                  reset_time: "2026-12-03T03:46:24Z",
                },
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 1.5,
                  reset_time: "invalid",
                },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAntigravityUsageLimitsOutput(sample, {
      checkedAt: "2026-12-02T23:28:12.000Z",
    });

    expect(parsed?.windows).toEqual([
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini 5h",
        usedPercent: 100,
        resetsAt: "2026-12-03T03:46:24.000Z",
        windowDurationMins: 300,
      },
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini weekly",
        usedPercent: 0,
        windowDurationMins: 10080,
      },
    ]);
  });
});
