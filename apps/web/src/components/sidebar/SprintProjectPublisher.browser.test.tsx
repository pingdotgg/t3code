import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useProjects } from "../../state/entities";
import { SidebarProvider } from "../ui/sidebar";
import { SprintProjectPublisher } from "./SprintProjectPublisher";
import { useSprintProjectStore } from "./sprintProjectStore";

vi.mock("../../state/entities", { spy: true });
vi.mock("../../shortcuts/dispatcher", { spy: true });

const azure: RepositoryIdentity = {
  canonicalKey: "dev.azure.com/acme/Vantage/_git/web",
  displayName: "acme/Vantage/_git/web",
  provider: SourceControlProviderKind.make("azure-devops"),
  owner: "acme",
  name: "web",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://dev.azure.com/acme/Vantage/_git/web",
  },
};
/** The publisher as the sidebar mounts it, inside the provider its page links read. */
const publisher = (
  <SidebarProvider>
    <SprintProjectPublisher />
  </SidebarProvider>
);

const WEB = {
  environmentId: EnvironmentId.make("env-1"),
  id: ProjectId.make("web"),
  title: "web",
  repositoryIdentity: azure,
} as unknown as EnvironmentProject;

function scene(projects: EnvironmentProject[]): Disposable {
  vi.mocked(useProjects).mockReturnValue(projects);
  vi.mocked(registerCommands).mockClear();
  return {
    [Symbol.dispose]: () => useSprintProjectStore.setState({ project: null }),
  };
}

describe("SprintProjectPublisher", () => {
  it("publishes the Azure DevOps project for the rail, and the standup shortcut opens its Daily", async () => {
    using _scene = scene([WEB]);
    await using screen = await render(publisher, { router: "/" });
    await vi.waitFor(() =>
      expect(useSprintProjectStore.getState().project).toMatchObject({
        environmentId: "env-1",
        projectId: "web",
      }),
    );
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    const handlers = vi
      .mocked(registerCommands)
      .mock.calls.map(([commands]) => commands["sidebar.standup"])
      .filter((handler) => handler !== undefined);
    expect(handlers.length).toBeGreaterThan(0);
    handlers.at(-1)!(new KeyboardEvent("keydown"));
    expect(navigate).toHaveBeenLastCalledWith({
      to: "/daily",
      search: expect.objectContaining({ environmentId: "env-1", projectId: "web", standup: true }),
    });
  });

  it("publishes nothing and registers no shortcut without an Azure DevOps project", async () => {
    using _scene = scene([]);
    await using _ = await render(publisher, { router: "/" });
    expect(useSprintProjectStore.getState().project).toBeNull();
    expect(registerCommands).not.toHaveBeenCalled();
  });
});
