import { describe, expect, it } from "vite-plus/test";

import {
  ISSUE_BRANCH_NAME_MAX_CHARS,
  resolveIssueBranchName,
  type IssueBranchValues,
} from "./issueBranchName.ts";

const values = (overrides: Partial<IssueBranchValues> = {}): IssueBranchValues => ({
  key: "42",
  title: "Fix the login: it hangs!",
  user: "Ada Lovelace",
  scope: "acme/api",
  type: "",
  ...overrides,
});

describe("resolveIssueBranchName", () => {
  it("prefers the template, then the tracker's own name, then {user}/{key}-{title}", () => {
    expect(
      resolveIssueBranchName({
        template: "{type}/{key}",
        trackerBranchName: "ada/eng-7-x",
        values: values({ type: "Bug" }),
      }),
    ).toBe("bug/42");
    expect(
      resolveIssueBranchName({ template: " ", trackerBranchName: "ada/eng-7-x", values: values() }),
    ).toBe("ada/eng-7-x");
    expect(
      resolveIssueBranchName({ template: null, trackerBranchName: undefined, values: values() }),
    ).toBe("ada-lovelace/42-fix-the-login-it-hangs");
    expect(
      resolveIssueBranchName({
        template: undefined,
        trackerBranchName: undefined,
        values: values({ key: "PROJ-12", title: "Title" }),
      }),
    ).toBe("ada-lovelace/proj-12-title");
  });

  it("drops the separators an empty variable leaves", () => {
    const resolve = (template: string, overrides: Partial<IssueBranchValues>) =>
      resolveIssueBranchName({ template, trackerBranchName: null, values: values(overrides) });
    expect(resolve("{user}/{key}-{title}", { user: "" })).toBe("42-fix-the-login-it-hangs");
    expect(resolve("{type}/{key}-{title}", { title: "" })).toBe("42");
    expect(resolve("{user}/{type}/{key}", {})).toBe("ada-lovelace/42");
    expect(resolve("feature/{scope}-{key}", {})).toBe("feature/acme-api-42");
  });

  it("keeps names valid git refs and within the limit", () => {
    const name = resolveIssueBranchName({
      template: "-{user}..{key}~^:? {title}.lock",
      trackerBranchName: null,
      values: values({ title: "word ".repeat(40) }),
    });
    expect(name.length).toBeLessThanOrEqual(ISSUE_BRANCH_NAME_MAX_CHARS);
    expect(name).toMatch(/^ada-lovelace\.42-word(-word)*$/);
    expect(name).not.toMatch(/\.\.|[~^:?\s]|^-|\.lock$|-$/);
  });

  it("shortens only the title, and leaves unknown variables empty", () => {
    const resolve = (template: string, overrides: Partial<IssueBranchValues> = {}) =>
      resolveIssueBranchName({ template, trackerBranchName: null, values: values(overrides) });
    const scope = "acme-corporation-engineering/very-long-repository-name-for-api";
    expect(resolve("{scope}/{key}-{title}", { scope })).toBe(
      "acme-corporation-engineering-very-long-repository-name-for-api/42",
    );
    expect(resolve("{title}/{title}", { title: "word ".repeat(40) }).length).toBeLessThanOrEqual(
      ISSUE_BRANCH_NAME_MAX_CHARS,
    );
    expect(resolve("{Key}/{issue_key}/{ key }/{key}")).toBe("42");
  });

  it("falls back to the default when the template renders empty", () => {
    expect(
      resolveIssueBranchName({ template: "{type}", trackerBranchName: null, values: values() }),
    ).toBe("ada-lovelace/42-fix-the-login-it-hangs");
  });
});
