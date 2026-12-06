import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type DispatchPair,
  type DispatchPairSeat,
  type DispatchPairSnapshot,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "~/components/ui/toast";
import * as commandPalette from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import * as previewActions from "../components/preview/previewActionBus";
import * as settings from "../hooks/useSettings";
import * as storage from "../hooks/useLocalStorage";
import * as threadActions from "../lib/chatThreadActions";
import * as entities from "../state/entities";
import * as projectsState from "../state/projects";
import * as session from "../state/session";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { dispatchPairAtoms } from "../components/chat/pair/pairState";
import type { Project } from "../types";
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
  it.each([
    { mode: "normal", count: 2, command: "chat.new", picker: true },
    { mode: "boring", count: 2, command: "chat.new", picker: true },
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
});

describe("preview commands", () => {
  it.each([
    { command: "preview.find", action: "find" },
    { command: "preview.refresh", action: "refresh" },
    { command: "preview.focusUrl", action: "focus-url" },
  ] as const)("$command reaches the right panel on a draft thread", ({ command, action }) => {
    const draftId = DraftId.make("draft-1");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(
        { environmentId: EnvironmentId.make("local"), projectId: ProjectId.make("active") },
        draftId,
      );
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.getState().clearDraftThread(draftId));
    using _scope = vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);
    using dispatch = vi.spyOn(previewActions, "dispatchPreviewAction").mockImplementation(() => {});
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = {
      state: { matches: [{ routeId: "/_chat/draft/$draftId", params: { draftId } }] },
    } as unknown as AnyRouter;
    stack.defer(installChatRouteCommands(router));
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;

    register.mock.calls[0]![0][command]!(event);

    expect(dispatch).toHaveBeenCalledWith(action);
  });

  it("preview.find leaves the key unclaimed on non-thread chat routes", () => {
    using dispatch = vi.spyOn(previewActions, "dispatchPreviewAction").mockImplementation(() => {});
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = {
      state: { matches: [{ routeId: "/_chat/pull-requests", params: {} }] },
    } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;

    const result = register.mock.calls[0]![0]["preview.find"]!(event);

    expect(result).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("thread.nextWaiting", () => {
  function shell(id: string, createdAt: string, waiting: boolean): EnvironmentThreadShell {
    return {
      environmentId: EnvironmentId.make("local"),
      id: ThreadId.make(id),
      projectId: ProjectId.make("active"),
      createdAt,
      unsettledAt: null,
      latestRun: null,
      hasPendingApprovals: waiting,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      archivedAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
    } as unknown as EnvironmentThreadShell;
  }

  function press(input: { shells: EnvironmentThreadShell[]; openThreadId: string | null }) {
    using _shells = vi.spyOn(entities, "readThreadShells").mockReturnValue(input.shells);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const navigate = vi.fn();
    const router = {
      state: {
        matches: [
          {
            routeId: "/_chat/$environmentId/$threadId",
            params:
              input.openThreadId === null
                ? {}
                : { environmentId: "local", threadId: input.openThreadId },
          },
        ],
      },
      navigate,
    } as unknown as AnyRouter;
    const uninstall = installChatRouteCommands(router);
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    register.mock.calls[0]![0]["thread.nextWaiting"]!(event);
    uninstall();
    const titles = toast.mock.calls.map(([options]) => options.title);
    toast.mockRestore();
    return { navigate, titles, event };
  }

  // Newest first in sidebar order: c, b, a.
  const A = shell("a", "2026-01-01T00:00:00.000Z", true);
  const B = shell("b", "2026-01-02T00:00:00.000Z", false);
  const C = shell("c", "2026-01-03T00:00:00.000Z", true);

  it("opens the next waiting chat after the open one and claims the key", () => {
    const { navigate, titles, event } = press({ shells: [A, B, C], openThreadId: "c" });

    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "local", threadId: "a" },
    });
    expect(titles).toEqual([]);
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it("wraps to the first waiting chat from the last one", () => {
    const { navigate } = press({ shells: [A, B, C], openThreadId: "a" });

    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "local", threadId: "c" },
    });
  });

  it("opens the first waiting chat from a route that is not a thread", () => {
    const { navigate } = press({ shells: [A, B, C], openThreadId: null });

    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: "local", threadId: "c" },
    });
  });

  it("stays put and says so when the open chat is the only one waiting", () => {
    const { navigate, titles } = press({ shells: [A, B], openThreadId: "a" });

    expect(navigate).not.toHaveBeenCalled();
    expect(titles).toEqual(["No other chat waiting"]);
  });

  it("stays put and says so when no chat is waiting", () => {
    const { navigate, titles } = press({
      shells: [shell("a", "2026-01-01T00:00:00.000Z", false), B],
      openThreadId: "a",
    });

    expect(navigate).not.toHaveBeenCalled();
    expect(titles).toEqual(["No chat waiting"]);
  });

  it("says no chat is waiting before any thread list has loaded", () => {
    const { navigate, titles } = press({ shells: [], openThreadId: "a" });

    expect(navigate).not.toHaveBeenCalled();
    expect(titles).toEqual(["No chat waiting"]);
  });
});

describe("seat cycling", () => {
  const planner = ThreadId.make("planner-chat");
  const driver = ThreadId.make("thread:dp-pair:notes-ux:driver");
  const supervisor = ThreadId.make("thread:dp-pair:notes-ux:supervisor");

  function seat(role: DispatchPairSeat["role"], threadId: ThreadId | null): DispatchPairSeat {
    return {
      role,
      threadId,
      model: "sonnet",
      status: threadId === null ? "launching" : "active",
      since: null,
      step: "",
      spendUsd: 0,
    };
  }

  function pair(seats: ReadonlyArray<DispatchPairSeat>): DispatchPair {
    return {
      initiative: "notes-ux",
      title: "Notes UX",
      environmentId: EnvironmentId.make("local"),
      parentThreadId: planner,
      dir: "/work/notes-ux",
      generation: 1,
      lifecycle: "running",
      stateReason: "",
      startedAt: "2026-12-04T08:00:00.000Z",
      closedAt: null,
      start: {
        ceilingUsd: 600,
        driverModel: "sonnet",
        supervisorModel: "opus",
        permissionMode: "auto",
        dir: "/work/notes-ux",
        statusPath: "status.md",
        donePath: "done.md",
        handoffPath: "handoff.md",
      },
      progress: { wave: 1, wavesTotal: 2, partsMerged: 0, partsTotal: 3, partsRunning: 1 },
      spend: {
        totalUsd: 1,
        ceilingUsd: 600,
        fraction: 0,
        nearCeiling: false,
        atCeiling: false,
        costState: "final",
        wavesUsd: 0,
        bySeat: { driver: 1, supervisor: 0 },
      },
      supervision: {
        paused: false,
        lastCheckinAt: null,
        lastWakeAt: null,
        nextDigestAt: null,
        wakePending: false,
      },
      restart: { seenAt: null, reconciledAt: null },
      seats,
      attention: [],
      decisions: [],
      notes: [],
      pendingIntents: 0,
      notNow: false,
      updatedAt: "2026-12-04T09:30:00.000Z",
    };
  }

  type SnapshotResult = AsyncResult.AsyncResult<DispatchPairSnapshot, unknown>;
  const fullPair = pair([seat("driver", driver), seat("supervisor", supervisor)]);
  const ready = (pairs: ReadonlyArray<DispatchPair>): SnapshotResult =>
    AsyncResult.success({ status: "ready", detail: "", pairs });
  const loading: SnapshotResult = AsyncResult.initial(true);
  const failed: SnapshotResult = AsyncResult.failure(Cause.fail("offline"));

  function press(input: {
    command: "seat.previous" | "seat.next";
    openThreadId: string | null;
    snapshot: SnapshotResult;
  }) {
    using _snapshot = vi
      .spyOn(dispatchPairAtoms, "snapshot")
      .mockReturnValue(Atom.make(input.snapshot) as never);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const navigate = vi.fn();
    const router = {
      state: {
        matches: [
          {
            routeId: "/_chat/$environmentId/$threadId",
            params:
              input.openThreadId === null
                ? {}
                : { environmentId: "local", threadId: input.openThreadId },
          },
        ],
      },
      navigate,
    } as unknown as AnyRouter;
    const uninstall = installChatRouteCommands(router);
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    const result = register.mock.calls[0]![0][input.command]!(event);
    uninstall();
    const opened = navigate.mock.calls.map(([options]) => options.params.threadId);
    return { opened, result, claimed: vi.mocked(event.preventDefault).mock.calls.length > 0 };
  }

  it.each([
    { from: planner, command: "seat.next", to: driver },
    { from: driver, command: "seat.next", to: supervisor },
    { from: supervisor, command: "seat.next", to: planner },
    { from: planner, command: "seat.previous", to: supervisor },
    { from: supervisor, command: "seat.previous", to: driver },
    { from: driver, command: "seat.previous", to: planner },
  ] as const)("$command from $from opens $to and claims the key", ({ from, command, to }) => {
    const { opened, claimed } = press({ command, openThreadId: from, snapshot: ready([fullPair]) });

    expect(opened).toEqual([to]);
    expect(claimed).toBe(true);
  });

  it("skips a seat whose thread has not started yet", () => {
    const starting = pair([seat("driver", driver), seat("supervisor", null)]);

    expect(
      press({ command: "seat.next", openThreadId: driver, snapshot: ready([starting]) }).opened,
    ).toEqual([planner]);
    expect(
      press({ command: "seat.previous", openThreadId: planner, snapshot: ready([starting]) })
        .opened,
    ).toEqual([driver]);
  });

  it.each([
    { name: "the thread is in no pair", openThreadId: "other-chat", snapshot: ready([fullPair]) },
    { name: "no pair exists", openThreadId: planner, snapshot: ready([]) },
    { name: "the route is not a thread", openThreadId: null, snapshot: ready([fullPair]) },
    {
      name: "the pair snapshot is still loading",
      openThreadId: planner,
      snapshot: loading,
    },
    {
      name: "the pair snapshot failed",
      openThreadId: planner,
      snapshot: failed,
    },
    {
      name: "no seat has a thread yet",
      openThreadId: planner,
      snapshot: ready([pair([seat("driver", null), seat("supervisor", null)])]),
    },
  ])("passes the key through when $name", ({ openThreadId, snapshot }) => {
    for (const command of ["seat.next", "seat.previous"] as const) {
      const { opened, result, claimed } = press({ command, openThreadId, snapshot });

      expect(opened).toEqual([]);
      expect(result).toBe(false);
      expect(claimed).toBe(false);
    }
  });
});
