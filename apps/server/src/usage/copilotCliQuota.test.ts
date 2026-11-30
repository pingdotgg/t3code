import { expect, it } from "vite-plus/test";

import { copilotQuotaWindows, isLegacyCopilotProtocol } from "./copilotCliQuota.ts";

it("only retries with the legacy SDK when the CLI advertises protocol 3", () => {
  const mismatch = (version: number) =>
    new Error(
      `SDK protocol version mismatch: SDK supports versions 4-4, but server reports version ${version}. Please update your SDK or server to ensure compatibility.`,
    );
  expect(isLegacyCopilotProtocol(mismatch(3))).toBe(true);
  expect(isLegacyCopilotProtocol(mismatch(2))).toBe(false);
  expect(isLegacyCopilotProtocol(mismatch(30))).toBe(false);
  expect(isLegacyCopilotProtocol(new Error("Account quota request timed out"))).toBe(false);
});

const finiteQuota = {
  isUnlimitedEntitlement: false,
  entitlementRequests: 300,
  remainingPercentage: 70.5,
  resetDate: "2026-10-01T02:00:00+02:00",
};

it("maps the SDK's remaining percentage and reset date without inventing allowances", () => {
  expect(
    copilotQuotaWindows({
      premium_interactions: finiteQuota,
      chat: { ...finiteQuota, isUnlimitedEntitlement: true },
      completions: { ...finiteQuota, entitlementRequests: 0 },
      unknown: finiteQuota,
    }),
  ).toEqual([
    {
      id: "copilot:premium_interactions",
      label: "Copilot premium requests",
      kind: "monthly",
      usedPercent: 29.5,
      resetsAt: "2026-10-01T00:00:00.000Z",
    },
  ]);
  expect(
    copilotQuotaWindows({
      premium_interactions: { ...finiteQuota, remainingPercentage: Number.NaN },
      chat: { ...finiteQuota, remainingPercentage: -13, resetDate: "not a date" },
    }),
  ).toEqual([
    {
      id: "copilot:chat",
      label: "Copilot chat requests",
      kind: "monthly",
      usedPercent: 100,
    },
  ]);
});
