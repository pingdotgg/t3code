import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act, type ReactNode, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const dispatch = vi.fn();
let projects: ReadonlyArray<object> = [];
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
  useProjects: () => projects,
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: (props: { readonly label: string; readonly onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: (props: { readonly children: ReactNode }) => props.children,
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

it("keeps the picked project when a link made elsewhere leaves the server one match", () => {
  const copy = (id: string, archivedAt: string | null) => ({
    id,
    environmentId: "env-target",
    title: id,
    workspaceRoot: `/srv/${id}`,
    archivedAt,
    repositoryIdentity: { canonicalKey: "github.com/acme/repo" },
  });
  let projectId: string | undefined;
  function Probe(props: { readonly needsProject: boolean }) {
    const result = useHandoffProject(
      { environmentId: EnvironmentId.make("env-source"), threadId: ThreadId.make("thread-1") },
      EnvironmentId.make("env-target"),
      props.needsProject,
      false,
    );
    useLayoutEffect(() => {
      projectId = result.projectId;
    });
    return result.picker;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  projects = [copy("first", null), copy("second", null)];
  act(() => root.render(<Probe needsProject />));
  act(() => container.querySelectorAll("button")[1]!.click());
  projects = [copy("first", null), copy("second", "2026-12-26T00:00:00.000Z")];
  act(() => root.render(<Probe needsProject={false} />));

  expect(projectId).toBe("second");
  expect(container.textContent).toContain("second");
  act(() => root.unmount());
});
