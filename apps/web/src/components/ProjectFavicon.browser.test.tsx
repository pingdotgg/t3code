import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import "../index.css";

const state = vi.hoisted(() => ({
  favicon: undefined as Atom.Atom<string | null> | undefined,
  faviconByCwd: new Map<string, Atom.Atom<string | null>>(),
  refresh: (() => {}) as () => void,
}));
vi.mock(import("../state/assets"), () => ({
  projectFaviconUrlAtom: (target: { readonly cwd: string }) => {
    const byCwd = state.faviconByCwd.get(target.cwd);
    if (byCwd) return byCwd;
    if (!state.favicon) throw new Error("Favicon resource not configured");
    return state.favicon;
  },
  refreshProjectFaviconUrl: () => state.refresh(),
}));

it("renders an archived project without requesting a workspace icon", async () => {
  const project = {
    environmentId: EnvironmentId.make("test"),
    workspaceRoot: "/archived",
    title: "Archived",
    faviconPath: null,
    projectIcon: null,
    archivedAt: "2026-10-02T00:00:00.000Z",
  };
  const read = vi.fn(() => null);
  state.faviconByCwd.set(project.workspaceRoot, Atom.make(read));
  try {
    await using screen = await render(<ProjectFavicon project={project} />);
    expect(screen.container.firstElementChild).not.toBeNull();
    expect(read).not.toHaveBeenCalled();
    await using active = await render(
      <ProjectFavicon project={{ ...project, archivedAt: null }} />,
    );
    expect(read).toHaveBeenCalled();
    expect(screen.container.innerHTML).toBe(active.container.innerHTML);
  } finally {
    state.faviconByCwd.delete(project.workspaceRoot);
  }
});

it("asks for a new URL when a remote icon's URL stops loading", async () => {
  const registry = AtomRegistry.make();
  const favicon = Atom.make<string | null>("http://127.0.0.1:9/api/assets/expired/favicon.svg");
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';
  const freshUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  state.favicon = favicon;
  state.refresh = () => registry.set(favicon, freshUrl);
  const project: ProjectFaviconProject = {
    environmentId: EnvironmentId.make("test"),
    workspaceRoot: "/project",
    title: "Project",
    faviconPath: null,
    projectIcon: null,
  };
  try {
    await using screen = await render(
      <RegistryContext value={registry}>
        <ProjectFavicon project={project} />
      </RegistryContext>,
    );
    await expect
      .poll(() => screen.container.querySelector("img:not(.hidden)")?.getAttribute("src"))
      .toBe(freshUrl);
  } finally {
    URL.revokeObjectURL(freshUrl);
    registry.dispose();
  }
});
