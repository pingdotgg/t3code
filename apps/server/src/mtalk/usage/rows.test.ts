import * as DateTime from "effect/DateTime";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import {
  collectUsageAccountRows,
  usageRowLimits,
} from "../../../../../packages/client-runtime/src/mtalk/usage/rows.ts";
import { collectLimitAccounts, type LimitPresentations } from "@t3tools/shared/usageLimits";
import { claudeUsageResponseToLimits } from "../../provider/claudeUsageLimits.ts";
import { hubAccountState } from "./hubAccountState.ts";
import recorded from "./fixtures/auth-files.json" with { type: "json" };

const checkedAt = "2026-12-04T21:00:00.000Z";
const now = Date.parse(checkedAt);
const raw = recorded.files[0]!;
const presentations = (source: UsageLimitSourceSnapshot): LimitPresentations =>
  new Map([
    [
      EnvironmentId.make("mac"),
      {
        entry: { target: { label: "Mac" } },
        serverConfig: { providers: [], usageLimitSources: [source] },
      },
    ],
  ]);
const source = (
  state: NonNullable<ReturnType<typeof hubAccountState>>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "Hub",
  checkedAt,
  accounts: [],
  hubAccountStates: [state],
});

it("uses exactly the real Claude main reading, including scoped windows, regardless of stale or moved hub headers", () => {
  const main = claudeUsageResponseToLimits({
    checkedAt,
    response: {
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 54, resets_at: "2026-12-03T14:39:00Z" },
        seven_day: { utilization: 18, resets_at: "2026-12-06T10:00:00Z" },
        ...({
          model_scoped: [
            { display_name: "Fable", utilization: 73, resets_at: "2026-12-06T10:00:00Z" },
          ],
        } as object),
      },
    },
  }).limits;
  // The recorded model headers include the ambiguous 7d_oi entry; the second case moves the account reset.
  for (const header of [
    raw,
    {
      ...raw,
      quota: {
        ...raw.quota,
        signals: { ...raw.quota.signals, "Anthropic-Ratelimit-Unified-7d-Reset": "1796887642" },
      },
    },
  ]) {
    const snapshot = {
      ...source(hubAccountState(header, now)!),
      accounts: [
        {
          id: raw.id,
          driver: ProviderDriverKind.make("claudeAgent"),
          email: raw.email,
          usageLimits: main,
        },
      ],
    };
    const selected = presentations(snapshot);
    const row = collectUsageAccountRows(selected)[0]!;
    expect(main.windows.some((window) => window.label === "Weekly · Fable")).toBe(true);
    expect(usageRowLimits(row, now).windows).toEqual(main.windows);
    expect(usageRowLimits(row, now).windows).toEqual(
      collectLimitAccounts(selected)[0]!.limits.windows,
    );
    expect(usageRowLimits(row, now).checkedAt).toBe(checkedAt);
    expect(
      usageRowLimits(
        { ...row, account: { ...row.account!, limits: { ...main, windows: [] } } },
        now,
      ).windows,
    ).toEqual([]);
  }
});

it("uses only unexpired account headers and their observed age when no main reading is available, including Codex", () => {
  for (const account of recorded.files.slice(0, 2)) {
    const state = hubAccountState(account, 0)!;
    const row = collectUsageAccountRows(presentations(source(state)))[0]!;
    expect(row.account).toBeUndefined();
    const limits = usageRowLimits(row, now);
    expect(limits.windows.map((window) => window.id)).toEqual(
      account.provider === "claude" ? ["quota:7d"] : ["quota:weekly"],
    );
    expect(limits.checkedAt).toBe(
      DateTime.formatIso(DateTime.makeUnsafe(account.quota.observed_at!)),
    );
    expect(limits.windows.every((window) => !window.label.includes(" · "))).toBe(true);
  }
});
