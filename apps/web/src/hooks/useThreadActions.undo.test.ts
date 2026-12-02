import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type IssueRef,
  type IssueState,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useThreadActions } from "./useThreadActions";
import { threadEnvironment } from "../state/threads";
import { toastManager } from "../components/ui/toast";
import { undoLatestThreadAction, useThreadUndoNotice } from "./showThreadUndoNotice";
import { announce } from "../lib/announce";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { issueEnvironment } from "../state/issues";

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
  setIssueState: vi.fn(),
}));
const issueReads = vi.hoisted(() => vi.fn());
const server = vi.hoisted(() => ({
  available: true,
  denied: false,
  capabilities: {} as { issues?: boolean },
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
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
  readEnvironmentScopeDenied: () => server.denied,
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  executeAtomQuery: issueReads,
}));
vi.mock("../state/issues", () => ({
  issueEnvironment: {
    detail: (target: { environmentId: EnvironmentId; input: IssueRef }) => target,
    setState: "setIssueState",
  },
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentServerConfigsAtom: Atom.make(
      new Map([["undo-env", { environment: { capabilities: server.capabilities } }]]),
    ),
    primaryServerKeybindingsAtom: Atom.make([]),
  };
});
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useRef: (value: unknown) => ({ current: value }),
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => router }));
vi.mock("./useSettings", () => ({ useClientSettings: () => false }));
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
vi.mock("../lib/archivedThreadsState", () => ({ refreshArchivedThreadsForEnvironment: vi.fn() }));
const threadShell = vi.hoisted(() => ({
  title: "Thread",
  pinOrderKey: "a0",
  pinnedAt: null as string | null,
  activeOrderKey: null as string | null,
  unsettledAt: null as string | null,
  snoozedUntil: null as string | null,
  projectId: "project",
  environmentId: "undo-env",
  session: null,
  issues: undefined as ThreadIssueLink[] | undefined,
}));
// Archived rows have no loaded shell, so deleting one takes the unresolved path.
const shellLoaded = vi.hoisted(() => ({ current: true }));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readEnvironmentServerConfigLoaded: () => server.available,
  readThreadShell: () => (shellLoaded.current ? threadShell : null),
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
      case issueEnvironment.setState:
        return commands.setIssueState;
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
  router.navigate.mockClear();
  router.state.location.href = "/";
  router.state.matches[0]!.params = {};
  threadShell.pinnedAt = null;
  threadShell.activeOrderKey = null;
  threadShell.unsettledAt = null;
  threadShell.snoozedUntil = null;
  threadShell.issues = undefined;
  shellLoaded.current = true;
  server.available = true;
  server.denied = false;
  server.capabilities.issues = true;
  issueReads.mockReset();
  vi.mocked(announce).mockClear();
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("concurrent thread action Undo", () => {
  it.each([
    ["settleThread", "settle", "unsettle", "Settled"],
    ["snoozeThread", "snooze", "unsnooze", "Snoozed"],
    ["unpinThread", "unpin", "pin", "Unpinned"],
    ["archiveThread", "archive", "unarchive", "Archived"],
  ] as const)(
    "%s retains one undo for concurrent successful requests",
    async (handler, action, inverse, notice) => {
      const actions = useThreadActions();
      const run = () =>
        handler === "snoozeThread"
          ? actions.snoozeThread(target, "2099-01-01T09:00:00.000Z")
          : actions[handler](target);
      await Promise.all([run(), run()]);
      expect(commands[action]).toHaveBeenCalledTimes(2);
      expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: notice, count: 1 });
      await currentUndo()();
      expect(commands[inverse]).toHaveBeenCalledOnce();
    },
  );
});

describe("pin", () => {
  it("announces that the thread was pinned", async () => {
    vi.mocked(announce).mockClear();
    await useThreadActions().pinThread(target);
    expect(announce).toHaveBeenCalledExactlyOnceWith("Pinned 1 thread");
  });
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

  it("restores the pin without an already expired snooze", async () => {
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = "2000-01-01T09:00:00.000Z";
    await useThreadActions().unpinThread(target);
    await currentUndo()();
    expect(commands.pin).toHaveBeenCalledOnce();
    expect(commands.snooze).not.toHaveBeenCalled();
  });

  it("ignores an old notice across hook instances and still restores the latest unpin", async () => {
    const sidebar = useThreadActions();
    const header = useThreadActions();
    await sidebar.unpinThread(target);
    const staleUndo = currentUndo();
    await header.pinThread(target, { orderKey: "a1" });
    await header.unpinThread(target);
    const latestUndo = currentUndo();
    await staleUndo();
    expect(commands.pin).toHaveBeenCalledTimes(1);
    await latestUndo();
    expect(commands.pin).toHaveBeenCalledTimes(2);
    expect(commands.pin).toHaveBeenLastCalledWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    await latestUndo();
    expect(commands.pin).toHaveBeenCalledTimes(2);
  });
});

describe("archive Undo", () => {
  it("unarchives and returns to the thread when archiving left it", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    router.state.matches[0]!.params = {
      environmentId: target.environmentId,
      threadId: target.threadId,
    };
    const actions = useThreadActions();
    await actions.archiveThread(target);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived", count: 1 });
    expect(add).not.toHaveBeenCalled();
    await currentUndo()();
    expect(commands.unarchive).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    expect(router.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
      }),
    );
  });
});

describe("archive navigation", () => {
  it.each([
    { destination: "/undo-env/thread", expected: "/draft/project" },
    { destination: "/undo-env/other-thread", expected: "/undo-env/other-thread" },
    { destination: "/settings", expected: "/settings" },
  ])("ends at $expected after opening $destination while archiving", async (route) => {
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
    finishArchive();
    expect((await archived)._tag).toBe("Success");
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived" });
    expect(router.state.location.href).toBe(route.expected);
  });
});

describe("delete navigation", () => {
  it.each([
    { type: "REPLACE", by: "the app's missing-thread redirect", fallsBack: true },
    { type: "PUSH", by: "the user opening another thread", fallsBack: false },
  ])("falls back: $fallsBack after $by while deleting", async ({ type, fallsBack }) => {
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
  });
});

describe("settle and snooze Undo", () => {
  it("un-settles from the notice and expires the Undo after a manual un-settle", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const actions = useThreadActions();
    await actions.settleThread(target);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Settled", count: 1 });
    expect(add).not.toHaveBeenCalled();
    const undo = currentUndo();
    await actions.unsettleThread(target);
    await undo();
    expect(commands.unsettle).toHaveBeenCalledOnce();
  });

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

  it("puts a manually ordered thread back in its active position", async () => {
    threadShell.activeOrderKey = "b5";
    await useThreadActions().settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.reorderActive).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "b5" },
    });
    expect(commands.unsettle.mock.invocationCallOrder[0]).toBeLessThan(
      commands.reorderActive.mock.invocationCallOrder[0]!,
    );
  });

  it("puts an automatically ordered thread back at its Active anchor", async () => {
    threadShell.unsettledAt = "2026-01-02T00:00:00.000Z";
    await useThreadActions().settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        reason: "user",
        restoreUnsettledAt: "2026-01-02T00:00:00.000Z",
      },
    });
    expect(commands.reorderActive).not.toHaveBeenCalled();
  });

  it("stops settle restoration if restoring the pin fails", async () => {
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = "2030-01-01T09:00:00.000Z";
    commands.pin.mockResolvedValue({ _tag: "Failure", cause: Cause.fail(new Error("Pin failed")) });
    vi.spyOn(toastManager, "add").mockReturnValue("toast");
    await useThreadActions().settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.pin).toHaveBeenCalledOnce();
    expect(commands.snooze).not.toHaveBeenCalled();
  });

  describe("a settle still waiting to sync", () => {
    const snoozedUntil = "2030-01-01T09:00:00.000Z";
    const cancelledOnDevice = { _tag: "Success", value: { sequence: 0, cancelledOnDevice: true } };

    it("re-snoozes a thread whose queued snooze the settle replaced", async () => {
      // Snoozed offline: the queued snooze shows the thread snoozed.
      threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
      threadShell.snoozedUntil = snoozedUntil;
      await useThreadActions().settleThread(target);
      // The settle replaced the queued snooze; cancelling it leaves the thread unsnoozed.
      threadShell.snoozedUntil = null;
      commands.unsettle.mockResolvedValue(cancelledOnDevice);
      await currentUndo()();
      expect(commands.pin).not.toHaveBeenCalled();
      expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, snoozedUntil },
      });
    });

    it("leaves a snooze the environment still holds alone", async () => {
      threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
      threadShell.snoozedUntil = snoozedUntil;
      await useThreadActions().settleThread(target);
      commands.unsettle.mockResolvedValue(cancelledOnDevice);
      await currentUndo()();
      expect(commands.pin).not.toHaveBeenCalled();
      expect(commands.snooze).not.toHaveBeenCalled();
    });
  });

  it("expires an older unpin Undo when the thread is settled", async () => {
    const actions = useThreadActions();
    await actions.unpinThread(target);
    const staleUnpinUndo = currentUndo();
    await actions.settleThread(target);
    await staleUnpinUndo();
    expect(commands.pin).not.toHaveBeenCalled();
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

describe("settling threads with linked notes", () => {
  const open = { category: "open", name: "Open" } satisfies IssueState;
  const inProgress = { category: "open", name: "In progress" } satisfies IssueState;
  const done = { category: "closed", name: "Done", closeReason: "completed" } satisfies IssueState;

  function linkedNote(key: string, tracker = "notes") {
    const ref = {
      projectId: ProjectId.make("project"),
      tracker: IssueTrackerKind.make(tracker),
      host: tracker === "notes" ? "local" : "github.com",
      scope: "acme/widgets",
      key,
    } satisfies IssueRef;
    const link = {
      ...ref,
      displayKey: key,
      title: "Rename the widget flag",
      url: `https://example.test/acme/widgets/issues/${key}`,
      source: "manual",
      linkedAt: "2026-01-01T00:00:00.000Z",
    } satisfies ThreadIssueLink;
    return { link, ref };
  }

  const first = linkedNote("1");
  const second = linkedNote("2");
  const closed = linkedNote("3");
  const external = linkedNote("4", "github");
  const detail = (state: IssueState) => AsyncResult.success({ state });

  it("reads all linked notes before settling and restores the open states after unsettle succeeds", async () => {
    threadShell.issues = [first.link, second.link, closed.link, external.link];
    const firstRead = Promise.withResolvers<ReturnType<typeof detail>>();
    const secondRead = Promise.withResolvers<ReturnType<typeof detail>>();
    issueReads
      .mockReturnValueOnce(firstRead.promise)
      .mockReturnValueOnce(secondRead.promise)
      .mockResolvedValueOnce(detail(done));
    const settling = useThreadActions().settleThread(target);

    expect(issueReads).toHaveBeenCalledTimes(3);
    for (const [index, input] of [first.ref, second.ref, closed.ref].entries()) {
      const [registry, query, options] = issueReads.mock.calls[index]!;
      expect(registry === appAtomRegistry).toBe(true);
      expect(query).toEqual({ environmentId: target.environmentId, input });
      expect(options).toMatchObject({ refresh: true, reportFailure: false });
    }
    expect(commands.settle).not.toHaveBeenCalled();
    secondRead.resolve(detail(inProgress));
    await secondRead.promise;
    expect(commands.settle).not.toHaveBeenCalled();
    firstRead.resolve(detail(open));
    await settling;
    expect(commands.settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    });
    expect(useThreadUndoNotice.getState().notice).toMatchObject({
      action: "Settled",
      count: 1,
      notesMarkedDone: 2,
    });
    expect(announce).toHaveBeenCalledWith(
      "Settled 1 thread and marked 2 notes done, Undo",
      "thread-undo-notice",
    );
    expect(commands.setIssueState).not.toHaveBeenCalled();

    const unsettled = Promise.withResolvers<ReturnType<typeof AsyncResult.success<void>>>();
    const restored = Promise.withResolvers<ReturnType<typeof AsyncResult.success<void>>>();
    commands.unsettle.mockReturnValueOnce(unsettled.promise);
    commands.setIssueState.mockReturnValueOnce(restored.promise);
    const undo = currentUndo();
    const undoing = undo();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.setIssueState).not.toHaveBeenCalled();
    await undo();
    unsettled.resolve(AsyncResult.success(undefined));
    await vi.advanceTimersByTimeAsync(0);
    expect(commands.setIssueState.mock.calls).toEqual([
      [{ environmentId: target.environmentId, input: { ...first.ref, state: "Open" } }],
      [{ environmentId: target.environmentId, input: { ...second.ref, state: "In progress" } }],
    ]);
    expect(commands.unsettle.mock.invocationCallOrder[0]).toBeLessThan(
      commands.setIssueState.mock.invocationCallOrder[0]!,
    );
    restored.resolve(AsyncResult.success(undefined));
    await undoing;
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(announce).toHaveBeenLastCalledWith("Undid settle of 1 thread");
  });

  it.each(["unsettle", "pin"] as const)(
    "restores no notes when %s fails during settle Undo",
    async (step) => {
      threadShell.issues = [first.link];
      threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
      issueReads.mockResolvedValueOnce(detail(open));
      commands[step].mockResolvedValueOnce(
        AsyncResult.failure(Cause.fail(new Error(`Could not ${step}`))),
      );
      const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
      await useThreadActions().settleThread(target);
      expect(useThreadUndoNotice.getState().notice?.notesMarkedDone).toBe(1);
      await currentUndo()();

      expect(commands.setIssueState).not.toHaveBeenCalled();
      expect(add).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "error",
          title: "Failed to undo settle",
          description: `Could not ${step}`,
        }),
      );
    },
  );

  it("reports the first note restore failure and leaves the thread unsettled", async () => {
    const third = linkedNote("5");
    threadShell.issues = [first.link, second.link, third.link];
    issueReads.mockResolvedValue(detail(open));
    const firstRestore =
      Promise.withResolvers<ReturnType<typeof AsyncResult.failure<never, Error>>>();
    commands.setIssueState
      .mockReturnValueOnce(firstRestore.promise)
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Second restore failed"))));
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    await useThreadActions().settleThread(target);
    const undoing = currentUndo()();
    firstRestore.resolve(AsyncResult.failure(Cause.fail(new Error("First restore failed"))));
    await undoing;

    expect(commands.setIssueState).toHaveBeenCalledTimes(3);
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.settle).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "error",
        title: "Failed to undo settle",
        description: "First restore failed",
      }),
    );
  });

  it.each([
    ["the note is missing", false, "Note file not found"],
    ["the tracker fails", false, "Notes tracker is unavailable"],
    ["the outcome is unknown", true, "Read interrupted"],
  ] as const)("settles with only the readable note when %s", async (_, rejected, message) => {
    threadShell.issues = [first.link, second.link];
    if (rejected) issueReads.mockRejectedValueOnce(new Error(message));
    else issueReads.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error(message))));
    const goodRead = Promise.withResolvers<ReturnType<typeof detail>>();
    issueReads.mockReturnValueOnce(goodRead.promise);
    const settling = useThreadActions().settleThread(target);
    await vi.advanceTimersByTimeAsync(0);
    expect(commands.settle).not.toHaveBeenCalled();
    goodRead.resolve(detail(inProgress));
    await settling;

    expect(commands.settle).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice?.notesMarkedDone).toBe(1);
    await currentUndo()();
    expect(commands.setIssueState).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { ...second.ref, state: "In progress" },
    });
  });

  it.each([0, 1])("settles at two seconds with %i of the note reads finished", async (count) => {
    threadShell.issues = [first.link, second.link];
    const read = Promise.withResolvers<ReturnType<typeof detail>>();
    const late = Promise.withResolvers<ReturnType<typeof detail>>();
    issueReads.mockReturnValueOnce(read.promise).mockReturnValueOnce(late.promise);
    const settling = useThreadActions().settleThread(target);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(commands.settle).not.toHaveBeenCalled();
    if (count === 1) read.resolve(detail(open));
    await vi.advanceTimersByTimeAsync(1);
    expect(commands.settle).toHaveBeenCalledOnce();
    await settling;
    expect(useThreadUndoNotice.getState().notice?.notesMarkedDone).toBe(count);

    read.resolve(detail(open));
    late.resolve(detail(inProgress));
    await vi.advanceTimersByTimeAsync(0);
    await currentUndo()();
    expect(commands.setIssueState.mock.calls).toEqual(
      count === 1
        ? [[{ environmentId: target.environmentId, input: { ...first.ref, state: "Open" } }]]
        : [],
    );
  });

  it.each([
    ["an empty link list", [], true],
    ["an older thread without a link list", undefined, true],
    ["only a third-party issue", [external.link], true],
    ["issues disabled", [first.link], false],
    ["an older server without an issues capability", [first.link], undefined],
  ] as const)("uses the original notice and Undo with %s", async (_, links, issues) => {
    threadShell.issues = links === undefined ? undefined : [...links];
    if (issues === undefined) delete server.capabilities.issues;
    else server.capabilities.issues = issues;

    await useThreadActions().settleThread(target);
    expect(commands.settle).toHaveBeenCalledOnce();
    expect(issueReads).not.toHaveBeenCalled();
    expect(useThreadUndoNotice.getState().notice).toMatchObject({
      action: "Settled",
      count: 1,
      notesMarkedDone: 0,
    });
    expect(announce).toHaveBeenCalledExactlyOnceWith(
      "Settled 1 thread, Undo",
      "thread-undo-notice",
    );
    expect(undoLatestThreadAction()).toBe(true);
    expect(commands.unsettle).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user", restoreUnsettledAt: null },
    });
    expect(commands.setIssueState).not.toHaveBeenCalled();
  });

  it.each(["no config", "permission denied"] as const)(
    "does not read notes with %s",
    async (guard) => {
      threadShell.issues = [first.link];
      server.available = guard !== "no config";
      server.denied = guard === "permission denied";

      const result = await useThreadActions().settleThread(target);

      expect(result._tag).toBe("Failure");
      expect(issueReads).not.toHaveBeenCalled();
      expect(commands.settle).not.toHaveBeenCalled();
      expect(useThreadUndoNotice.getState().notice).toBeNull();
    },
  );

  it("does not offer Undo when settle fails after reading an open note", async () => {
    threadShell.issues = [first.link];
    issueReads.mockResolvedValueOnce(detail(open));
    const failure = AsyncResult.failure(Cause.fail(new Error("Could not settle")));
    commands.settle.mockResolvedValueOnce(failure);

    expect(await useThreadActions().settleThread(target)).toBe(failure);
    expect(issueReads).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    expect(commands.setIssueState).not.toHaveBeenCalled();
  });
});

describe("archive and delete Undo expiry", () => {
  const otherThread = { environmentId: target.environmentId, threadId: ThreadId.make("other") };
  const otherEnvironment = {
    environmentId: EnvironmentId.make("other-env"),
    threadId: target.threadId,
  };
  const failure = { _tag: "Failure", cause: Cause.fail(new Error("Request failed")) };

  describe.each(["archiveThread", "deleteThread"] as const)("%s", (lifecycle) => {
    it.each([
      ["settleThread", "unsettle"],
      ["snoozeThread", "unsnooze"],
      ["unpinThread", "pin"],
    ] as const)(
      "expires an earlier %s Undo for that thread only, across hook instances",
      async (handler, inverse) => {
        const sidebar = useThreadActions();
        const header = useThreadActions();
        for (const ref of [otherThread, otherEnvironment, target]) {
          await (handler === "snoozeThread"
            ? sidebar.snoozeThread(ref, "2099-01-01T09:00:00.000Z")
            : sidebar[handler](ref));
        }
        const staleUndo = currentUndo();
        await header[lifecycle](target);
        await staleUndo();
        expect(commands[inverse]).toHaveBeenCalledTimes(2);
        expect(commands[inverse]).not.toHaveBeenCalledWith(
          expect.objectContaining({
            environmentId: target.environmentId,
            input: expect.objectContaining({ threadId: target.threadId }),
          }),
        );
      },
    );

    it("keeps the earlier Undo when the request fails", async () => {
      const actions = useThreadActions();
      await actions.settleThread(target);
      commands[lifecycle === "archiveThread" ? "archive" : "delete"].mockResolvedValue(failure);
      await actions[lifecycle](target);
      expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Settled" });
      await currentUndo()();
      expect(commands.unsettle).toHaveBeenCalledOnce();
    });
  });

  it.each([true, false])(
    "expires the Archived Undo when deleting with shell loaded: %s",
    async (loaded) => {
      const actions = useThreadActions();
      await actions.archiveThread(target);
      const staleUndo = currentUndo();
      shellLoaded.current = loaded;
      await actions.deleteThread(target);
      expect(useThreadUndoNotice.getState().notice).toBeNull();
      await staleUndo();
      expect(commands.unarchive).not.toHaveBeenCalled();
    },
  );
});
