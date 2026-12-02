import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { CommandPaletteResult } from "./commandPaletteItems";

const { Wrap, invoke, draft } = vi.hoisted(() => ({
  Wrap: ({ children }: { children?: ReactNode }) => children,
  invoke: vi.fn(),
  draft: { projectLoaded: true, active: true, stampedEnvironmentId: "remote" as string | null },
}));
vi.mock("react-native", () => ({
  View: Wrap,
  Text: Wrap,
  KeyboardAvoidingView: Wrap,
  TextInput: () => null,
  Pressable: () => null,
  useWindowDimensions: () => ({ width: 900, height: 700 }),
  Modal: ({ children, onDismiss }: { children: ReactNode; onDismiss: () => void }) => (
    <div>
      {children}
      <button data-dismiss onClick={onDismiss}>
        Dismiss native modal
      </button>
    </div>
  ),
}));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    data: CommandPaletteResult[];
    renderItem: (info: { item: CommandPaletteResult; index: number }) => ReactNode;
  }) => (
    <>
      {data.map((item, index) => (
        <div key={item.key}>{renderItem({ item, index })}</div>
      ))}
    </>
  ),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("react-native-gesture-handler", () => ({ GestureHandlerRootView: Wrap }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "fixture" }));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../components/ui/GlassSurface", () => ({ GlassSurface: Wrap }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Wrap }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("../../lib/reserved-regions", () => ({
  deriveBottomControlInsets: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
}));
vi.mock("../../native/native-layout-metrics", () => ({ useNativeLayoutMetrics: () => ({}) }));
vi.mock("../../native/T3KeyboardCommands", () => ({ T3KeyboardCommands: Wrap }));
vi.mock("../../state/entities", () => ({
  useProjects: () => [],
  useVisibleThreadShells: () => [],
  useDelegatedUnderParent: () => new Set(),
  useThreadShell: () => null,
  useServerConfigs: () =>
    new Map(
      ["primary", "remote"].map((id) => [
        id,
        { environment: { capabilities: { extensions: true } } },
      ]),
    ),
}));
vi.mock("../../state/queries", () => ({
  useThreadSearch: () => ({ matches: [], query: "", isPending: false }),
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: { visit: {} } }));
vi.mock("../threads/useCanShareWithGuest", () => ({ useCanShareWithGuest: () => false }));
vi.mock("../../state/threadHandoff", () => ({ useCanMoveThreads: () => false }));
vi.mock("../threads/useThreadWorkspace", () => ({ useCanMoveThreadWorkspace: () => false }));
vi.mock("../home/projects-in-sidebar-order", () => ({
  useProjectsInSidebarOrder: (projects: readonly unknown[]) => projects,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { prepareTriage: { permissionAtom: () => ({}) } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/workspace", () => ({
  useWorkspaceEnvironments: () =>
    ["primary", "remote"].map((environmentId) => ({ environmentId, connectionState: "connected" })),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: {} }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("../threads/thread-search-match", () => ({ ThreadSearchMatchExcerpt: () => null }));
vi.mock("../threads/threadMessageJump", () => ({ requestThreadMessageJump: () => {} }));
vi.mock("../triage/useStartTriage", () => ({ useStartTriage: () => vi.fn() }));
vi.mock("../threads/new-task-flow-provider", () => ({
  useNewTaskFlow: () => ({
    stampedEnvironmentId: draft.stampedEnvironmentId,
    selectedProject: draft.projectLoaded ? { environmentId: "remote", id: "remote-project" } : null,
  }),
}));
vi.mock("../../state/active-new-task", () => ({
  useActiveNewTask: () => (draft.active ? {} : null),
}));
vi.mock("../pull-requests/pullRequestGlyphs", () => ({
  PullRequestGlyph: { pullRequest: "fixture" },
}));
vi.mock("../settings/settings-navigation", () => ({ openSettings: () => {} }));
vi.mock("../layout/workspace/useSelectWorkspaceTab", () => ({
  useSelectWorkspaceTab: () => vi.fn(),
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => vi.fn(),
}));
vi.mock("../extensions/useExtensionCommandPrompt", () => ({
  useExtensionCommandPrompt: () => invoke,
}));
vi.mock("../../state/extensions", () => ({
  extensionEnvironment: { state: (input: unknown) => input },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: ({ environmentId }: { environmentId: string }) => ({
    data: [
      {
        status: "running",
        manifest: {
          id: "fixture",
          name: "Fixture",
          commands: [{ id: "read", title: `Read ${environmentId} notes` }],
        },
      },
    ],
  }),
}));

import { CommandPalette } from "./CommandPalette";

it("keeps draft commands on their owner while the project loads, with fallbacks outside a bound draft", async () => {
  for (const state of [
    { active: true, projectLoaded: true, stampedEnvironmentId: "remote", owner: "remote" },
    { active: true, projectLoaded: false, stampedEnvironmentId: "remote", owner: "remote" },
    { active: true, projectLoaded: false, stampedEnvironmentId: null, owner: "primary" },
    { active: false, projectLoaded: true, stampedEnvironmentId: "remote", owner: "primary" },
  ]) {
    Object.assign(draft, state);
    invoke.mockClear();
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    await act(async () =>
      root.render(
        <CommandPalette pathname="/draft/fixture" onClose={() => {}} onCommand={() => {}} />,
      ),
    );
    const command = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes(`Read ${state.owner} notes`),
    );
    expect(command).toBeDefined();
    await act(async () => command?.click());
    await act(async () => container.querySelector<HTMLButtonElement>("[data-dismiss]")?.click());
    expect(invoke).toHaveBeenCalledWith(
      state.owner,
      expect.objectContaining({
        manifest: { id: "fixture", name: "Fixture", commands: expect.any(Array) },
      }),
      expect.objectContaining({ id: "read" }),
      state.active && state.projectLoaded ? { projectId: "remote-project" } : undefined,
    );
  }
});
