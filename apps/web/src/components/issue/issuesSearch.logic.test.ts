import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { issueListPreferences } from "./issueListPreferences";
import { issueListTargets, issuesSearchFromUrl } from "./issuesSearch.logic";

describe("issue filter text", () => {
  it.each([
    ["surrogate pair", 199, "😀"],
    ["flag", 198, "🇺🇸"],
    ["joined emoji", 198, "👨‍👩‍👧‍👦"],
  ])(
    "cuts long URL and remembered filters before a %s crossing the limit",
    (_, length, cluster) => {
      const kept = "a".repeat(length);
      const long = `${kept}${cluster} rest`;
      const search = issuesSearchFromUrl({ host: long, q: long, label: [long], assignee: long });
      expect(search).toMatchObject({ host: kept, q: kept, label: [kept], assignee: kept });
      // One grapheme longer than the limit cuts to nothing, so it is left out.
      const oneGrapheme = `e${"\u0301".repeat(200)}`;
      expect(
        issueListPreferences({ who: "all", status: "open", q: long, label: [long, oneGrapheme] }),
      ).toEqual({ who: "all", status: "open", q: kept, label: [kept] });
    },
  );
});

describe("issueListTargets", () => {
  it("leaves hidden projects out and skips an environment with every project hidden", () => {
    const laptop = EnvironmentId.make("laptop");
    const vps = EnvironmentId.make("vps");
    const projects = [
      { environmentId: laptop, id: ProjectId.make("web") },
      { environmentId: laptop, id: ProjectId.make("api") },
      { environmentId: vps, id: ProjectId.make("docs") },
    ];
    const input = { state: "open" } as const;
    const hidden = [
      [laptop, ProjectId.make("api")],
      [laptop, ProjectId.make("removed")],
      [vps, ProjectId.make("docs")],
    ] as const;
    expect(issueListTargets([laptop, vps], projects, hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api"] } },
    ]);
    // Before the project list loads, the saved choice still leaves its projects out.
    expect(issueListTargets([laptop, vps], [], hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api", "removed"] } },
      { environmentId: vps, input: { state: "open", excludeProjectIds: ["docs"] } },
    ]);
    expect(issueListTargets([laptop, vps], projects, undefined, input)).toEqual([
      { environmentId: laptop, input },
      { environmentId: vps, input },
    ]);
  });
});
