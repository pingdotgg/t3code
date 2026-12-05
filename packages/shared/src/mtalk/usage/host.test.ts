import {
  EnvironmentId,
  ProviderDriverKind,
  UsageLimitSourceId,
  type UsageHostChoice,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { collectLimitAccounts, type LimitPresentations } from "../../usageLimits.ts";
import { latestUsageHost, selectUsageHost } from "./host.ts";
const checkedAt = "2026-12-04T00:00:00.000Z";
const first = EnvironmentId.make("cedar");
const second = EnvironmentId.make("birch");
const choice: UsageHostChoice = {
  version: 1,
  environmentId: first,
  label: "Cedar Mac",
  savedAt: checkedAt,
};
function sources(name: string): UsageLimitSourceSnapshot[] {
  const usageLimits = {
    checkedAt,
    windows: [{ id: "weekly", kind: "weekly" as const, label: "Weekly", usedPercent: 30 }],
  };
  return [
    {
      id: UsageLimitSourceId.make("hub"),
      label: "Local hub",
      kind: "cliproxy",
      checkedAt,
      accounts: [
        {
          id: name,
          driver: ProviderDriverKind.make("codex"),
          email: `${name}@example.com`,
          usageLimits,
        },
      ],
    },
    {
      id: UsageLimitSourceId.make("agy"),
      label: "agy",
      kind: "agy",
      checkedAt,
      accounts: [],
      ownAgyUsage: usageLimits,
    },
    { id: UsageLimitSourceId.make("http"), label: "Quota", kind: "http", checkedAt, accounts: [] },
  ];
}
function fleet(...args: readonly unknown[]): LimitPresentations {
  const host = args.length === 0 ? choice : args[0];
  return new Map(
    [first, second].map((id) => [
      id,
      {
        entry: { target: { label: `${id} Mac` } },
        connection: { phase: "connected" },
        serverConfig: { providers: [], usageLimitSources: sources(id), mtalkUsageHost: host },
      },
    ]),
  );
}
describe("usage host selection", () => {
  it("filters hubs and own agy at the shared merge while retaining HTTP sources", () => {
    const view = selectUsageHost(fleet());
    expect(view.reason).toBeNull();
    expect(collectLimitAccounts(fleet()).map((row) => row.email ?? row.displayName)).toEqual([
      "cedar@example.com",
      "cedar Mac",
    ]);
    expect(
      view.presentations.get(second)?.serverConfig?.usageLimitSources?.map((source) => source.kind),
    ).toEqual(["http"]);
    expect(fleet().get(second)?.serverConfig?.usageLimitSources).toHaveLength(3);
  });
  it("falls back for an unreachable, never paired, or retired host", () => {
    const all = new Map(fleet());
    all.delete(first);
    expect(selectUsageHost(all).reason).toBe("unreachable");
    expect(collectLimitAccounts(all).map((row) => row.email ?? row.displayName)).toEqual([
      "birch@example.com",
      "birch Mac",
    ]);
    const disconnected = new Map(fleet());
    disconnected.set(first, {
      ...disconnected.get(first)!,
      connection: { phase: "disconnected" },
    });
    expect(selectUsageHost(disconnected).reason).toBe("unreachable");
    expect(collectLimitAccounts(disconnected).map((row) => row.email ?? row.displayName)).toEqual([
      "birch@example.com",
      "birch Mac",
    ]);
  });
  it("falls back when the host has no readable hub account, including an empty fallback", () => {
    const all = new Map(fleet());
    all.set(first, {
      ...all.get(first)!,
      serverConfig: { providers: [], mtalkUsageHost: choice, usageLimitSources: [] },
    });
    expect(selectUsageHost(all).reason).toBe("unreadable");
    expect(collectLimitAccounts(all).some((row) => row.email === "birch@example.com")).toBe(true);
    all.delete(second);
    expect(collectLimitAccounts(all)).toEqual([]);
    expect(selectUsageHost(all).reason).toBe("unreadable");
  });
  it.each([undefined, null, { ...choice, version: 2 }])(
    "merges every Mac for unset or unknown data %j",
    (host) => {
      expect(selectUsageHost(fleet(host)).reason).toBeNull();
      expect(collectLimitAccounts(fleet(host))).toHaveLength(4);
    },
  );
  it("manual environment selection overrides the host for that view", () => {
    const view = selectUsageHost(new Map([...fleet()].filter(([id]) => id === second)), true);
    expect(view.choice).toBeNull();
    expect(collectLimitAccounts(view.presentations)).toHaveLength(2);
  });
  it("newest save wins disagreements, including an explicit clear", () => {
    const all = new Map(fleet());
    const newest = {
      ...choice,
      environmentId: null,
      label: null,
      savedAt: "2026-12-04T00:01:00.000Z",
    };
    all.set(second, {
      ...all.get(second)!,
      serverConfig: { ...all.get(second)!.serverConfig!, mtalkUsageHost: newest },
    });
    expect(latestUsageHost(all)).toEqual(newest);
    expect(collectLimitAccounts(all)).toHaveLength(4);
    const picked = {
      ...choice,
      environmentId: second,
      label: "Birch Mac",
      savedAt: "2026-12-04T00:02:00.000Z",
    };
    all.set(second, {
      ...all.get(second)!,
      serverConfig: { ...all.get(second)!.serverConfig!, mtalkUsageHost: picked },
    });
    expect(latestUsageHost(all)).toEqual(picked);
    expect(collectLimitAccounts(all).map((row) => row.email ?? row.displayName)).toEqual([
      "birch@example.com",
      "birch Mac",
    ]);
  });
});

it("retains the host choice from offline configs and returns empty limits plus the unreachable reason when every Mac disconnects", () => {
  const all = new Map(
    [...fleet()].map(([id, presentation]) => [
      id,
      { ...presentation, connection: { phase: "disconnected" } },
    ]),
  );
  expect(latestUsageHost(all)).toEqual(choice);
  expect(selectUsageHost(all).reason).toBe("unreachable");
  expect(collectLimitAccounts(all)).toEqual([]);
  all.set(second, {
    ...all.get(second)!,
    connection: { phase: "connected" },
    serverConfig: { ...all.get(second)!.serverConfig!, mtalkUsageHost: undefined },
  });
  expect(latestUsageHost(all)).toEqual(choice);
  expect(selectUsageHost(all).reason).toBe("unreachable");
  expect(collectLimitAccounts(all).map((row) => row.email ?? row.displayName)).toEqual([
    "birch@example.com",
    "birch Mac",
  ]);
});
it("manual selection preserves disconnected Macs' retained readings without a host", () => {
  const all = new Map(
    [...fleet(null)].map(([id, presentation]) => [
      id,
      { ...presentation, connection: { phase: "disconnected" } },
    ]),
  );
  const selected = selectUsageHost(all, true);
  expect(selected.reason).toBeNull();
  expect(collectLimitAccounts(selected.presentations)).toHaveLength(4);
});
it("waits for a connected host's source stream before choosing fallback or showing a notice", () => {
  const all = new Map(fleet());
  all.set(first, { ...all.get(first)!, serverConfig: { providers: [], mtalkUsageHost: choice } });
  const pending = selectUsageHost(all);
  expect(pending.choice).toBeNull();
  expect(pending.reason).toBeNull();
  expect(collectLimitAccounts(pending.presentations)).toEqual([]);
  all.set(first, {
    ...all.get(first)!,
    serverConfig: { ...all.get(first)!.serverConfig!, usageLimitSources: [] },
  });
  expect(selectUsageHost(all).reason).toBe("unreadable");
  expect(collectLimitAccounts(all)).toHaveLength(2);
});
it.each(["invalid", "+999999-01-01T00:00:00Z"])(
  "ignores an invalid savedAt without letting it beat valid choices: %s",
  (savedAt) => {
    const invalid = { ...choice, savedAt };
    expect(latestUsageHost(fleet(invalid))).toBeNull();
    const all = new Map(fleet());
    all.set(second, {
      ...all.get(second)!,
      serverConfig: { ...all.get(second)!.serverConfig!, mtalkUsageHost: invalid },
    });
    expect(latestUsageHost(all)).toEqual(choice);
  },
);
