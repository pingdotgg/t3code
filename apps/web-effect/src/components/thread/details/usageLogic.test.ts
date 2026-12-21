import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";

import { messagesFor } from "../../../i18n/messages.ts";

import * as ServerConfigFixtures from "../../../services/ServerConfig.test-fixtures.ts";
import { formatContextWindowTokens, resolveThreadDetailsLimits } from "./usageLogic.ts";
import { limitGroups } from "./UsageSection.ts";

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

it("writes every context token count in the formatting locale's digits, as apps/web", () => {
  const fa = new Intl.NumberFormat("fa-IR", { maximumFractionDigits: 1, useGrouping: false });
  assert.deepStrictEqual(
    [null, 500, 200_000].map((value) => formatContextWindowTokens(value, "fa-IR")),
    [fa.format(0), fa.format(500), `${fa.format(200)}k`],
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

it("averages a weekly pool's reporting accounts and lists each account's balance, as apps/web (#55339)", () => {
  const account = (key: string, email: string | undefined) => ({
    key,
    driver: ProviderDriverKind.make("codex"),
    displayName: null,
    email,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: "Hub",
    redeem: null,
    limits: { checkedAt: "2026-11-26T12:00:00.000Z", windows: [] },
  });
  const weekly = (usedPercent: number) => ({
    id: "weekly",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent,
  });
  const members = [
    { account: account("a", "ada@example.com"), window: weekly(20), refillPercent: 0 },
    { account: account("b", "bo@example.com"), window: weekly(60), refillPercent: 0 },
  ];
  const groups = limitGroups(
    messagesFor("en"),
    [
      {
        key: "weekly:weekly",
        accountLabel: undefined,
        driver: ProviderDriverKind.make("codex"),
        window: {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          members,
          // The account that reports no window doesn't count toward the average.
          columns: [...members, { account: account("c", undefined), window: null }],
          remainingPercent: 10,
          usedPercent: 90,
          pace: null,
          paceRemainingPercent: null,
          resets: [],
        },
      },
    ],
    undefined,
    Date.parse("2026-11-26T12:00:00.000Z"),
    { timestampFormat: "locale", showUsed: false },
  );
  // The closed provider row shows the average; opened, it lists each account's own balance.
  assert.deepStrictEqual(
    groups.map(({ label, weeklyLabel, summary, closedByDefault, accounts, tiles }) => ({
      label,
      weeklyLabel,
      summary: summary.map(({ value }) => value),
      closedByDefault,
      accounts,
      tiles: tiles.map(({ label, chip, value }) => [label, chip, value]),
    })),
    [
      {
        label: "Codex",
        weeklyLabel: "Weekly",
        summary: ["60%"],
        closedByDefault: true,
        accounts: 3,
        tiles: [
          ["Weekly", "ada@example.com", "80%"],
          ["Weekly", "bo@example.com", "40%"],
        ],
      },
    ],
  );
});
