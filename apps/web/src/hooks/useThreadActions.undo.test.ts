import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useThreadActions } from "./useThreadActions";
import { environmentShell } from "../state/shell";
import { threadEnvironment } from "../state/threads";
import { toastManager } from "../components/ui/toast";
import { useThreadUndoNotice } from "./showThreadUndoNotice";
import { announce } from "../lib/announce";

const commands = vi.hoisted(() => ({
  pin: vi.fn(),
  unpin: vi.fn(),
  archive: vi.fn(),
  unarchive: vi.fn(),
  delete: vi.fn(),
  settle: vi.fn(),
  unsettle: vi.fn(),
  snooze: vi.fn(),
  unsnooze: vi.fn(),
  reorderActive: vi.fn(),
  archiveLocal: vi.fn(),
  unarchiveLocal: vi.fn(),
  deleteLocal: vi.fn(),
}));
const router = vi.hoisted(() => {
  const listeners = new Set<(event: { action: { type: string } }) => void>();
  return {
    navigate: vi.fn(async () => {}),
    state: { location: { href: "/" }, matches: [{ params: {} as Record<string, string> }] },
    history: {
      listeners,
      subscribe: (listener: (event: { action: { type: string } }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
});
vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useRef: (value: unknown) => ({ current: value }),
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => router }));
vi.mock("./useSettings", () => ({
  getClientSettings: () => ({}),
  useClientSettings: () => false,
}));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => {
    router.state.location.href = "/draft/project";
  },
}));
vi.mock("../composerDraftStore", () => ({ useComposerDraftStore: () => vi.fn() }));
vi.mock("../lib/composerDraftUploads", () => ({ releaseComposerDraftUploads: vi.fn() }));
vi.mock("../terminalUiStateStore", () => ({ useTerminalUiStateStore: () => vi.fn() }));
vi.mock("../uiStateStore", () => ({ useUiStateStore: () => vi.fn() }));
vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));
vi.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: vi.fn(),
  readArchivedThreadShell: () => null,
  readArchivedThreadShells: () => [],
  readArchivedProject: () => null,
  readArchivedProjects: () => [],
}));
const threadShell = vi.hoisted(() => ({
  title: "Thread",
  pinOrderKey: "a0" as string | null,
  pinnedAt: null as string | null,
  activeOrderKey: null as string | null,
  unsettledAt: null as string | null,
  snoozedUntil: null as string | null,
  projectId: "project",
  environmentId: "undo-env",
  session: null,
}));
// Archived rows have no loaded shell, so deleting one takes the unresolved path.
const shellLoaded = vi.hoisted(() => ({ current: true }));
const serverConfigLoaded = vi.hoisted(() => ({ current: true }));
const sandboxMocks = vi.hoisted(() => ({
  deleted: false,
  forgetDeletedSandboxEnvironment: vi.fn(),
  evictEnvironmentThreadCache: vi.fn(),
  wakeable: null as {
    readonly hostEnvironmentId: EnvironmentId;
    readonly sandboxEnvironmentId: EnvironmentId;
    readonly sandboxName: string;
    readonly sandboxProfile?: string | null;
    readonly sleepState: "awake" | "asleep" | "waking" | "deleted" | null;
    readonly connectionPhase: "connected" | "offline" | null;
  } | null,
  presentations: new Map<EnvironmentId, { readonly connection: { readonly phase: string } }>(),
  resolveWakeableSandboxForEnvironmentAsync: vi.fn(async () => sandboxMocks.wakeable),
  wakeExistingSandboxEnvironment: vi.fn(async (_input: unknown) => {}),
  armSandboxAutoSleepForThread: vi.fn(),
  cancelSandboxAutoSleepForThread: vi.fn(),
  maybeSleepSandboxAfterSettlingThread: vi.fn(async () => false),
}));
const waitForThreadShell = vi.hoisted(() => vi.fn(async (_ref: unknown) => true));
vi.mock("../state/sandbox", () => ({
  armSandboxAutoSleepForThread: sandboxMocks.armSandboxAutoSleepForThread,
  cancelSandboxAutoSleepForThread: sandboxMocks.cancelSandboxAutoSleepForThread,
  forgetDeletedSandboxEnvironment: sandboxMocks.forgetDeletedSandboxEnvironment,
  isDeletedSandboxEnvironment: () => sandboxMocks.deleted,
  maybeSleepSandboxAfterSettlingThread: sandboxMocks.maybeSleepSandboxAfterSettlingThread,
  readLastUsedNonSandboxEnvironmentId: () => null,
  readSandboxEnvironmentIds: () => new Set(),
  resolveWakeableSandboxForEnvironment: () => sandboxMocks.wakeable,
  resolveWakeableSandboxForEnvironmentAsync: sandboxMocks.resolveWakeableSandboxForEnvironmentAsync,
  shownSandboxName: (name: string) => name,
  wakeExistingSandboxEnvironment: sandboxMocks.wakeExistingSandboxEnvironment,
}));
vi.mock("../state/presentation", async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original<typeof import("../state/presentation")>()),
    environmentPresentations: {
      presentationsAtom: Atom.make(sandboxMocks.presentations),
    },
  };
});
vi.mock("../state/threads", async (original) => ({
  ...(await original<typeof import("../state/threads")>()),
  evictEnvironmentThreadCache: sandboxMocks.evictEnvironmentThreadCache,
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readEnvironmentServerConfigLoaded: () => serverConfigLoaded.current,
  readProjects: () => [],
  readThreadShell: () => (shellLoaded.current ? threadShell : null),
  waitForThreadShell,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    switch (command) {
      case threadEnvironment.pin:
        return commands.pin;
      case threadEnvironment.unpin:
        return commands.unpin;
      case threadEnvironment.archive:
        return commands.archive;
      case threadEnvironment.unarchive:
        return commands.unarchive;
      case threadEnvironment.delete:
        return commands.delete;
      case environmentShell.archiveLocalThread:
        return commands.archiveLocal;
      case environmentShell.unarchiveLocalThread:
        return commands.unarchiveLocal;
      case environmentShell.deleteLocalThread:
        return commands.deleteLocal;
      case threadEnvironment.settle:
        return commands.settle;
      case threadEnvironment.unsettle:
        return commands.unsettle;
      case threadEnvironment.snooze:
        return commands.snooze;
      case threadEnvironment.unsnooze:
        return commands.unsnooze;
      case threadEnvironment.reorderActive:
        return commands.reorderActive;
      default:
        return vi.fn();
    }
  },
}));

const target = {
  environmentId: EnvironmentId.make("undo-env"),
  threadId: ThreadId.make("thread"),
};
function currentUndo() {
  const notice = useThreadUndoNotice.getState().notice;
  expect(notice).not.toBeNull();
  return notice!.undo;
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const command of Object.values(commands)) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  for (const localCommand of [
    commands.archiveLocal,
    commands.unarchiveLocal,
    commands.deleteLocal,
  ]) {
    localCommand.mockResolvedValue({
      _tag: "Success",
      value: { remainingThreadCount: 1, removedThreadIds: [target.threadId], changed: true },
    });
  }
  router.navigate.mockClear();
  router.state.location.href = "/";
  router.state.matches[0]!.params = {};
  threadShell.pinOrderKey = "a0";
  threadShell.pinnedAt = null;
  threadShell.activeOrderKey = null;
  threadShell.unsettledAt = null;
  threadShell.snoozedUntil = null;
  shellLoaded.current = true;
  serverConfigLoaded.current = true;
  sandboxMocks.deleted = false;
  sandboxMocks.forgetDeletedSandboxEnvironment.mockReset();
  sandboxMocks.evictEnvironmentThreadCache.mockReset();
  sandboxMocks.wakeable = null;
  sandboxMocks.presentations.clear();
  sandboxMocks.resolveWakeableSandboxForEnvironmentAsync
    .mockReset()
    .mockImplementation(async () => sandboxMocks.wakeable);
  sandboxMocks.wakeExistingSandboxEnvironment.mockReset().mockResolvedValue(undefined);
  sandboxMocks.armSandboxAutoSleepForThread.mockReset();
  sandboxMocks.cancelSandboxAutoSleepForThread.mockReset();
  sandboxMocks.maybeSleepSandboxAfterSettlingThread.mockReset().mockResolvedValue(false);
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("unpin Undo", () => {
  it("restores the original snooze after restoring the pin", async () => {
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = "2030-01-01T09:00:00.000Z";
    await useThreadActions().unpinThread(target);
    vi.mocked(announce).mockClear();
    await currentUndo()();
    expect(announce).not.toHaveBeenCalledWith("Pinned 1 thread");
    expect(commands.pin).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil: threadShell.snoozedUntil },
    });
    expect(commands.pin.mock.invocationCallOrder[0]).toBeLessThan(
      commands.snooze.mock.invocationCallOrder[0]!,
    );
  });
});

describe("archive Undo", () => {
  it.each([{ name: "returns to the thread when archiving left it", leaves: false }])(
    "unarchives and $name",
    async ({ leaves }) => {
      const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      const actions = useThreadActions();
      await actions.archiveThread(target);
      expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived", count: 1 });
      expect(add).not.toHaveBeenCalled();
      // The unarchive reply arrives before the shell stream lists the thread again.
      let listThread!: () => void;
      waitForThreadShell.mockReturnValueOnce(
        new Promise((resolve) => {
          listThread = () => resolve(true);
        }),
      );
      const undone = currentUndo()();
      await vi.advanceTimersByTimeAsync(0);
      expect(commands.unarchive).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      expect(router.navigate).not.toHaveBeenCalled();
      if (leaves) router.state.location.href = "/settings";
      listThread();
      await undone;
      if (leaves) {
        expect(router.navigate).not.toHaveBeenCalled();
      } else {
        expect(router.navigate).toHaveBeenCalledWith(
          expect.objectContaining({
            to: "/$environmentId/$threadId",
            params: { environmentId: target.environmentId, threadId: target.threadId },
          }),
        );
      }
    },
  );
});

describe("archive navigation", () => {
  it.each([{ type: "REPLACE", destination: "/", expected: "/draft/project" }])(
    "ends at $expected after a $type to $destination while archiving",
    async (route) => {
      router.state.location.href = "/undo-env/thread";
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      let finishArchive!: () => void;
      commands.archive.mockReturnValue(
        new Promise((resolve) => {
          finishArchive = () => resolve({ _tag: "Success", value: undefined });
        }),
      );
      const archived = useThreadActions().archiveThread(target);
      router.state.location.href = route.destination;
      for (const listener of router.history.listeners) listener({ action: { type: route.type } });
      finishArchive();
      expect((await archived)._tag).toBe("Success");
      expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived" });
      expect(router.state.location.href).toBe(route.expected);
    },
  );
});

describe("delete navigation", () => {
  it.each([{ type: "REPLACE", by: "the app's missing-thread redirect", fallsBack: true }])(
    "falls back: $fallsBack after $by while deleting",
    async ({ type, fallsBack }) => {
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      commands.delete.mockImplementation(async () => {
        for (const listener of router.history.listeners) listener({ action: { type } });
        return { _tag: "Success", value: undefined };
      });
      expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
      expect(router.navigate).toHaveBeenCalledTimes(fallsBack ? 1 : 0);
      expect(router.history.listeners.size).toBe(0);
    },
  );
});

describe("settle and snooze Undo", () => {
  it("re-pins and re-snoozes a thread that settling had cleared", async () => {
    const snoozedUntil = "2030-01-01T09:00:00.000Z";
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = snoozedUntil;
    const actions = useThreadActions();
    await actions.settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.pin).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil },
    });
  });

  // regression: #12972 the sidebar undo notice must reverse a snooze
  it("wakes the thread from the snooze notice", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const actions = useThreadActions();
    await actions.snoozeThread(target, "2100-01-01T00:00:00.000Z");
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Snoozed", count: 1 });
    expect(add).not.toHaveBeenCalled();
    await currentUndo()();
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  });
});

it("wakes a sleeping sandbox automatically before unsettling a thread", async () => {
  serverConfigLoaded.current = false;
  sandboxMocks.wakeable = {
    hostEnvironmentId: EnvironmentId.make("host-env"),
    sandboxEnvironmentId: target.environmentId,
    sandboxName: "sbx-sleepy",
    sandboxProfile: "team",
    sleepState: "asleep",
    connectionPhase: "offline",
  };
  const actions = useThreadActions();
  const result = await actions.unsettleThread(target);

  expect(result._tag).toBe("Success");
  expect(sandboxMocks.resolveWakeableSandboxForEnvironmentAsync).toHaveBeenCalledExactlyOnceWith(
    target.environmentId,
  );
  expect(sandboxMocks.wakeExistingSandboxEnvironment).toHaveBeenCalledExactlyOnceWith({
    hostEnvironmentId: EnvironmentId.make("host-env"),
    sandboxName: "sbx-sleepy",
    sandboxProfile: "team",
    sandboxEnvironmentId: target.environmentId,
    waitForProviders: false,
  });
  expect(commands.unsettle).toHaveBeenCalledExactlyOnceWith({
    environmentId: target.environmentId,
    input: { threadId: target.threadId, reason: "user" },
  });
  expect(sandboxMocks.wakeExistingSandboxEnvironment.mock.invocationCallOrder[0]).toBeLessThan(
    commands.unsettle.mock.invocationCallOrder[0]!,
  );
});

it("resolves and wakes a stale-connected sleeping sandbox after an unavailable unsettle error", async () => {
  serverConfigLoaded.current = true;
  sandboxMocks.presentations.set(target.environmentId, { connection: { phase: "connected" } });
  sandboxMocks.wakeable = null;
  commands.unsettle.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(
      new EnvironmentRpcUnavailableError({
        environmentId: target.environmentId,
        message: "Environment offline",
      }),
    ),
  });
  const recoveredWakeable = {
    hostEnvironmentId: EnvironmentId.make("host-env"),
    sandboxEnvironmentId: target.environmentId,
    sandboxName: "sbx-stale",
    sandboxProfile: null,
    sleepState: "asleep" as const,
    connectionPhase: "offline" as const,
  };
  sandboxMocks.resolveWakeableSandboxForEnvironmentAsync.mockResolvedValueOnce(recoveredWakeable);

  const actions = useThreadActions();
  const result = await actions.unsettleThread(target);

  expect(result._tag).toBe("Success");
  expect(sandboxMocks.resolveWakeableSandboxForEnvironmentAsync).toHaveBeenCalledExactlyOnceWith(
    target.environmentId,
    { refreshStatus: true },
  );
  expect(sandboxMocks.wakeExistingSandboxEnvironment).toHaveBeenCalledExactlyOnceWith({
    hostEnvironmentId: EnvironmentId.make("host-env"),
    sandboxName: "sbx-stale",
    sandboxProfile: null,
    sandboxEnvironmentId: target.environmentId,
    waitForProviders: false,
  });
  expect(commands.unsettle).toHaveBeenCalledTimes(2);
});

it("does not unsettle if waking the sleeping sandbox fails", async () => {
  serverConfigLoaded.current = false;
  sandboxMocks.wakeable = {
    hostEnvironmentId: EnvironmentId.make("host-env"),
    sandboxEnvironmentId: target.environmentId,
    sandboxName: "sbx-sleepy",
    sleepState: "asleep",
    connectionPhase: "offline",
  };
  sandboxMocks.wakeExistingSandboxEnvironment.mockRejectedValueOnce(new Error("wake failed"));
  const actions = useThreadActions();
  const result = await actions.unsettleThread(target);

  expect(result._tag).toBe("Failure");
  expect(commands.unsettle).not.toHaveBeenCalled();
});

it("archives and undoes locally for a deleted sandbox without waiting for live sync", async () => {
  sandboxMocks.deleted = true;
  router.state.location.href = `/${target.environmentId}/${target.threadId}`;
  router.state.matches[0]!.params = {
    environmentId: target.environmentId,
    threadId: target.threadId,
  };
  const actions = useThreadActions();
  const archived = await actions.archiveThread(target);
  expect(archived._tag).toBe("Success");
  expect(commands.archiveLocal).toHaveBeenCalledExactlyOnceWith({
    environmentId: target.environmentId,
    threadId: target.threadId,
  });
  expect(commands.archive).not.toHaveBeenCalled();

  await currentUndo()();
  expect(commands.unarchiveLocal).toHaveBeenCalledExactlyOnceWith({
    environmentId: target.environmentId,
    threadId: target.threadId,
  });
  expect(commands.unarchive).not.toHaveBeenCalled();
  expect(waitForThreadShell).not.toHaveBeenCalled();
});

it("deletes locally on a deleted sandbox and forgets the environment only when empty", async () => {
  sandboxMocks.deleted = true;
  const actions = useThreadActions();
  commands.deleteLocal.mockResolvedValueOnce({
    _tag: "Success",
    value: { remainingThreadCount: 1, removedThreadIds: [target.threadId], changed: true },
  });
  expect((await actions.deleteThread(target))._tag).toBe("Success");
  expect(commands.deleteLocal).toHaveBeenCalledWith({
    environmentId: target.environmentId,
    threadId: target.threadId,
  });
  expect(sandboxMocks.evictEnvironmentThreadCache).toHaveBeenCalledWith(
    target.environmentId,
    target.threadId,
  );
  expect(sandboxMocks.forgetDeletedSandboxEnvironment).not.toHaveBeenCalled();

  commands.deleteLocal.mockResolvedValueOnce({
    _tag: "Success",
    value: { remainingThreadCount: 0, removedThreadIds: [target.threadId], changed: true },
  });
  expect((await actions.deleteThread(target))._tag).toBe("Success");
  expect(sandboxMocks.forgetDeletedSandboxEnvironment).toHaveBeenCalledExactlyOnceWith(
    target.environmentId,
  );
});

describe("Undo of a snooze that replaced an earlier wake time", () => {
  const earlierWake = "2100-01-08T00:00:00.000Z";
  const newWake = "2100-01-01T00:00:00.000Z";

  it("restores it, and wakes the selected thread that had none", async () => {
    const awake = { ...target, threadId: ThreadId.make("awake") };
    const { snoozeThread } = useThreadActions();
    threadShell.snoozedUntil = earlierWake;
    await snoozeThread(target, newWake);
    threadShell.snoozedUntil = null;
    await snoozeThread(awake, newWake);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Snoozed", count: 2 });

    commands.snooze.mockClear();
    await currentUndo()();
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil: earlierWake },
    });
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: awake.environmentId,
      input: { threadId: awake.threadId, reason: "user" },
    });
  });

  it("wakes the thread when the server says the earlier time has passed", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    threadShell.snoozedUntil = earlierWake;
    await useThreadActions().snoozeThread(target, newWake);
    commands.snooze.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new Error(`Thread thread snooze wake time ${earlierWake} is not in the future.`),
        ),
      ),
    );
    await currentUndo()();
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
    expect(add).not.toHaveBeenCalled();
  });
});
