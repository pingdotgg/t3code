import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const dispatch = vi.fn();
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: unknown) => ({ name, params }) },
  useNavigation: () => ({ dispatch }),
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => ({ projectId: "project-source" }),
  useProject: () => ({
    title: "web",
    workspaceRoot: "/home/me/repo/apps/web",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/repo",
      rootPath: "/home/me/repo",
      locator: { remoteUrl: "https://github.com/acme/repo.git" },
    },
  }),
  useProjects: () => [],
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
vi.mock("../settings/components/SettingsSection", () => ({ SettingsSection: () => null }));

const { useHandoffProject } = await import("./useHandoffProject");

it("clones a nested project and keeps conversation-only confirmation", () => {
  let clone: ReturnType<typeof useHandoffProject>["clone"];
  function Probe() {
    const result = useHandoffProject(
      { environmentId: EnvironmentId.make("env-source"), threadId: ThreadId.make("thread-1") },
      EnvironmentId.make("env-target"),
      true,
      false,
    );
    useLayoutEffect(() => {
      clone = result.clone;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  clone!(true);
  act(() => root.unmount());

  expect(dispatch).toHaveBeenCalledWith({
    name: "AddProjectDestination",
    params: expect.objectContaining({
      environmentId: EnvironmentId.make("env-target"),
      remoteUrl: "https://github.com/acme/repo.git",
      subdirectory: "apps/web",
      handoff: expect.objectContaining({ conversationOnly: true }),
    }),
  });
});
