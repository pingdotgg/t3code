import { assert, it } from "@effect/vitest";

import * as ServerConfigFixtures from "../../../services/ServerConfig.test-fixtures.ts";
import { formatContextWindowTokens, resolveThreadDetailsLimits } from "./usageLogic.ts";

it("rounds exact half-step context token counts up in both units (#49207)", () => {
  assert.deepStrictEqual(
    [1_149, 1_150, 1_151, 9_950, 999_499, 999_500, 9_950_000].map((value) =>
      formatContextWindowTokens(value, "en"),
    ),
    ["1.1k", "1.2k", "1.2k", "10k", "999k", "1m", "10m"],
  );
});

it("writes context token counts with the formatting locale's decimal separator, as apps/web", () => {
  assert.deepStrictEqual(
    [1_150, 1_250_000].map((value) => formatContextWindowTokens(value, "de")),
    ["1,2k", "1,3m"],
  );
});

it("groups an Antigravity instance's own limit rows by model family, as apps/web", () => {
  const window = (id: string, kind: "session" | "weekly", label: string) => ({
    id,
    kind,
    label,
    usedPercent: 10,
    windowDurationMins: kind === "session" ? 300 : 10_080,
  });
  // Off, it reads no shared report, so the card falls back to the instance's own snapshot.
  const [provider] = ServerConfigFixtures.serverConfig({
    providers: [
      {
        instanceId: "antigravity",
        driver: "antigravity",
        enabled: false,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-26T12:00:00.000Z",
        models: [],
        usageLimits: {
          checkedAt: "2026-11-26T12:00:00.000Z",
          windows: [
            window("gemini-weekly", "weekly", "Gemini Models · Weekly"),
            window("3p-5h", "session", "Claude and GPT models · 5-hour"),
            window("gemini-5h", "session", "Gemini Models · 5-hour"),
            window("3p-weekly", "weekly", "Claude and GPT models · Weekly"),
          ],
        },
      },
    ],
  }).providers;
  const limits =
    provider === undefined
      ? null
      : resolveThreadDetailsLimits(
          provider.instanceId,
          null,
          [provider],
          [],
          Date.parse("2026-11-26T12:00:00.000Z"),
        );
  assert.deepStrictEqual(
    limits?.kind === "instance" ? limits.limits.windows.map((row) => row.id) : null,
    ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"],
  );
});
