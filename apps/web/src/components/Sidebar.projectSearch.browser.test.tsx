import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import {
  readEnvironmentServerConfigLoaded,
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { useUiStateStore } from "../uiStateStore";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

// "Résumé" written as e + U+0301, the way macOS stores folder names.
const DECOMPOSED_RESUME = "R\u0065\u0301sum\u0065\u0301";

const environmentId = EnvironmentId.make("local");

function project(id: string, title: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId,
    title,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar project scope menu search", () => {
  it("finds a project whose folder name has a separate accent mark", async () => {
    using stack = new DisposableStack();
    const projects = [project("resume", "Résumé"), project("other", "Other")];
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useDelegatedUnderParent).mockReturnValue(new Set());
    vi.mocked(useAllEnvironmentProjectSnapshotsReady).mockReturnValue(true);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([{ environmentId, label: "Local" }]);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
    vi.mocked(useEnvironmentMachines).mockReturnValue(new Map([[environmentId, "server"]]));
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(environmentId);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: projects[0]!.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => {
      useUiStateStore.getState().setSidebarProjectScopeKeys([]);
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useDelegatedUnderParent).mockReset();
      vi.mocked(useAllEnvironmentProjectSnapshotsReady).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useEnvironmentIdentities).mockReset();
      vi.mocked(useConnectedEnvironmentIds).mockReset();
      vi.mocked(useEnvironmentMachines).mockReset();
      vi.mocked(usePrimaryEnvironmentId).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    const search = page.getByRole("combobox", { name: "Search projects" });
    await expect.element(search).toBeVisible();

    await userEvent.type(search, "résumé");
    await expect.element(page.getByRole("option", { name: DECOMPOSED_RESUME })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Other" })).not.toBeInTheDocument();

    await userEvent.clear(search);
    await userEvent.type(search, "resume");
    await expect.element(page.getByRole("option", { name: DECOMPOSED_RESUME })).toBeVisible();
  });
});
