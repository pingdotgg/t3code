import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { pullRequestFilterProjects } from "@t3tools/client-runtime/pull-request-project-filter";

const cups = EnvironmentId.make("env-cups");
const nucbox = EnvironmentId.make("env-nucbox");
const labels = new Map([
  [cups, "cups"],
  [nucbox, "nucbox-1"],
]);

function project(
  id: string,
  environmentId = nucbox,
  canonicalKey: string | null = "github.com/pingdotgg/t3code",
) {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "t3code",
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: canonicalKey === null ? null : { canonicalKey },
    faviconPath: `${id}/favicon.png`,
  };
}

describe("pull request project filter choices", () => {
  it("collapses three checkouts on one server without dropping another server's copy", () => {
    const projects = [
      project("main"),
      project("worktree-1"),
      project("worktree-2"),
      project("main", cups),
    ];

    const choices = pullRequestFilterProjects(projects, labels);

    expect(choices.map(({ id, environmentId, title }) => ({ id, environmentId, title }))).toEqual([
      { id: "main", environmentId: cups, title: "t3code · cups" },
      { id: "main", environmentId: nucbox, title: "t3code · nucbox-1" },
    ]);
    expect(choices[1]?.workspaceRoot).toBe("/work/main");
    expect(choices[1]?.faviconPath).toBe("main/favicon.png");
    const selected = [projects[1]!, projects[2]!];
    const retained = pullRequestFilterProjects(projects, labels, undefined, selected);
    expect(
      retained
        .filter((choice) => choice.environmentId === nucbox)
        .map((choice) => choice.id)
        .sort(),
    ).toEqual(["worktree-1", "worktree-2"]);
    expect(new Set(retained.map((choice) => choice.title)).size).toBe(retained.length);
  });
});
