import type { LinkedMachine } from "@t3tools/client-runtime/live-agents";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { linkedToOtherAccount } from "./linkedToOtherAccount";

const linked: EnvironmentCloudLinkStateResult = {
  linked: true,
  accountLinked: true,
  remoteAccess: true,
  tunnel: { status: "ready", hostname: "env.example.test" },
};

const machines = (...ids: string[]) => ids.map((id) => ({ environmentId: id }) as LinkedMachine);

const input = (overrides: Partial<Parameters<typeof linkedToOtherAccount>[0]> = {}) => ({
  data: linked,
  environmentId: "env-1",
  userId: "user-a",
  discovery: {
    account: "user-a",
    machines: machines(),
    listed: true,
    refreshing: false,
    error: Option.none(),
  },
  ...overrides,
});

describe("linkedToOtherAccount", () => {
  it("is true when an account linked the machine and this account's list lacks it", () => {
    expect(linkedToOtherAccount(input())).toBe(true);
  });

  it("is false when this account's list has the machine, with or without remote access", () => {
    const mine = input({ discovery: { ...input().discovery, machines: machines("env-1") } });
    expect(linkedToOtherAccount(mine)).toBe(false);
  });

  it("is false when only signed-out devices linked the machine", () => {
    expect(linkedToOtherAccount(input({ data: { ...linked, accountLinked: false } }))).toBe(false);
  });

  it("doesn't judge from a list that isn't this account's yet", () => {
    const cases = [
      // An account switch, before discovery lists the new account.
      input({ discovery: { ...input().discovery, account: "user-b" } }),
      input({ discovery: { ...input().discovery, listed: false } }),
      input({ discovery: { ...input().discovery, refreshing: true } }),
      input({ userId: null }),
      // An older server doesn't say whether an account linked it.
      input({ data: { ...linked, accountLinked: undefined } }),
    ];
    for (const value of cases) expect(linkedToOtherAccount(value)).toBe(false);
  });
});
