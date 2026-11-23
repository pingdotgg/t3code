import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { issueFilterProjects, issueListTargets } from "./issuesSearch.logic";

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

describe("issueFilterProjects", () => {
  it("lists one repository once across environments and checkouts, scratch stays separate", () => {
    const laptop = EnvironmentId.make("laptop");
    const vps = EnvironmentId.make("vps");
    const project = (
      id: string,
      environmentId: EnvironmentId,
      isScratch = false,
      title = "t3code",
      canonicalKey = "github.com/pingdotgg/t3code",
    ) =>
      ({
        id: ProjectId.make(id),
        environmentId,
        title,
        workspaceRoot: `/work/${id}`,
        repositoryIdentity: { canonicalKey },
        isScratch,
      }) as unknown as EnvironmentProject;
    const choices = issueFilterProjects(
      [
        project("main", laptop),
        project("worktree", laptop),
        project("main", vps),
        project("other", laptop, false, "other", "github.com/acme/other"),
        project("scratch", laptop, true),
      ],
      new Map([
        [laptop, "laptop"],
        [vps, "vps"],
      ]),
    );
    expect(choices.map((choice) => [choice.id, choice.title])).toEqual([
      ["other", "other"],
      ["main", "t3code · laptop · /work/main"],
      ["scratch", "t3code · laptop · /work/scratch"],
    ]);
    const repository = choices.find((choice) => choice.id === ProjectId.make("main"));
    expect(repository?.memberProjectKeys).toEqual([
      JSON.stringify([laptop, ProjectId.make("main")]),
      JSON.stringify([laptop, ProjectId.make("worktree")]),
      JSON.stringify([vps, ProjectId.make("main")]),
    ]);
    const scratch = choices.find((choice) => choice.id === ProjectId.make("scratch"));
    expect(scratch?.memberProjectKeys).toEqual([
      JSON.stringify([laptop, ProjectId.make("scratch")]),
    ]);
  });

  it("hiding a grouped repository hides it on every environment", () => {
    const laptop = EnvironmentId.make("laptop");
    const vps = EnvironmentId.make("vps");
    const project = (id: string, environmentId: EnvironmentId) =>
      ({
        id: ProjectId.make(id),
        environmentId,
        title: "t3code",
        workspaceRoot: `/work/${id}`,
        repositoryIdentity: {
          canonicalKey: id === "other" ? "github.com/acme/other" : "github.com/pingdotgg/t3code",
        },
      }) as unknown as EnvironmentProject;
    const projects = [
      project("main", laptop),
      project("worktree", laptop),
      project("other", laptop),
      project("main", vps),
    ];
    const repository = issueFilterProjects(projects, new Map([[laptop, "laptop"]])).find(
      (choice) => choice.id === ProjectId.make("main"),
    );
    const hidden = repository?.memberProjectKeys.map(
      (key) => JSON.parse(key) as readonly [EnvironmentId, ProjectId],
    );
    const input = { state: "open" } as const;
    expect(issueListTargets([laptop, vps], projects, hidden, input)).toEqual([
      {
        environmentId: laptop,
        input: {
          state: "open",
          excludeProjectIds: [ProjectId.make("main"), ProjectId.make("worktree")],
        },
      },
    ]);
  });
});
