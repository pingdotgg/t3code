import { USAGE_CONTRACT_VERSION, UsageDay, type UsageSummary } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { emptyUsageReason } from "./usageProgress.ts";

function summary(): UsageSummary {
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-09-05T12:00:00Z",
    timeZone: "UTC",
    sinceDay: UsageDay.make("2026-09-05"),
    untilDay: UsageDay.make("2026-09-05"),
    buckets: [],
    sources: [],
    pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
    scanDurationMs: 1,
  };
}

it("does not call an unfinished or failed read empty", () => {
  const answered = { summary: summary(), error: null };
  const reconnecting = { summary: null, error: null };
  const failed = { summary: null, error: "This environment could not report usage." };

  expect(emptyUsageReason([answered, reconnecting])).toBe("pending");
  expect(emptyUsageReason([failed, failed])).toBe("failed");
  expect(emptyUsageReason([answered, failed])).toBeNull();
});
