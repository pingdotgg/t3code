import { describe, expect, it } from "vite-plus/test";

import {
  canAcceptDevinCloudProposal,
  devinSshHostFromForm,
  devinSshHostIdFor,
  emptyDevinSshHostForm,
  isDeepWikiRepoName,
  parseDevinCloudListInput,
} from "./devinCloud.ts";

describe("parseDevinCloudListInput", () => {
  it("splits lines and commas, trims, and drops blanks and duplicates", () => {
    expect(parseDevinCloudListInput(" owner/repo \n other/repo, owner/repo\n\n")).toEqual([
      "owner/repo",
      "other/repo",
    ]);
    expect(parseDevinCloudListInput("  ")).toEqual([]);
  });
});

describe("isDeepWikiRepoName", () => {
  it("accepts exactly owner/repo", () => {
    expect(isDeepWikiRepoName("owner/repo")).toBe(true);
    expect(isDeepWikiRepoName(" owner/repo ")).toBe(true);
    expect(isDeepWikiRepoName("repo")).toBe(false);
    expect(isDeepWikiRepoName("owner/repo/extra")).toBe(false);
    expect(isDeepWikiRepoName("owner / repo")).toBe(false);
    expect(isDeepWikiRepoName("")).toBe(false);
  });
});

describe("canAcceptDevinCloudProposal", () => {
  const clear = { decision: "awaiting-human-approval" } as const;
  const blocked = { decision: "blocked" } as const;

  it("needs an unblocked verdict and explicit approval", () => {
    expect(
      canAcceptDevinCloudProposal({ verdict: clear, approved: true, busy: false, readOnly: false }),
    ).toBe(true);
    expect(
      canAcceptDevinCloudProposal({
        verdict: clear,
        approved: false,
        busy: false,
        readOnly: false,
      }),
    ).toBe(false);
    expect(
      canAcceptDevinCloudProposal({
        verdict: blocked,
        approved: true,
        busy: false,
        readOnly: false,
      }),
    ).toBe(false);
    expect(
      canAcceptDevinCloudProposal({ verdict: null, approved: true, busy: false, readOnly: false }),
    ).toBe(false);
  });

  it("never accepts while busy or read-only", () => {
    expect(
      canAcceptDevinCloudProposal({ verdict: clear, approved: true, busy: true, readOnly: false }),
    ).toBe(false);
    expect(
      canAcceptDevinCloudProposal({ verdict: clear, approved: true, busy: false, readOnly: true }),
    ).toBe(false);
  });
});

describe("devinSshHostFromForm", () => {
  it("builds a host, omitting blanks, with no password field", () => {
    const host = devinSshHostFromForm("desktop", {
      ...emptyDevinSshHostForm,
      label: " Desktop ",
      host: "desktop.local",
      user: "marcus",
      port: "2222",
      remoteCwd: "/srv/repo",
    });
    expect(host).toEqual({
      id: "desktop",
      label: "Desktop",
      host: "desktop.local",
      user: "marcus",
      port: 2222,
      remoteCwd: "/srv/repo",
    });
    expect(host).not.toHaveProperty("password");
  });

  it("refuses injection shapes and bad ports", () => {
    const base = { ...emptyDevinSshHostForm, label: "D", host: "d.local" };
    expect(devinSshHostFromForm("d", { ...base, host: "-oProxyCommand=x" })).toBeNull();
    expect(devinSshHostFromForm("d", { ...base, user: "-oProxyCommand=x" })).toBeNull();
    expect(devinSshHostFromForm("d", { ...base, devinCommand: "devin; id" })).toBeNull();
    expect(devinSshHostFromForm("d", { ...base, port: "70000" })).toBeNull();
    expect(devinSshHostFromForm("d", { ...base, label: " " })).toBeNull();
  });

  it("derives unique ids from labels", () => {
    expect(devinSshHostIdFor("My Desktop!", [])).toBe("my-desktop");
    expect(devinSshHostIdFor("My Desktop", [{ id: "my-desktop" }])).toBe("my-desktop-2");
    expect(devinSshHostIdFor("!!!", [])).toBe("host");
  });
});
