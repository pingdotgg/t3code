import { describe, expect, it } from "vite-plus/test";

import { groupHostAccounts, nextHostAccountChoices } from "./SourceControlAccountSettings.logic";

describe("nextHostAccountChoices", () => {
  it("pins an account, keeps other hosts, and drops a host back on the CLI defaults", () => {
    const other = { "ghe.acme.test": { enabled: false } };
    const pinned = nextHostAccountChoices(other, "github.com", { account: "work" });
    expect(pinned).toEqual({ ...other, "github.com": { enabled: true, account: "work" } });

    const disabled = nextHostAccountChoices(pinned, "github.com", { enabled: false });
    expect(disabled["github.com"]).toEqual({ enabled: false, account: "work" });

    expect(
      nextHostAccountChoices(disabled, "github.com", { enabled: true, account: null }),
    ).toEqual(other);
  });
});

describe("groupHostAccounts", () => {
  it("keeps a turned-off host the CLI no longer lists so it can be turned back on", () => {
    const groups = groupHostAccounts(
      [{ host: "ghe.acme.test", account: "work", authenticated: true, active: true }],
      { "github.com": { enabled: false }, "other.acme.test": { enabled: true, account: "work" } },
    );
    expect(groups.map((group) => group.host)).toEqual(["ghe.acme.test", "github.com"]);
    expect(groups[1]).toEqual({
      host: "github.com",
      activeAccount: null,
      selectable: [],
      broken: [],
      environmentVariable: null,
    });
  });
});
