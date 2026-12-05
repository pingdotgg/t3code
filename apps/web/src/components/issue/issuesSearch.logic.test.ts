import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { issueListTargets, issueProjectRowFilter } from "./issuesSearch.logic";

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

describe("issueProjectRowFilter", () => {
  const env = EnvironmentId.make("env");
  const [a, b, c] = ["a", "b", "c"].map((id) => ({ id: ProjectId.make(id), environmentId: env }));
  const projects = [a!, b!, c!];

  it("is active only when every other project is hidden", () => {
    expect(issueProjectRowFilter(projects, undefined, a!.id, env)?.active).toBe(false);
    expect(
      issueProjectRowFilter(
        projects,
        [
          [env, b!.id],
          [env, c!.id],
        ],
        a!.id,
        env,
      )?.active,
    ).toBe(true);
    expect(issueProjectRowFilter(projects, [[env, b!.id]], a!.id, env)?.active).toBe(false);
  });

  it("offers nothing when the row's project is the only one", () => {
    expect(issueProjectRowFilter([a!], undefined, a!.id, env)).toBeUndefined();
  });
});
