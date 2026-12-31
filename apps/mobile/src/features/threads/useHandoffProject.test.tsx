import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act, type ReactNode, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const dispatch = vi.fn();
const projects = vi.hoisted(() => ({ current: [] as ReadonlyArray<object> }));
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
  useProjects: () => projects.current,
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({ label }: { label: string }) => <p>{label}</p>,
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => children,
}));

const { useHandoffProject } = await import("./useHandoffProject");

it("clones a nested source project with its folder below the repository root", () => {
  let clone: (() => void) | undefined;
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
  clone!();
  act(() => root.unmount());

  expect(dispatch).toHaveBeenCalledWith({
    name: "AddProjectDestination",
    params: expect.objectContaining({
      environmentId: EnvironmentId.make("env-target"),
      remoteUrl: "https://github.com/acme/repo.git",
      subdirectory: "apps/web",
    }),
  });
});

it("does not offer No project as the destination of a Git checkout", () => {
  const environmentId = EnvironmentId.make("env-target");
  projects.current = [
    { id: "local", environmentId, title: "Local repo", workspaceRoot: "/home/me/local" },
    {
      id: "scratch",
      environmentId,
      title: "No project",
      workspaceRoot: "/home/me/.t3/scratch",
      isScratch: true,
    },
  ];
  function Probe() {
    return useHandoffProject(
      { environmentId: EnvironmentId.make("env-source"), threadId: ThreadId.make("thread-1") },
      environmentId,
      true,
      false,
    ).picker;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<Probe />));
  const offered = [...container.querySelectorAll("p")].map((row) => row.textContent);
  act(() => root.unmount());

  expect(offered).toEqual(["Local repo"]);
});
