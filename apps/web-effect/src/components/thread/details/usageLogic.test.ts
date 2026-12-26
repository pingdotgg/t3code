import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";

import { messagesFor } from "../../../i18n/messages.ts";

import { formatContextWindowTokens } from "./usageLogic.ts";
import { limitGroups } from "./UsageSection.ts";

it("rounds exact half-step context token counts up in both units (#49207)", () => {
  assert.deepStrictEqual(
    [1_149, 1_150, 1_151, 9_950, 999_499, 999_500, 9_950_000].map((value) =>
      formatContextWindowTokens(value, "en"),
    ),
    ["1.1k", "1.2k", "1.2k", "10k", "999k", "1m", "10m"],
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
