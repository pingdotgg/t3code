import { describe, expect, it } from "vite-plus/test";
import { parseAntigravityCliQuota } from "./antigravityCliQuota.ts";

const checkedAt = "2026-11-26T19:43:00Z";
const report = {
  status: "SUCCESS",
  num_turns: 0,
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
              remaining_fraction: 0.75,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-11-27T00:42:59Z",
            },
            {
              id: "gemini-disabled",
              name: "Disabled",
              window: "other",
              disabled: true,
              remaining_fraction: 0.25,
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.4,
            },
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.6,
            },
          ],
        },
      ],
    },
  },
};

describe("Antigravity CLI quota", () => {
  it("keeps the two Gemini limits and omits the CLI's placeholder reset", () => {
    const snapshot = parseAntigravityCliQuota(JSON.stringify(report), checkedAt);
    expect(snapshot?.quotaAccounts).toEqual([
      {
        id: "Gemini Models",
        label: "Gemini Models",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Five Hour Limit",
            usedPercent: 100,
            resetsAt: "2026-11-27T00:42:59.000Z",
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly Limit",
            usedPercent: 25,
          },
        ],
      },
    ]);
  });

  it("rejects model responses and failed commands", () => {
    const parse = (variant: unknown) =>
      parseAntigravityCliQuota(JSON.stringify(variant), checkedAt);
    expect(parse({ ...report, num_turns: 1 })).toBeUndefined();
    expect(parse({ ...report, status: "ERROR" })).toBeUndefined();
    expect(parse({ ...report, command: undefined })).toBeUndefined();
  });
});
