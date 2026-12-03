import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { buildProjectSearchItems } from "./CommandPaletteProjectItems";
import "../index.css";

const state = vi.hoisted(() => ({ faviconByCwd: new Map<string, Atom.Atom<string | null>>() }));
vi.mock(import("../state/assets"), () => ({
  projectFaviconUrlAtom: (target: { readonly cwd: string }) =>
    state.faviconByCwd.get(target.cwd) ?? Atom.make<string | null>(null),
  refreshProjectFaviconUrl: () => {},
}));

it("shows a nested project's icon in the palette when the repository root has none", async () => {
  const registry = AtomRegistry.make();
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';
  const appIcon = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  state.faviconByCwd = new Map([["/repo/apps/web", Atom.make<string | null>(appIcon)]]);
  const project = (id: string, workspaceRoot: string, title: string) =>
    ({
      environmentId: EnvironmentId.make("test"),
      id: ProjectId.make(id),
      workspaceRoot,
      title,
      faviconPath: null,
      projectIcon: null,
    }) as const;
  const root = project("root", "/repo", "Sample Mono");
  const web = project("web", "/repo/apps/web", "web");
  const group = { memberProjects: [root, web] } as unknown as SidebarProjectSnapshot;
  const [item] = buildProjectSearchItems({
    projects: [{ ...root, displayName: "Sample Mono" } as never],
    projectGroupByTargetKey: new Map([["test:root", group]]),
    locationByEnvironmentId: new Map(),
    runProject: async () => {},
  });
  try {
    await using screen = await render(
      <RegistryContext value={registry}>{item!.icon}</RegistryContext>,
    );
    await expect
      .poll(() => screen.container.querySelector("img:not(.hidden)")?.getAttribute("src"))
      .toBe(appIcon);
  } finally {
    state.faviconByCwd = new Map();
    registry.dispose();
  }
});
