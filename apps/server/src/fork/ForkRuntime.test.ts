import { forkBuildCommitOf, forkBuildVersion } from "@t3tools/shared/forkBuild";
import { describe, expect, it } from "vite-plus/test";

import { isExactServiceVersion, parseServiceState } from "../cloud/serviceProtocol.ts";
import { forkSourceKey, forkSourceLabel, parseForkRepository } from "./ForkRuntime.ts";

describe("fork builds", () => {
  it("of one manifest version are launcher updates in the order they were built", () => {
    const build = (builtAtSeconds: number, commit: string) =>
      forkBuildVersion({ baseVersion: "1.2.3-nightly.20260101.1", builtAtSeconds, commit })!;
    const first = build(1_700_000_000, "a".repeat(40));
    const second = build(1_700_000_060, "0".repeat(40));
    const state = (fromVersion: string, targetVersion: string) =>
      parseServiceState(
        JSON.stringify({
          protocol: 4,
          activeVersion: targetVersion,
          update: { id: "update", fromVersion, targetVersion, status: "committed" },
        }),
      );

    expect([first, second].every(isExactServiceVersion)).toBe(true);
    expect(forkBuildCommitOf(second)).toBe("0".repeat(40));
    // The launcher refuses state whose update does not move to a newer version.
    expect(state(first, second)?.activeVersion).toBe(second);
    expect(state(second, first)).toBeUndefined();
    // A release is not a fork build, whatever its suffix.
    expect(forkBuildCommitOf("1.2.3")).toBeUndefined();
    expect(forkBuildCommitOf(`1.2.3+${"a".repeat(40)}`)).toBeUndefined();
  });
});

describe("parseForkRepository", () => {
  it("accepts what git can clone and refuses logins and options", () => {
    const source = (input: string) => {
      const parsed = parseForkRepository(input);
      return "source" in parsed ? parsed.source.repository : null;
    };
    expect(source("github.com/you/t3code")).toBe("https://github.com/you/t3code");
    expect(source("git@github.com:you/t3code.git")).toBe("git@github.com:you/t3code.git");
    expect(source("ssh://git@example.test/you/t3code")).toBe("ssh://git@example.test/you/t3code");
    expect(source("https://token@github.com/you/t3code")).toBeNull();
    expect(source("https://you:secret@github.com/you/t3code")).toBeNull();
    expect(source("--upload-pack=touch /tmp/x")).toBeNull();
    expect(source("t3code")).toBeNull();
  });

  it("gives every spelling of one repository the same key and label", () => {
    const sources = ["https://github.com/You/t3code.git", "git@github.com:you/t3code"].map(
      (repository) => ({ repository, branch: "main" }),
    );
    expect(new Set(sources.map(forkSourceKey)).size).toBe(1);
    expect(sources.map(forkSourceLabel)).toEqual(["you/t3code", "you/t3code"]);
  });
});
