import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import * as newThread from "../hooks/useHandleNewThread";
import * as settings from "../hooks/useSettings";
import * as storage from "../hooks/useLocalStorage";
import * as threadActions from "../lib/chatThreadActions";
import { appAtomRegistry } from "../rpc/atomRegistry";
import * as entities from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import * as projectsState from "../state/projects";
import { useUiStateStore } from "../uiStateStore";
import { Atom } from "effect/reactivity";
import type { Project } from "../types";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { installChatRouteCommands } from "./chatRouteCommands";
import * as dispatcher from "./dispatcher";

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("new thread commands", () => {
  it("keeps both new-thread shortcuts in the selected sidebar environment", () => {
    const localProject = project("on-screen");
    const remoteId = EnvironmentId.make("remote");
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([localProject, { ...project("on-remote"), environmentId: remoteId }]);
    using _storedProject = vi
      .spyOn(storage, "getLocalStorageItem")
      .mockReturnValue("local:on-screen");
    using _preferences = vi.spyOn(storage, "readLocalStorageValue").mockReturnValue({
      environmentId: remoteId,
    });
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    using _catalog = vi
      .spyOn(appAtomRegistry, "get")
      .mockImplementation((atom) =>
        atom === environmentSummaries.identitiesAtom
          ? ([{ environmentId: remoteId, label: "Remote" }] as never)
          : get(atom),
      );
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    using startLocal = vi.spyOn(threadActions, "startNewThreadFromContext").mockResolvedValue(true);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const commands = register.mock.calls[0]![0];
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;

    commands["chat.new"]!(event);
    commands["chat.newLocal"]!(event);

    expect(openPicker.mock.calls).toEqual([
      [{ open: "new-thread-in", environmentId: remoteId }],
      [{ open: "new-thread-in", environmentId: remoteId }],
    ]);
    expect(startLocal).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "normal", count: 2, command: "chat.new", picker: true },
    { mode: "boring", count: 1, command: "chat.new", picker: false },
    { mode: "boring", count: 2, command: "chat.newLocal", picker: false },
  ] as const)("$mode sidebar, $count projects, $command: picker=$picker", (scenario) => {
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")].slice(0, scenario.count));
    using _ready = vi
      .spyOn(projectsState, "defaultProjectFallbackReadyAtom")
      .mockReturnValue(Atom.make(true));
    using storedProject = vi.spyOn(storage, "getLocalStorageItem").mockReturnValue("local:active");
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    using startLocal = vi.spyOn(threadActions, "startNewThreadFromContext").mockResolvedValue(true);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const commands = register.mock.calls[0]![0];
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;

    storedProject.mockReturnValue("local:idle");
    commands[scenario.command]!(event);

    if (scenario.picker) {
      expect(openPicker).toHaveBeenCalledWith({ open: "new-thread-in" });
      expect(startLocal).not.toHaveBeenCalled();
    } else {
      expect(openPicker).not.toHaveBeenCalled();
      expect(startLocal).toHaveBeenCalledOnce();
      expect(startLocal.mock.calls[0]![0].defaultProjectRef).toEqual({
        environmentId: "local",
        projectId: scenario.count === 1 ? "active" : "idle",
      });
    }
  });

  it("starts in the project the sidebar is filtered to without opening the picker", () => {
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")]);
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const handleNewThread = vi.fn(async () => {});
    using _handler = vi
      .spyOn(newThread, "createNewThreadHandler")
      .mockReturnValue(handleNewThread as never);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const idleKey = buildSidebarProjectSnapshots({
      projects: [project("idle")],
      groupScratchProjects: true,
      settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
      primaryEnvironmentId: null,
      resolveEnvironmentLabel: () => null,
    })[0]!.projectKey;
    const previous = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(previous, true));
    useUiStateStore.setState({ sidebarProjectScopeKeys: [idleKey] });

    const start = () =>
      register.mock.calls[0]![0]["chat.new"]!({
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent);

    start();
    expect(openPicker).not.toHaveBeenCalled();
    expect(handleNewThread).toHaveBeenCalledWith({ environmentId: "local", projectId: "idle" });

    const remote = { ...project("remote"), environmentId: EnvironmentId.make("studio") };
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    using _catalog = vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === environmentSummaries.identitiesAtom
        ? ([
            { environmentId: EnvironmentId.make("local"), label: "Local" },
            { environmentId: EnvironmentId.make("studio"), label: "Studio" },
          ] as never)
        : get(atom),
    );
    _projects.mockReturnValue([project("idle"), remote]);
    useUiStateStore.setState({
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: [EnvironmentId.make("local")],
    });
    start();
    expect(handleNewThread).toHaveBeenLastCalledWith({
      environmentId: "studio",
      projectId: "remote",
    });

    // A removed environment left in sidebarExcludedEnvironmentIds must not act as an active filter.
    openPicker.mockClear();
    handleNewThread.mockClear();
    _catalog.mockImplementation((atom) =>
      atom === environmentSummaries.identitiesAtom
        ? ([{ environmentId: EnvironmentId.make("local"), label: "Local" }] as never)
        : get(atom),
    );
    _projects.mockReturnValue([project("active"), project("idle")]);
    useUiStateStore.setState({
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: [EnvironmentId.make("removed")],
    });
    start();
    expect(handleNewThread).not.toHaveBeenCalled();
    expect(openPicker).toHaveBeenCalledWith({ open: "new-thread-in" });
  });

  it("propagates excluded environments for chat.new and avoids excluded targets in chat.newLocal", async () => {
    const localId = EnvironmentId.make("local");
    const studioId = EnvironmentId.make("studio");
    const miniId = EnvironmentId.make("mini");
    const localProject = project("local-app");
    const studioProject = { ...project("studio-app"), environmentId: studioId };
    const miniProject = { ...project("mini-app"), environmentId: miniId };
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
    });
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([localProject, studioProject, miniProject]);
    using _storedProject = vi
      .spyOn(storage, "getLocalStorageItem")
      .mockReturnValue(`${localId}:local-app`);
    using _ready = vi
      .spyOn(projectsState, "defaultProjectFallbackReadyAtom")
      .mockReturnValue(Atom.make(true));
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    using _catalog = vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
      atom === environmentSummaries.identitiesAtom
        ? ([
            { environmentId: localId, label: "Local" },
            { environmentId: studioId, label: "Studio" },
            { environmentId: miniId, label: "Mini" },
          ] as never)
        : get(atom),
    );
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const handleNewThread = vi.fn(async () => {});
    using _handler = vi
      .spyOn(newThread, "createNewThreadHandler")
      .mockReturnValue(handleNewThread as never);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const previous = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(previous, true));
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;

    useUiStateStore.setState({
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: [localId],
    });
    const commands = register.mock.calls[0]![0];
    commands["chat.new"]!(event);
    expect(openPicker).toHaveBeenLastCalledWith({
      open: "new-thread-in",
      excludedEnvironmentIds: [localId],
    });

    openPicker.mockClear();
    commands["chat.newLocal"]!(event);
    expect(handleNewThread).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(openPicker).toHaveBeenCalledWith({
        open: "new-thread-in",
        excludedEnvironmentIds: [localId],
      }),
    );
  });
});
