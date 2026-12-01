import type { EnvironmentThreadFolder } from "@t3tools/client-runtime/state/thread-folders";
import { makeRawThreadShell, makeThreadShellFixture } from "../../test-fixtures";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  ThreadFolderId,
  type ThreadFolderMutation,
  type ThreadTitleRegenerationOutcome,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  connectedEnvironmentIds: [] as EnvironmentId[],
  pendingOrder: null as object | null,
  dropBusy: false,
  holdingRows: false,
  failedAction: null as string | null,
  titleOutcome: null as ThreadTitleRegenerationOutcome | null,
  archivedRefreshes: [] as string[],
  onArchivedRefresh: undefined as (() => void) | undefined,
  scopes: new Map<string, Set<string>>(),
  shells: [] as EnvironmentThreadShell[],
  folders: [] as EnvironmentThreadFolder[],
  familyThreads: [] as ReturnType<typeof makeRawThreadShell>[],
  familyReads: [] as string[],
  folderRequests: [] as { environmentId: string; input: ThreadFolderMutation }[],
  requests: [] as {
    action: string;
    environmentId: string;
    input: { threadId: string; orderKey?: string; snoozedUntil?: string; reason?: string };
  }[],
  dialogs: [] as { onConfirm: () => void }[],
  alerts: [] as {
    title: string;
    buttons?: { text: string; onPress?: () => void }[];
  }[],
  afterRequest: undefined as (() => void) | undefined,
  heldActions: new Map<string, Promise<void>>(),
}));

vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { threadFamily: (value: unknown) => value },
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  executeAtomQuery: async (_registry: unknown, target: { input: { threadId: string } }) => {
    state.familyReads.push(target.input.threadId);
    return { _tag: "Success", value: { threads: state.familyThreads } };
  },
}));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("../../lib/useStableCallback", () => ({
  useStableCallback: (callback: unknown) => callback,
}));
vi.mock("react-native", () => ({
  Alert: {
    alert: (title: string, _message: string, buttons?: { text: string; onPress?: () => void }[]) =>
      state.alerts.push({ title, buttons }),
  },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
vi.mock("expo-haptics", () => ({
  impactAsync: async () => {},
  ImpactFeedbackStyle: { Light: "light" },
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string, _message: string, buttons?: { text: string; onPress?: () => void }[]) =>
    state.alerts.push({ title, buttons }),
  confirm: (dialog: { onConfirm: () => void }) => state.dialogs.push(dialog),
}));
vi.mock("../archive/useArchivedThreadSnapshots", () => ({
  refreshArchivedThreadsForEnvironment: (environmentId: string) => {
    state.archivedRefreshes.push(environmentId);
    state.onArchivedRefresh?.();
  },
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) === true,
  readEnvironmentScopeDenied: (environmentId: string, scope: string) =>
    state.scopes.get(environmentId)?.has(scope) !== true,
}));
vi.mock("../../state/presentation", () => ({
  connectedEnvironmentIdsAtom: "connected-environments",
}));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: "server-configs",
  serverEnvironment: {
    mutateThreadFolders: async (request: {
      environmentId: string;
      input: ThreadFolderMutation;
    }) => {
      state.folderRequests.push(request);
      return AsyncResult.success(undefined);
    },
  },
  threadFoldersAtom: "thread-folders",
}));
vi.mock("../../state/atom-registry", async () => {
  const registry = (await import("effect/reactivity")).AtomRegistry.make();
  const stub = {
    set: (_atom: string, value: boolean) => {
      state.dropBusy = value;
    },
    get: (atom: string) =>
      atom === "thread-folders"
        ? state.folders
        : atom === "connected-environments"
          ? state.connectedEnvironmentIds
          : atom === "thread-drop-busy"
            ? state.dropBusy
            : atom === "steady-shells-holding"
              ? state.holdingRows
              : atom === "thread-shells"
                ? state.shells
                : atom === "queued-thread-keys" || atom === "pending-sync"
                  ? new Set<string>()
                  : new Map(
                      [...state.scopes.keys()].map((environmentId) => [
                        environmentId,
                        {
                          environment: {
                            capabilities: {
                              threadFolders: true,
                              threadSettlement: true,
                              threadSnooze: true,
                              threadPinning: true,
                              threadPinReorder: true,
                              threadTitleRegeneration: true,
                            },
                          },
                        },
                      ]),
                    ),
  };
  // Real atoms such as composerDraftsAtom go to a real registry; strings are stubbed state.
  return {
    appAtomRegistry: {
      get: (atom: unknown) =>
        typeof atom === "string"
          ? stub.get(atom)
          : registry.get(atom as Parameters<typeof registry.get>[0]),
      set: (atom: unknown, value: unknown) =>
        typeof atom === "string"
          ? stub.set(atom, value as boolean)
          : registry.set(atom as Parameters<typeof registry.set>[0], value),
    },
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));
vi.mock("../../state/use-thread-outbox", () => ({ queuedThreadKeysAtom: "queued-thread-keys" }));
vi.mock("../../state/thread-order", () => ({
  threadDropBusyAtom: "thread-drop-busy",
  getPendingThreadOrder: () => state.pendingOrder,
  beginPendingThreadOrder: () => {
    state.pendingOrder = {};
    return {
      isPending: () => state.pendingOrder !== null,
      complete: () => {
        state.pendingOrder = null;
      },
      cancel: () => {
        state.pendingOrder = null;
      },
    };
  },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellsAtom: "thread-shells" },
  steadyNavigationThreadShellsAtom: "thread-shells",
  steadyShellsHoldingAtom: "steady-shells-holding",
  threadEnvironment: {
    pendingSyncAtom: () => "pending-sync",
    ...Object.fromEntries(
      [
        "archive",
        "unarchive",
        "delete",
        "settle",
        "unsettle",
        "snooze",
        "unsnooze",
        "pin",
        "unpin",
        "reorderPin",
        "reorderActive",
        "updateMetadata",
        "regenerateTitle",
      ].map((action) => [
        action,
        async (request: {
          environmentId: string;
          input: { threadId: string; orderKey?: string };
        }) => {
          state.requests.push({ action, ...request });
          await state.heldActions.get(action);
          if (!state.scopes.get(request.environmentId)?.has(AuthOrchestrationOperateScope)) {
            return AsyncResult.failure(Cause.fail(new Error("Thread operation denied")));
          }
          if (action === state.failedAction)
            return AsyncResult.failure(Cause.fail(new Error("Server rejected action")));
          state.afterRequest?.();
          return AsyncResult.success(action === "regenerateTitle" ? state.titleOutcome : undefined);
        },
      ]),
    ),
  },
}));

import { appAtomRegistry } from "../../state/atom-registry";
import { composerDraftsAtom } from "../../state/use-composer-drafts";
import { dismissThreadUndoNotice, readThreadUndoNotice } from "./thread-undo-notice";
import { useThreadListActions } from "./useThreadListActions";

const primaryEnvironmentId = EnvironmentId.make("primary");
const otherEnvironmentId = EnvironmentId.make("other");

function makeThread(input: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  return makeThreadShellFixture({
    id: ThreadId.make("thread"),
    title: "Thread",
    environmentId: primaryEnvironmentId,
    projectId: ProjectId.make("project"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
    ...input,
  });
}

const mutationCases = [
  ["archiveThread", "archive"],
  ["settleThread", "settle"],
  ["unsettleThread", "unsettle"],
  ["snoozeThread", "snooze"],
  ["unsnoozeThread", "unsnooze"],
  ["pinThread", "pin"],
  ["unpinThread", "unpin"],
  ["regenerateThreadTitle", "regenerateTitle"],
] as const;

beforeEach(() => {
  state.connectedEnvironmentIds = [primaryEnvironmentId, otherEnvironmentId];
  state.failedAction = null;
  state.titleOutcome = null;
  state.archivedRefreshes = [];
  state.onArchivedRefresh = undefined;
  state.pendingOrder = null;
  state.dropBusy = false;
  state.holdingRows = false;
  state.scopes = new Map([
    [primaryEnvironmentId, new Set([AuthOrchestrationOperateScope])],
    [otherEnvironmentId, new Set<string>()],
  ]);
  state.requests = [];
  state.shells = [];
  state.folders = [];
  state.familyThreads = [];
  state.familyReads = [];
  state.folderRequests = [];
  state.dialogs = [];
  state.alerts = [];
  state.afterRequest = undefined;
  state.heldActions = new Map();
});

afterEach(() => {
  dismissThreadUndoNotice();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("reports a failed title generation as unsuccessful and allows another request", async () => {
  const actions = useThreadListActions();
  const thread = makeThread();
  state.titleOutcome = { status: "failed", message: "Model unavailable" };
  expect(await actions.regenerateThreadTitle(thread)).toBe(false);

  state.titleOutcome = { status: "renamed" };
  expect(await actions.regenerateThreadTitle(thread)).toBe(true);
});

describe("thread list operation permissions", () => {
  it.each(mutationCases)(
    "%s rejects a retained callback after its environment loses permission",
    async (handler) => {
      const actions = useThreadListActions();
      state.scopes.get(primaryEnvironmentId)!.clear();

      await actions[handler](makeThread(), "2099-01-01T00:00:00.000Z");

      expect(state.requests).toEqual([]);
    },
  );

  it.each(mutationCases)("%s requires the target environment's permission", async (handler) => {
    await useThreadListActions()[handler](
      makeThread({ environmentId: otherEnvironmentId }),
      "2099-01-01T00:00:00.000Z",
    );

    expect(state.requests).toEqual([]);
  });

  it("rechecks permission after a retained delete confirmation, then clears the draft", async () => {
    const draft = { text: "unsent", attachments: [] };
    appAtomRegistry.set(composerDraftsAtom, { "primary:thread": draft, "primary:other": draft });
    useThreadListActions().confirmDeleteThread(makeThread());
    const confirm = state.dialogs[0]?.onConfirm;
    expect(confirm).toBeTypeOf("function");
    state.scopes.get(primaryEnvironmentId)!.clear();

    await confirm!();

    expect(state.requests).toEqual([]);
    expect(Object.keys(appAtomRegistry.get(composerDraftsAtom))).toContain("primary:thread");

    state.scopes.get(primaryEnvironmentId)!.add(AuthOrchestrationOperateScope);
    const deleted = new Promise<void>((resolve) => (state.onArchivedRefresh = resolve));
    confirm!();
    await deleted;

    expect(state.requests).toEqual([expect.objectContaining({ action: "delete" })]);
    expect(Object.keys(appAtomRegistry.get(composerDraftsAtom))).toEqual(["primary:other"]);
  });
});

describe("pinned thread operation permissions", () => {
  it("checks every materialization target before writing any keys", async () => {
    const moved = makeThread({ pinnedAt: "2026-09-02T00:00:00.000Z" });
    state.shells = [
      moved,
      makeThread({
        id: ThreadId.make("other-thread"),
        environmentId: otherEnvironmentId,
        pinnedAt: "2026-09-02T00:00:00.000Z",
        createdAt: "2026-09-02T00:00:00.000Z",
      }),
    ];

    expect(await useThreadListActions().moveThread(moved, "up")).toBe(false);
    expect(state.requests).toEqual([]);
  });

  it("moves a keyed thread past a read-only neighbor without writing that neighbor", async () => {
    const moved = makeThread({ pinnedAt: "2026-09-02T00:00:00.000Z", pinOrderKey: "m" });
    state.shells = [
      moved,
      makeThread({
        id: ThreadId.make("other-thread"),
        environmentId: otherEnvironmentId,
        pinnedAt: "2026-09-02T00:00:00.000Z",
        pinOrderKey: "g",
      }),
    ];

    // Rows that wait to show can hold order keys the server has replaced.
    state.holdingRows = true;
    expect(await useThreadListActions().moveThread(moved, "up")).toBe(false);
    expect(state.requests).toEqual([]);
    state.holdingRows = false;

    expect(await useThreadListActions().moveThread(moved, "up")).toBe(true);
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "reorderPin", environmentId: primaryEnvironmentId }),
    ]);
  });

  it("rechecks permission between materialization writes", async () => {
    const moved = makeThread({ pinnedAt: "2026-09-02T00:00:00.000Z" });
    state.shells = [
      moved,
      makeThread({
        id: ThreadId.make("other-thread"),
        pinnedAt: "2026-09-02T00:00:00.000Z",
        createdAt: "2026-09-02T00:00:00.000Z",
      }),
    ];
    state.afterRequest = () => state.scopes.get(primaryEnvironmentId)!.clear();

    expect(await useThreadListActions().moveThread(moved, "up")).toBe(false);
    expect(state.requests).toHaveLength(1);
  });
});

describe("thread reorder connection availability", () => {
  const offlineNeighborCase = (pinnedAt: string | null) => {
    const moved = makeThread({ pinnedAt });
    state.shells = [
      moved,
      makeThread({
        id: ThreadId.make("offline-neighbor"),
        environmentId: otherEnvironmentId,
        createdAt: "2026-09-02T00:00:00.000Z",
        pinnedAt,
      }),
    ];
    state.scopes.get(otherEnvironmentId)?.add(AuthOrchestrationOperateScope);
    state.connectedEnvironmentIds = [primaryEnvironmentId];
    return moved;
  };

  it("rejects pinned materialization involving a cached capable offline neighbor", async () => {
    const moved = offlineNeighborCase("2026-09-02T00:00:00.000Z");

    const { moveThread } = useThreadListActions();
    expect(await moveThread(moved, "up")).toBe(false);
    expect(state.requests).toEqual([]);

    state.connectedEnvironmentIds = [primaryEnvironmentId, otherEnvironmentId];

    expect(await moveThread(moved, "up")).toBe(true);
    expect(state.requests).toHaveLength(2);
    expect(new Set(state.requests.map(({ environmentId }) => environmentId))).toEqual(
      new Set([primaryEnvironmentId, otherEnvironmentId]),
    );
  });

  it("moves an active thread past a cached offline neighbor by writing only itself", async () => {
    const moved = offlineNeighborCase(null);

    expect(await useThreadListActions().moveThread(moved, "up")).toBe(true);
    expect(state.requests).toEqual([
      expect.objectContaining({ action: "reorderActive", environmentId: primaryEnvironmentId }),
    ]);
  });

  it.each(["active", "pinned"] as const)(
    "uses the latest connection state in a retained %s move callback",
    async (section) => {
      const moved = makeThread({
        pinnedAt: section === "pinned" ? "2026-09-02T00:00:00.000Z" : null,
        pinOrderKey: section === "pinned" ? "m" : null,
        activeOrderKey: section === "active" ? "m" : null,
      });
      state.shells = [
        moved,
        makeThread({
          id: ThreadId.make("offline-neighbor"),
          environmentId: otherEnvironmentId,
          pinnedAt: moved.pinnedAt,
          pinOrderKey: section === "pinned" ? "g" : null,
          activeOrderKey: section === "active" ? "g" : null,
        }),
      ];
      const { moveThread } = useThreadListActions();
      state.connectedEnvironmentIds = [];

      expect(await moveThread(moved, "up")).toBe(false);
      expect(state.requests).toEqual([]);

      state.connectedEnvironmentIds = [primaryEnvironmentId];

      expect(await moveThread(moved, "up")).toBe(true);
      expect(state.requests).toEqual([
        expect.objectContaining({
          action: section === "pinned" ? "reorderPin" : "reorderActive",
          environmentId: primaryEnvironmentId,
        }),
      ]);
    },
  );
});

describe("thread action undo", () => {
  it.each([
    ["settleThread", "settle", "Settled", "unsettle"],
    ["snoozeThread", "snooze", "Snoozed", "unsnooze"],
  ] as const)(
    "%s keeps the successful request's undo when a duplicate is rejected",
    async (handler, action, notice, inverse) => {
      const actions = useThreadListActions();
      const thread = makeThread();
      const first = actions[handler](thread, "2099-01-01T09:00:00.000Z");

      expect(await actions[handler](thread, "2099-01-01T09:00:00.000Z")).toBe(false);
      expect(await first).toBe(true);
      expect(state.requests.map(({ action }) => action)).toEqual([action]);
      expect(readThreadUndoNotice()?.action).toBe(notice);
      await readThreadUndoNotice()!.undo();
      expect(state.requests.map(({ action }) => action)).toEqual([action, inverse]);
    },
  );

  it("keeps the latest unpin undo after concurrent unpin requests", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    expect(await Promise.all([actions.unpinThread(thread), actions.unpinThread(thread)])).toEqual([
      true,
      true,
    ]);
    expect(readThreadUndoNotice()?.action).toBe("Unpinned");
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin", "unpin", "pin"]);
  });

  it("rejects a concurrent archive request without sending another mutation", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    const first = actions.archiveThread(thread);
    expect(await actions.archiveThread(thread)).toBe(false);
    expect(await first).toBe(true);
    expect(state.requests.map(({ action }) => action)).toEqual(["archive"]);
    expect(state.archivedRefreshes).toEqual([primaryEnvironmentId]);
  });

  it("sends a different action while one is pending for the same thread", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    const settleResponse = Promise.withResolvers<void>();
    state.heldActions.set("settle", settleResponse.promise);

    const pending = [
      actions.settleThread(thread),
      actions.unsettleThread(thread),
      actions.settleThread(thread),
    ];
    settleResponse.resolve();

    expect(await Promise.all(pending)).toEqual([true, true, true]);
    expect(state.requests.map(({ action }) => action)).toEqual(["settle", "unsettle", "settle"]);
  });

  it("restores pin placement and snooze after settling, only once", async () => {
    const thread = makeThread({
      pinnedAt: "2026-09-02T00:00:00.000Z",
      pinOrderKey: "m",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });
    expect(await useThreadListActions().settleThread(thread)).toBe(true);
    const undo = readThreadUndoNotice()!.undo;
    expect(readThreadUndoNotice()?.action).toBe("Settled");
    await undo();
    await undo();
    expect(state.requests.map(({ action }) => action)).toEqual([
      "settle",
      "unsettle",
      "pin",
      "snooze",
    ]);
    expect(state.requests[2]?.input).toEqual({ threadId: thread.id, orderKey: "m" });
    expect(state.requests[3]?.input).toEqual({
      threadId: thread.id,
      snoozedUntil: thread.snoozedUntil,
    });
    expect(readThreadUndoNotice()).toBeNull();
  });

  // regression: #21401 restore archive and thread action undo
  it("wakes a snoozed thread through the undo action", async () => {
    const thread = makeThread();
    await useThreadListActions().snoozeThread(thread, "2099-01-01T09:00:00.000Z");
    expect(readThreadUndoNotice()?.action).toBe("Snoozed");
    await readThreadUndoNotice()!.undo();
    expect(state.requests.at(-1)).toMatchObject({
      action: "unsnooze",
      environmentId: thread.environmentId,
      input: { threadId: thread.id, reason: "user" },
    });
  });

  it.each([null, "2099-01-01T09:00:00.000Z", "2000-01-01T09:00:00.000Z"])(
    "restores an unpinned thread's previous position and unexpired snooze (%s)",
    async (snoozedUntil) => {
      const thread = makeThread({
        pinnedAt: "2026-09-02T00:00:00.000Z",
        pinOrderKey: "m",
        snoozedUntil,
      });
      await useThreadListActions().unpinThread(thread);
      expect(readThreadUndoNotice()?.action).toBe("Unpinned");
      await readThreadUndoNotice()!.undo();
      // 2099 is the unexpired case; 2000 has long passed.
      const restoresSnooze = snoozedUntil === "2099-01-01T09:00:00.000Z";
      expect(state.requests.map(({ action }) => action)).toEqual(
        restoresSnooze ? ["unpin", "pin", "snooze"] : ["unpin", "pin"],
      );
      expect(state.requests[1]).toMatchObject({
        action: "pin",
        input: { threadId: thread.id, orderKey: "m" },
      });
      if (restoresSnooze) {
        expect(state.requests[2]).toMatchObject({
          action: "snooze",
          environmentId: thread.environmentId,
          input: { threadId: thread.id, snoozedUntil },
        });
      }
    },
  );

  it.each(["settleThread", "unpinThread"] as const)(
    "%s plans its undo from the live row when the list holds an older one",
    async (handler) => {
      const held = makeThread({ pinnedAt: "2026-09-02T00:00:00.000Z", pinOrderKey: "m" });
      const live = makeThread({
        pinnedAt: "2026-09-02T00:00:00.000Z",
        pinOrderKey: "t",
        snoozedUntil: "2099-01-01T09:00:00.000Z",
      });
      state.shells = [live];
      await useThreadListActions()[handler](held);
      await readThreadUndoNotice()!.undo();
      expect(state.requests.slice(-2)).toMatchObject([
        { action: "pin", input: { threadId: live.id, orderKey: "t" } },
        { action: "snooze", input: { threadId: live.id, snoozedUntil: live.snoozedUntil } },
      ]);
    },
  );

  // regression: #21401 restore archive and thread action undo
  it("does not restore snooze if undoing an unpin fails", async () => {
    const thread = makeThread({
      pinnedAt: "2026-09-02T00:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });
    await useThreadListActions().unpinThread(thread);
    state.failedAction = "pin";
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin", "pin"]);
  });

  it("invalidates a retained undo when another hook pins the thread", async () => {
    const thread = makeThread();
    await useThreadListActions().unpinThread(thread);
    const undo = readThreadUndoNotice()!.undo;
    await useThreadListActions().pinThread(thread);
    await undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin", "pin"]);
    expect(readThreadUndoNotice()).toBeNull();
  });

  // regression: #21401 restore archive and thread action undo
  it("does not offer undo for a failed action", async () => {
    state.failedAction = "settle";
    expect(await useThreadListActions().settleThread(makeThread())).toBe(false);
    expect(readThreadUndoNotice()).toBeNull();
  });

  it("stops restoring after a failed inverse command", async () => {
    const thread = makeThread({
      pinnedAt: "2026-09-02T00:00:00.000Z",
      snoozedUntil: "2099-01-01T09:00:00.000Z",
    });
    await useThreadListActions().settleThread(thread);
    state.failedAction = "unsettle";
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["settle", "unsettle"]);
    expect(state.alerts.at(-1)?.title).toBe("Could not un-settle thread");
  });

  it("rechecks the destination permission before undoing", async () => {
    await useThreadListActions().unpinThread(makeThread());
    state.scopes.get(primaryEnvironmentId)!.clear();
    await readThreadUndoNotice()!.undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin"]);
  });

  // regression: #21401 restore archive and thread action undo
  it("expires undo after five seconds", async () => {
    vi.useFakeTimers();
    await useThreadListActions().unpinThread(makeThread());
    const undo = readThreadUndoNotice()!.undo;
    vi.advanceTimersByTime(5_000);
    expect(readThreadUndoNotice()).toBeNull();
    await undo();
    expect(state.requests.map(({ action }) => action)).toEqual(["unpin"]);
  });

  it("keeps the earlier Undo until archiving succeeds", async () => {
    const actions = useThreadListActions();
    const thread = makeThread();
    await actions.settleThread(thread);
    state.failedAction = "archive";
    expect(await actions.archiveThread(thread)).toBe(false);
    expect(readThreadUndoNotice()?.action).toBe("Settled");

    state.failedAction = null;
    expect(await actions.archiveThread(thread)).toBe(true);
    expect(readThreadUndoNotice()).toBeNull();
  });
});

describe("thread archive guard", () => {
  it("keeps active provider runs out of the archive", async () => {
    const thread = makeThread({
      runtime: {
        status: "running",
        activeRunId: RunId.make("active-run"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-09-02T00:00:00.000Z",
      },
    });
    expect(await useThreadListActions().archiveThread(thread)).toBe(false);
    expect(state.requests).toEqual([]);
    expect(state.archivedRefreshes).toEqual([]);
    expect(state.alerts.at(-1)?.title).toBe("Could not archive thread");

    // A list can hold a row from before the run started.
    state.shells = [thread];
    expect(await useThreadListActions().archiveThread(makeThread())).toBe(false);
    expect(state.requests).toEqual([]);
  });
});

describe("folder actions", () => {
  it("unsettles unloaded folder members while leaving active and unrelated threads alone", async () => {
    const loaded = makeThread({ id: ThreadId.make("loaded"), settledOverride: "settled" });
    const old = makeRawThreadShell({ id: ThreadId.make("old"), settledOverride: "settled" });
    const active = makeRawThreadShell({ id: ThreadId.make("active"), settledOverride: "active" });
    state.shells = [loaded];
    state.familyThreads = [
      old,
      active,
      makeRawThreadShell({ id: ThreadId.make("unrelated"), settledOverride: "settled" }),
    ];
    const folder: EnvironmentThreadFolder = {
      environmentId: primaryEnvironmentId,
      id: ThreadFolderId.make("f"),
      name: "Work",
      icon: null,
      rule: null,
      autoFile: false,
      ruleSetAt: null,
      workspaceRoot: null,
      pinnedAt: null,
      parentFolderId: null,
      createdAt: loaded.createdAt,
      updatedAt: loaded.updatedAt,
      threadIds: [loaded.id, old.id, active.id, ThreadId.make("archived")],
    };
    expect(await useThreadListActions().parkFolder(folder, "unsettle")).toBe(true);
    expect(state.requests.map(({ action, input }) => [action, input.threadId])).toEqual([
      ["unsettle", loaded.id],
      ["unsettle", old.id],
    ]);
    expect(state.familyReads).toEqual([old.id, "archived"]);

    state.requests = [];
    await useThreadListActions().deleteFolder(folder, true);
    await state.dialogs.at(-1)!.onConfirm();
    await vi.waitFor(() => expect(state.folderRequests).toHaveLength(1));
    expect(state.requests.map(({ action, input }) => [action, input.threadId])).toEqual([
      ["delete", loaded.id],
      ["delete", old.id],
      ["delete", active.id],
    ]);
  });

  it("reorders only within the folder's environment and rejects moves at the ends", async () => {
    const folder: EnvironmentThreadFolder = {
      environmentId: primaryEnvironmentId,
      id: ThreadFolderId.make("first"),
      name: "First",
      icon: null,
      threadIds: [],
      rule: { titleKeywords: ["test"] },
      autoFile: false,
      ruleSetAt: null,
      workspaceRoot: null,
      pinnedAt: null,
      parentFolderId: null,
      createdAt: "2026-09-02T00:00:00.000Z",
      updatedAt: "2026-09-02T00:00:00.000Z",
    };
    const second = { ...folder, id: ThreadFolderId.make("second") };
    const third = { ...folder, id: ThreadFolderId.make("third") };
    state.folders = [folder, { ...folder, environmentId: otherEnvironmentId }, second, third];
    const actions = useThreadListActions();
    const shown = [folder, second, third];
    expect(await actions.moveFolder(folder, "up", shown)).toBe(false);
    expect(await actions.moveFolder(third, "down", shown)).toBe(false);
    expect(await actions.moveFolder(second, "up", shown)).toBe(true);
    expect(await actions.moveFolder(folder, "down", shown)).toBe(true);
    expect(await actions.moveFolder(second, "down", shown)).toBe(true);
    expect(state.folderRequests).toEqual([
      {
        environmentId: primaryEnvironmentId,
        input: { type: "folder.reorder", folderId: second.id, beforeFolderId: folder.id },
      },
      {
        environmentId: primaryEnvironmentId,
        input: { type: "folder.reorder", folderId: folder.id, beforeFolderId: third.id },
      },
      {
        environmentId: primaryEnvironmentId,
        input: { type: "folder.reorder", folderId: second.id, beforeFolderId: null },
      },
    ]);
    expect(await actions.setFolderCollect(folder, { by: "topic" })).toBe(true);
    expect(state.folderRequests.at(-1)?.input).toEqual({
      type: "folder.update",
      folderId: folder.id,
      rule: { smart: true },
      autoFile: true,
    });
    state.scopes.get(primaryEnvironmentId)!.clear();
    expect(await actions.moveFolder(second, "up", shown)).toBe(false);
    expect(await actions.setFolderCollect(folder, { by: "topic" })).toBe(false);
    expect(state.folderRequests).toHaveLength(4);
  });
});
