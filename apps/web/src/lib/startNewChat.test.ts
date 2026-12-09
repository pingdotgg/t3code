import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import * as settings from "../hooks/useSettings";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import * as threadActions from "./chatThreadActions";
import { startNewChat } from "./startNewChat";

const ENV = EnvironmentId.make("local");

function group(id: string): SidebarProjectSnapshot {
  const ref = { environmentId: ENV, projectId: ProjectId.make(id) };
  return {
    id: ProjectId.make(id),
    environmentId: ENV,
    projectKey: `local:${id}`,
    memberProjectRefs: [ref],
    memberProjects: [],
    isScratch: false,
    pinned: false,
    archived: false,
  } as unknown as SidebarProjectSnapshot;
}

function setup() {
  const stack = new DisposableStack();
  stack.use(
    vi.spyOn(settings, "getClientSettings").mockReturnValue({ ...DEFAULT_CLIENT_SETTINGS }),
  );
  const openPicker = stack.use(
    vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {}),
  );
  const startFromContext = stack.use(
    vi.spyOn(threadActions, "startNewThreadFromContext").mockResolvedValue(true),
  );
  const handleNewThread = vi.fn(async () => {});
  const context = {
    activeDraftThread: null,
    // The open thread is in another project than the scope.
    activeThread: { environmentId: ENV, projectId: ProjectId.make("other") },
    defaultProjectRef: null,
    handleNewThread,
  } as unknown as threadActions.ChatThreadActionContext;
  return { stack, openPicker, startFromContext, handleNewThread, context };
}

describe("startNewChat", () => {
  it("starts in the project the sidebar is scoped to", () => {
    const { stack, openPicker, startFromContext, handleNewThread, context } = setup();
    using _stack = stack;
    startNewChat(context, {
      groups: [group("vantage"), group("other")],
      scopeKeys: ["local:vantage"],
    });
    expect(handleNewThread).toHaveBeenCalledWith({ environmentId: ENV, projectId: "vantage" });
    expect(openPicker).not.toHaveBeenCalled();
    expect(startFromContext).not.toHaveBeenCalled();
  });

  it("asks where with several open projects and no scope, as chat.new does", () => {
    const { stack, openPicker, startFromContext, handleNewThread, context } = setup();
    using _stack = stack;
    startNewChat(context, { groups: [group("vantage"), group("other")], scopeKeys: [] });
    expect(openPicker).toHaveBeenCalledWith({ open: "new-thread-in" });
    expect(startFromContext).not.toHaveBeenCalled();
    expect(handleNewThread).not.toHaveBeenCalled();
  });

  it("starts from the current context with one open project", () => {
    const { stack, openPicker, startFromContext, context } = setup();
    using _stack = stack;
    startNewChat(context, { groups: [group("vantage")], scopeKeys: [] });
    expect(startFromContext).toHaveBeenCalledWith(context);
    expect(openPicker).not.toHaveBeenCalled();
  });
});
