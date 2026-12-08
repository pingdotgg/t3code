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
  projectFaviconUrlAtom: ({ cwd }) => {
    const favicon = state.faviconByCwd.get(cwd) ?? state.favicon;
    if (!favicon) throw new Error("Favicon resource not configured");
    return favicon;
  },
  refreshProjectFaviconUrl: () => state.refresh(),
}));

function setup() {
  state.faviconByCwd.clear();
  state.refresh = () => {};
  const activeResources = new Set<string>();
  state.favicon = Atom.make((get) => {
    activeResources.add("favicon");
    get.addFinalizer(() => activeResources.delete("favicon"));
    return null;
  });
  return { activeResources };
}

it("shows a group's icon from its first checkout that has one", async () => {
  setup();
  const faviconUrl = "data:image/png;base64,iVBORw0KGgo=";
  state.faviconByCwd.set("/server", Atom.make(null));
  state.faviconByCwd.set("/t3code", Atom.make(faviconUrl));
  const primary: ProjectFaviconProject = {
    environmentId: EnvironmentId.make("primary"),
    workspaceRoot: "/server",
    title: "server",
    faviconPath: null,
    projectIcon: null,
  };
  const secondary: ProjectFaviconProject = {
    environmentId: EnvironmentId.make("secondary"),
    workspaceRoot: "/t3code",
    title: "t3code",
    faviconPath: null,
    projectIcon: null,
  };
  const registry = AtomRegistry.make();
  try {
    await using screen = await render(
      <RegistryContext value={registry}>
        <ProjectFavicon project={{ ...primary, memberProjects: [primary, secondary] }} />
      </RegistryContext>,
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector("img")?.getAttribute("src")).toBe(faviconUrl),
    );
  } finally {
    registry.dispose();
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
