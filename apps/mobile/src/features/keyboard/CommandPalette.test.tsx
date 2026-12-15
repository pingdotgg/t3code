import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { commandPaletteExtensionTarget } from "./commandPaletteItems";

const primary = EnvironmentId.make("primary");
const remote = EnvironmentId.make("remote");
const project = { environmentId: remote, id: ProjectId.make("remote-project") };
const thread = { id: ThreadId.make("thread"), projectId: ProjectId.make("thread-project") };

it.each([
  {
    label: "loaded draft project",
    draft: { selectedProject: project, stampedEnvironmentId: primary },
    environmentId: remote,
    projectId: project.id,
  },
  {
    label: "draft project still loading",
    draft: { selectedProject: null, stampedEnvironmentId: remote },
    environmentId: remote,
    projectId: undefined,
  },
  {
    label: "draft without an environment",
    draft: { selectedProject: null, stampedEnvironmentId: null },
    environmentId: primary,
    projectId: undefined,
  },
  { label: "outside a draft", draft: null, environmentId: primary, projectId: undefined },
])("routes extension commands for $label", ({ draft, environmentId, projectId }) => {
  expect(
    commandPaletteExtensionTarget({
      threadEnvironmentId: undefined,
      thread: null,
      draft,
      fallbackEnvironmentId: primary,
    }),
  ).toMatchObject({ environmentId, projectId, threadId: undefined });
});

it("uses the active thread's environment and context ahead of a draft", () => {
  expect(
    commandPaletteExtensionTarget({
      threadEnvironmentId: primary,
      thread,
      draft: { selectedProject: project, stampedEnvironmentId: remote },
      fallbackEnvironmentId: remote,
    }),
  ).toEqual({
    onScreenEnvironmentId: primary,
    environmentId: primary,
    threadId: thread.id,
    projectId: thread.projectId,
  });
});
