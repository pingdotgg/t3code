import "../index.css";

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { environmentSummaries } from "../state/presentation";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import { ThreadLinkPicker } from "./ThreadLinkPicker";

it("lays a right-to-left project name out right to left", async () => {
  const environmentId = EnvironmentId.make("environment-local");
  const projectId = ProjectId.make("project-rtl");
  const projectName = "مشروع لوحة التحكم الرئيسية للفريق";
  const registry = AtomRegistry.make({
    initialValues: [
      [
        environmentProjects.projectsAtom,
        [{ id: projectId, environmentId, title: projectName }] as never,
      ],
      [
        environmentThreadShells.visibleThreadShellsAtom,
        [
          {
            id: ThreadId.make("thread-1"),
            environmentId,
            projectId,
            title: "Fix the release script",
            archivedAt: null,
            updatedAt: "2026-12-01T00:00:00.000Z",
            lineage: {},
          },
        ] as never,
      ],
      [environmentSummaries.connectedEnvironmentIdsAtom, [environmentId]],
    ],
  });

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ThreadLinkPicker
        environmentId={environmentId}
        pending={false}
        isLinked={() => false}
        onSelect={() => {}}
      />
    </RegistryContext.Provider>,
  );

  const name = screen.getByText(projectName, { exact: true });
  await expect.element(name).toBeVisible();
  await expect.element(name).toHaveAttribute("dir", "rtl");
});
