import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  focusIssueTargets,
  focusProjects,
  focusPullRequestTargets,
  recentThreadProjects,
} from "./recentThreadsFocus.ts";
import { pullRequestProjectQueries } from "./pullRequestListMerge.ts";
import { v2Project } from "./state/orchestrationV2TestFixtures.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const app = { ...v2Project, environmentId: local };
const api = { ...app, id: ProjectId.make("api") };
const other = { ...app, environmentId: remote };
const projects = [app, api, other];
function thread(project: typeof app, day: number) {
  return {
    environmentId: project.environmentId,
    projectId: project.id,
    archivedAt: null,
    latestRun: null,
    latestUserMessageAt: null,
    updatedAt: `2026-08-${String(day).padStart(2, "0")}T00:00:00.000Z`,
  };
}

describe("recent thread focus", () => {
  it("counts active threads before collapsing projects and ignores metadata-only updates", () => {
    const recent = recentThreadProjects([
      { ...thread(other, 30), archivedAt: "2026-08-31T00:00:00.000Z" },
      { ...thread(other, 29), latestUserMessageAt: thread(other, 1).updatedAt },
      ...Array.from({ length: 10 }, (_, i) => thread(api, 2 + i)),
      ...Array.from({ length: 10 }, (_, i) => thread(app, 12 + i)),
    ]);
    expect(focusProjects(projects, recent)).toEqual([app, api]);
    expect(focusProjects(projects, recent, 10)).toEqual([app]);
    expect(focusProjects(projects, recent, "all")).toEqual(projects);
    expect(focusProjects([other], recent)).toEqual([other]);
    expect(focusProjects(projects, [])).toEqual(projects);
  });

  it("limits requests on a single host and keeps identical project IDs on other hosts separate", () => {
    const targets = [local, remote].map((environmentId) => ({
      environmentId,
      input: { state: "open" as const },
    }));
    const recent = recentThreadProjects([thread(app, 1)]);
    expect(focusIssueTargets(targets, projects, recent, 20).targets).toEqual([
      { environmentId: local, input: { state: "open", excludeProjectIds: [api.id] } },
    ]);
    expect(focusPullRequestTargets(targets, projects, recent, 20)).toEqual([
      { environmentId: local, input: { state: "open", projectIds: [app.id] } },
    ]);
    expect(
      pullRequestProjectQueries(
        focusProjects(projects, recent),
        [local, remote],
        undefined,
        undefined,
        projects,
      ),
    ).toEqual([{ environmentId: local, projectIds: [app.id] }]);
    const explicit = [
      { environmentId: local, input: { state: "open" as const, projectId: api.id } },
    ];
    expect(focusIssueTargets(explicit, projects, recent, 20).targets).toEqual(explicit);
    expect(focusPullRequestTargets(explicit, projects, recent, 20)).toEqual(explicit);
  });
});
