import { collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  sameUsageLimitCommandCoverage,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { expect, it } from "vite-plus/test";
import { collectUsageAccountRows, usageRowWindowGroups, formatUsageNumber } from "./rows.ts";

const source: UsageLimitSourceSnapshot = {
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "Hub",
  endpoint: "http://127.0.0.1:8317",
  checkedAt: "2026-12-04T12:00:00.000Z",
  accounts: [
    {
      id: "account.json",
      driver: ProviderDriverKind.make("codex"),
      email: "account@example.com",
      usageLimits: {
        checkedAt: "2026-12-04T12:00:00.000Z",
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 }],
      },
    },
  ],
};
const presentations = (snapshot: UsageLimitSourceSnapshot): LimitPresentations =>
  new Map([
    [
      EnvironmentId.make("mac"),
      {
        entry: { target: { label: "Mac" } },
        serverConfig: { providers: [], usageLimitSources: [snapshot] },
      },
    ],
  ]);
it("leaves existing readings and pools unchanged when full hub state is present, while showing off and errored accounts", () => {
  const before = presentations(source);
  const after = presentations({
    ...source,
    hubAccountStates: [
      {
        id: "account.json",
        driver: "codex",
        email: "account@example.com",
        disabled: false,
        unavailable: false,
        priority: 100,
        windows: [],
      },
      {
        id: "off.json",
        driver: "codex",
        email: "off@example.com",
        disabled: true,
        unavailable: false,
        priority: 80,
        windows: [{ id: "stale", label: "Weekly", kind: "weekly", usedPercent: 25 }],
      },
      {
        id: "error.json",
        driver: "claudeAgent",
        email: "error@example.com",
        disabled: false,
        unavailable: true,
        priority: 90,
        windows: [],
        status: "error",
        statusMessage: "invalid grant (retrying)",
        errorText: "Full underlying error",
      },
    ],
  });
  expect(collectLimitAccounts(after)).toEqual(collectLimitAccounts(before));
  expect(collectLimitPools(collectLimitAccounts(after), 0)).toEqual(
    collectLimitPools(collectLimitAccounts(before), 0),
  );
  const rows = collectUsageAccountRows(after);
  expect(rows).toHaveLength(3);
  expect(rows.map((row) => row.name)).toEqual([
    "error@example.com",
    "account@example.com",
    "off@example.com",
  ]);
  expect(usageRowWindowGroups(rows[2]!, 0)).toEqual({ accountWindows: [], modelWindows: [] });
  expect(collectUsageAccountRows(before)).toHaveLength(1);
});

it("keeps Gemini readings from two Macs separate and names their Macs", () => {
  const provider = {
    instanceId: ProviderInstanceId.make("agy"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private-profile@example.com" },
    checkedAt: source.checkedAt,
    models: [],
    skills: [],
    slashCommands: [],
    usageLimits: source.accounts[0]!.usageLimits,
  } satisfies ServerProvider;
  const selected: LimitPresentations = new Map(
    ["One", "Two"].map((label) => [
      EnvironmentId.make(label),
      {
        entry: { target: { label } },
        serverConfig: {
          providers: [provider],
          usageLimitSources: [
            { ...source, kind: "agy", accounts: [], ownAgyUsage: source.accounts[0]!.usageLimits },
          ],
        },
      },
    ]),
  );
  expect(collectUsageAccountRows(selected).map((row) => row.name)).toEqual(["One", "Two"]);
  expect(collectLimitAccounts(selected)).toHaveLength(2);
  expect(collectLimitAccounts(selected).every((account) => account.email === undefined)).toBe(true);
});

it.each([false, true])(
  "own agy works with provider enabled=%s and switching off restores its current behavior",
  (enabled) => {
    const provider = {
      instanceId: ProviderInstanceId.make("agy"),
      driver: ProviderDriverKind.make("antigravity"),
      enabled,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: source.checkedAt,
      models: [],
      skills: [],
      slashCommands: [],
      usageLimits: source.accounts[0]!.usageLimits,
    } satisfies ServerProvider;
    const own: UsageLimitSourceSnapshot = {
      ...source,
      kind: "agy",
      accounts: [],
      ownAgyUsage: {
        ...source.accounts[0]!.usageLimits,
        windows: [{ id: "gemini", kind: "weekly", label: "Gemini", usedPercent: 75 }],
      },
    };
    const selected = (on: boolean, snapshot: ServerProvider = provider): LimitPresentations =>
      new Map([
        [
          EnvironmentId.make("mac"),
          {
            entry: { target: { label: "Mac" } },
            serverConfig: { providers: [snapshot], usageLimitSources: on ? [own] : [] },
          },
        ],
      ]);
    expect(collectLimitAccounts(selected(true))).toHaveLength(1);
    expect(collectLimitAccounts(selected(true))[0]?.limits.windows[0]?.usedPercent).toBe(75);
    expect(collectLimitAccounts(selected(false))).toHaveLength(enabled ? 1 : 0);
    expect(collectLimitAccounts(selected(false))[0]?.limits.windows[0]?.usedPercent).toBe(
      enabled ? 25 : undefined,
    );
    expect(provider.enabled).toBe(enabled);
    expect(sameUsageLimitCommandCoverage([], [own])).toBe(true);
    expect(
      collectLimitNotices(
        selected(true, {
          ...provider,
          usageLimits: {
            ...source.accounts[0]!.usageLimits,
            windows: [],
            unavailable: {
              reason: "unsupported",
              message: "Sign in with Google to see Antigravity limits.",
            },
          },
        }),
      ),
    ).toEqual([]);
  },
);

it("uses the shared reading key for remote hub accounts without emails", () => {
  const remote: UsageLimitSourceSnapshot = {
    ...source,
    endpoint: "https://hub.example.test",
    accounts: [{ ...source.accounts[0]!, email: undefined }],
    hubAccountStates: [
      {
        id: "account.json",
        driver: "codex",
        disabled: false,
        unavailable: false,
        priority: 1,
        windows: [],
      },
    ],
  };
  expect(collectUsageAccountRows(presentations(remote))).toHaveLength(1);
  expect(collectUsageAccountRows(presentations(remote))[0]?.account?.key).toBe(
    collectLimitAccounts(presentations(remote))[0]?.key,
  );
});
it("formats balances and counts with locale grouping and at most two decimals", () => {
  expect(formatUsageNumber("62500.0000000000", "en-US")).toBe("62,500");
  expect(formatUsageNumber(12345.678, "de-DE")).toBe("12.345,68");
});

it("drops stale model copies with the same kind and reset even when the fresh account percent differs", () => {
  const reset = "2026-12-06T10:00:00.000Z";
  const snapshot: UsageLimitSourceSnapshot = {
    ...source,
    accounts: [
      {
        ...source.accounts[0]!,
        usageLimits: {
          checkedAt: source.checkedAt,
          windows: [
            { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 18, resetsAt: reset },
          ],
        },
      },
    ],
    hubAccountStates: [
      {
        id: "account.json",
        driver: "codex",
        email: "account@example.com",
        disabled: false,
        unavailable: false,
        priority: 1,
        windows: [
          {
            id: "sonnet:weekly",
            kind: "weekly",
            label: "Sonnet · Weekly",
            usedPercent: 16,
            resetsAt: reset,
          },
          {
            id: "other:weekly",
            kind: "weekly",
            label: "Other · Weekly",
            usedPercent: 16,
            resetsAt: "2026-12-07T10:00:00.000Z",
          },
        ],
      },
    ],
  };
  const groups = usageRowWindowGroups(
    collectUsageAccountRows(presentations(snapshot))[0]!,
    Date.parse(source.checkedAt),
  );
  expect(groups.accountWindows[0]?.usedPercent).toBe(18);
  expect(groups.modelWindows.map((window) => window.id)).toEqual(["other:weekly"]);
});
it.each([true, false])(
  "does not claim a hub has no accounts when its state list includes disabled=%s accounts",
  (disabled) => {
    expect(
      collectLimitNotices(
        presentations({
          ...source,
          accounts: [],
          unreadProviders: ["unread-test-provider"],
          hubAccountStates: [
            {
              id: "account.json",
              driver: "codex",
              disabled,
              unavailable: false,
              priority: 1,
              windows: [],
            },
          ],
        }),
      ),
    ).toEqual([]);
  },
);

it("retains distinct hub header window keys that share a kind and reset", () => {
  const row = collectUsageAccountRows(presentations(source))[0]!;
  const weekly = {
    id: "quota:7d",
    label: "Weekly",
    kind: "weekly" as const,
    resetsAt: "2026-12-06T10:00:00.000Z",
    usedPercent: 18,
  };
  const state = {
    id: "account.json",
    driver: "codex" as const,
    disabled: false,
    unavailable: false,
    priority: 0,
    windows: [
      weekly,
      { ...weekly, id: "model:7d", usedPercent: 16 },
      { ...weekly, id: "model:7d_oi", label: "Weekly · other models", usedPercent: 49 },
      { ...weekly, id: "expired:7d_oi", resetsAt: "2026-12-03T10:00:00.000Z" },
    ],
  };
  const groups = usageRowWindowGroups(
    { ...row, account: undefined, state },
    Date.parse(source.checkedAt),
  );
  expect(groups.accountWindows.map((window) => window.id)).toEqual(["quota:7d"]);
  expect(groups.modelWindows.map((window) => window.id)).toEqual(["model:7d_oi"]);
});
