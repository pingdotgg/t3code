import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { OlderSettledShelfEnvironment } from "@t3tools/client-runtime/state/threads";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { EnvironmentId, ProjectId, ThreadId, type ServerConfig } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { offlineEnvironmentIdsAtom } from "../../state/presentation";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { createThreadListEnvironmentsAtom } from "../../state/thread-list-environments";
import { olderSettledThreads } from "../../state/threads";
import { makeRawThreadShell } from "../../test-fixtures";
import { useThreadRowProviderInstanceResolver } from "./thread-provider-instance";
import { buildThreadListV2ListItems, threadListV2ListItemsAreEqual } from "./threadListV2";
import { isSimpleActiveInsertion } from "./thread-list-scroll-anchor";
import { useThreadListV2, useThreadListV2SnoozePresets } from "./useThreadListV2";

vi.mock("../../state/threads", () => ({
  olderSettledThreads: { shelfAtom: vi.fn() },
  threadFamilies: { mountRows: () => () => {} },
}));
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return { offlineEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([]) };
});
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: undefined }));

it("reuses a large thread list across tab renders and updates when its inputs change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const shelfAtom = Atom.make<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>(new Map());
  vi.mocked(olderSettledThreads.shelfAtom).mockReturnValue(shelfAtom);
  const offlineIds = offlineEnvironmentIdsAtom as Atom.Writable<ReadonlyArray<EnvironmentId>>;
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment-1");
  const otherEnvironmentId = EnvironmentId.make("environment-2");
  const threads = Array.from({ length: 1200 }, (_, index) =>
    presentThreadShell(
      index % 2 === 0 ? environmentId : otherEnvironmentId,
      makeRawThreadShell({
        id: ThreadId.make(`thread-${index}`),
        title: `Thread ${index}`,
        settledOverride: index < 150 ? "active" : "settled",
        settledAt: index < 150 ? null : DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      }),
    ),
  );
  const environmentIds = new Set([environmentId, otherEnvironmentId]);
  const input: Parameters<typeof useThreadListV2>[0] = {
    threads,
    pendingTasks: [],
    environmentId: null,
    hideOfflineEnvironments: false,
    projectRefs: null,
    searchQuery: "",
    searchMatches: new Map(),
    settlementEnvironmentIds: environmentIds,
    snoozeEnvironmentIds: environmentIds,
    pinReorderEnvironmentIds: environmentIds,
    activeReorderEnvironmentIds: environmentIds,
    queuedThreadKeys: new Set(),
    settledLimit: 10,
    now: "2026-01-02T00:00:00.000Z",
    pendingOrder: null,
    shelfPreferencesLoaded: true,
    workingShelfEnabled: true,
    workingShelfExpanded: false,
    snoozedShelfExpanded: false,
    settledShelfExpanded: true,
    selectedThreadKey: null,
  };
  const seen: Array<ReturnType<typeof useThreadListV2>> = [];
  function Probe(props: { input: typeof input; tab: string }) {
    return (
      <RegistryContext value={registry}>
        <ListProbe {...props} />
      </RegistryContext>
    );
  }
  function ListProbe(props: { input: typeof input; tab: string }) {
    const result = useThreadListV2(props.input);
    useLayoutEffect(() => {
      seen.push(result);
    });
    return <div>{props.tab}</div>;
  }

  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () => root.render(<Probe input={{ ...input }} tab="chats" />));
  const initial = seen.at(-1)!;
  expect(initial.layout.items).toHaveLength(160);
  expect(initial.layout.settledCount).toBe(1050);

  for (const tab of ["pullRequests", "chats", "settings", "chats"]) {
    await act(async () => root.render(<Probe input={{ ...input }} tab={tab} />));
    expect(seen.at(-1)!.olderSettledShelf.isListed).toBe(initial.olderSettledShelf.isListed);
    expect(seen.at(-1)!.olderSettledShelf.unloadedCount).toBe(
      initial.olderSettledShelf.unloadedCount,
    );
    expect(seen.at(-1)!.layout).toBe(initial.layout);
    expect(seen.at(-1)!.items).toBe(initial.items);
  }

  const nextMinute = { ...input, now: "2026-01-02T00:01:00.000Z" };
  await act(async () => root.render(<Probe input={nextMinute} tab="chats" />));
  expect(seen.at(-1)!.layout).toBe(initial.layout);
  expect(seen.at(-1)!.items).not.toBe(initial.items);
  expect(seen.at(-1)!.items.find((item) => item.type === "v2-thread")).toMatchObject({
    snoozePresetMinute: nextMinute.now,
  });

  await act(async () => root.render(<Probe input={{ ...input, environmentId }} tab="chats" />));
  expect(seen.at(-1)!.layout.items).toHaveLength(85);
  expect(seen.at(-1)!.layout.settledCount).toBe(525);
  expect(
    seen.at(-1)!.layout.items.every((item) => item.thread.environmentId === environmentId),
  ).toBe(true);

  await act(async () => registry.set(offlineIds, [otherEnvironmentId]));
  const pendingTasks: ReadonlyArray<PendingNewTask> = [environmentId, otherEnvironmentId].map(
    (id) => ({
      kind: "draft",
      key: `draft-${id}`,
      environmentId: id,
      projectId: ProjectId.make("project-test"),
      projectTitle: undefined,
      projectCwd: undefined,
      title: "Unsent draft",
      createdAt: input.now,
      draftKey: `draft-${id}`,
      draft: { text: "Unsent draft", attachments: [] },
    }),
  );
  const hiddenInput = { ...input, pendingTasks, hideOfflineEnvironments: true };
  await act(async () => root.render(<Probe input={hiddenInput} tab="chats" />));
  expect(seen.at(-1)!.layout.items).toHaveLength(85);
  expect(seen.at(-1)!.layout.settledCount).toBe(525);
  expect(
    seen
      .at(-1)!
      .items.filter((item) => item.type === "v2-pending")
      .map((item) => item.pendingTask.environmentId),
  ).toEqual([environmentId]);
  expect(
    seen.at(-1)!.layout.items.every((item) => item.thread.environmentId === environmentId),
  ).toBe(true);
  expect(
    vi
      .mocked(olderSettledThreads.shelfAtom)
      .mock.lastCall?.[0].map(({ scope }) => scope.environmentId),
  ).toEqual([environmentId]);
  await act(async () => root.render(<Probe input={input} tab="chats" />));
  expect(seen.at(-1)!.layout.items).toHaveLength(160);
  await act(async () => root.render(<Probe input={hiddenInput} tab="chats" />));
  await act(async () => registry.set(offlineIds, []));
  expect(seen.at(-1)!.layout.items).toHaveLength(160);

  const queuedThreadKeys = new Set([`${environmentId}:thread-150`]);
  await act(async () => root.render(<Probe input={{ ...input, queuedThreadKeys }} tab="chats" />));
  const queued = seen.at(-1)!;
  expect(queued.layout.items).toHaveLength(161);
  expect(queued.layout.settledCount).toBe(1049);
  expect(
    queued.items.find((item) => item.type === "v2-thread" && item.item.thread.id === "thread-150"),
  ).toMatchObject({ hasQueuedMessages: true, item: { variant: "card" } });

  await act(async () => root.render(<Probe input={{ ...input, settledLimit: 35 }} tab="chats" />));
  expect(seen.at(-1)!.layout.items).toHaveLength(185);

  const updatedThreads = threads.map((thread) =>
    thread.id === "thread-0" ? { ...thread, title: "Updated title" } : thread,
  );
  await act(async () =>
    root.render(<Probe input={{ ...input, threads: updatedThreads }} tab="chats" />),
  );
  expect(
    seen.at(-1)!.layout.items.find((item) => item.thread.id === "thread-0")?.thread.title,
  ).toBe("Updated title");

  await act(async () =>
    root.render(
      <Probe
        input={{ ...input, threads: updatedThreads, searchQuery: "Updated title" }}
        tab="chats"
      />,
    ),
  );
  expect(seen.at(-1)!.layout.items.map((item) => item.thread.title)).toEqual(["Updated title"]);
  const search = seen.at(-1)!;
  await act(async () =>
    root.render(
      <Probe
        input={{ ...nextMinute, threads: updatedThreads, searchQuery: "Updated title" }}
        tab="chats"
      />,
    ),
  );
  expect(seen.at(-1)!.layout).not.toBe(search.layout);
  expect(seen.at(-1)!.layout.items.map((item) => item.thread.title)).toEqual(["Updated title"]);

  const clockThreads = threads.map((thread) =>
    thread.id === "thread-0" ? { ...thread, snoozedUntil: "2026-01-02T00:00:30.000Z" } : thread,
  );
  const clockInput = { ...input, threads: clockThreads, snoozedShelfExpanded: true };
  await act(async () => root.render(<Probe input={clockInput} tab="chats" />));
  const beforeClock = seen.at(-1)!;
  expect(beforeClock.layout.snoozedCount).toBe(1);
  expect(beforeClock.layout.items.find((item) => item.thread.id === "thread-0")?.snoozed).toBe(
    true,
  );
  await act(async () => root.render(<Probe input={clockInput} tab="settings" />));
  expect(seen.at(-1)!.items).toBe(beforeClock.items);

  await act(async () =>
    root.render(<Probe input={{ ...clockInput, now: "2026-01-02T00:00:10.000Z" }} tab="chats" />),
  );
  expect(seen.at(-1)!.layout).toBe(beforeClock.layout);
  expect(seen.at(-1)!.layout.snoozedCount).toBe(1);

  await act(async () =>
    root.render(<Probe input={{ ...clockInput, now: "2026-01-02T00:01:00.000Z" }} tab="chats" />),
  );
  const afterClock = seen.at(-1)!;
  expect(afterClock.items).not.toBe(beforeClock.items);
  expect(afterClock.layout.snoozedCount).toBe(0);
  expect(afterClock.layout.items.find((item) => item.thread.id === "thread-0")?.snoozed).toBe(
    false,
  );
  await act(async () =>
    root.render(<Probe input={{ ...clockInput, now: "2026-01-02T00:02:00.000Z" }} tab="chats" />),
  );
  expect(seen.at(-1)!.layout).toBe(afterClock.layout);
  expect(seen.at(-1)!.items).not.toBe(afterClock.items);

  await act(async () =>
    root.render(<Probe input={{ ...clockInput, now: "2026-01-02T00:00:20.000Z" }} tab="chats" />),
  );
  expect(seen.at(-1)!.layout.snoozedCount).toBe(1);
  expect(seen.at(-1)!.layout.items.find((item) => item.thread.id === "thread-0")?.snoozed).toBe(
    true,
  );
  await act(async () => root.render(<Probe input={input} tab="chats" />));
  const before = "2026-01-01T12:00:00.000Z";
  const older = {
    before,
    beforeMs: Date.parse(before),
    counts: new Map([[ProjectId.make("project-test"), 575]]),
  };
  await act(async () => {
    registry.set(
      shelfAtom,
      new Map([
        [
          environmentId,
          {
            older,
            pages: { reads: [], frontier: { settledAt: before }, status: "pending" },
          },
        ],
      ]),
    );
  });
  const loading = seen.at(-1)!;
  expect(loading.layout.settledCount).toBe(1100);
  expect(loading.layout.listedSettledThreads).toHaveLength(0);
  expect(loading.layout.items).toHaveLength(150);
  expect(loading.olderSettledShelf.isListed(threads[150]!)).toBe(false);
  await act(async () => root.render(<Probe input={input} tab="settings" />));
  expect(seen.at(-1)!.items).toBe(loading.items);

  await act(async () => {
    registry.set(
      shelfAtom,
      new Map([
        [
          environmentId,
          {
            older,
            pages: { reads: [], frontier: null, status: "ready" },
          },
        ],
      ]),
    );
  });
  const loaded = seen.at(-1)!;
  expect(loaded.layout.settledCount).toBe(1100);
  expect(loaded.layout.items).toHaveLength(160);
  expect(loaded.olderSettledShelf.isListed(threads[150]!)).toBe(true);
  expect(loaded.items).not.toBe(loading.items);
  await act(async () => registry.set(offlineIds, [environmentId]));
  await act(async () => root.render(<Probe input={hiddenInput} tab="chats" />));
  expect(seen.at(-1)!.layout.settledCount).toBe(525);
  expect(
    seen.at(-1)!.layout.items.every((item) => item.thread.environmentId === otherEnvironmentId),
  ).toBe(true);
  // Explicitly selecting an offline environment keeps its threads listed, so a
  // thread on that environment stays discoverable under its own filter.
  await act(async () =>
    root.render(<Probe input={{ ...hiddenInput, environmentId }} tab="chats" />),
  );
  expect(seen.at(-1)!.layout.items).toHaveLength(85);
  expect(seen.at(-1)!.layout.settledCount).toBe(575);
  expect(
    seen.at(-1)!.layout.items.every((item) => item.thread.environmentId === environmentId),
  ).toBe(true);
  expect(
    seen
      .at(-1)!
      .items.filter((item) => item.type === "v2-pending")
      .map((item) => item.pendingTask.environmentId),
  ).toEqual([environmentId]);
  expect(
    vi
      .mocked(olderSettledThreads.shelfAtom)
      .mock.lastCall?.[0].map(({ scope }) => scope.environmentId),
  ).toEqual([environmentId]);
  // Scoping to a project on the offline environment (without selecting the
  // environment itself) also keeps its threads listed.
  await act(async () =>
    root.render(
      <Probe
        input={{
          ...hiddenInput,
          projectRefs: [{ environmentId, projectId: ProjectId.make("project-test") }],
        }}
        tab="chats"
      />,
    ),
  );
  expect(seen.at(-1)!.layout.items).toHaveLength(85);
  expect(
    seen.at(-1)!.layout.items.every((item) => item.thread.environmentId === environmentId),
  ).toBe(true);
  expect(
    vi
      .mocked(olderSettledThreads.shelfAtom)
      .mock.lastCall?.[0].map(({ scope }) => scope.environmentId),
  ).toContain(environmentId);
  await act(async () => root.render(<Probe input={input} tab="chats" />));
  expect(seen.at(-1)!.layout.settledCount).toBe(1100);

  const parent = presentThreadShell(
    environmentId,
    makeRawThreadShell({
      id: ThreadId.make("parent"),
      projectId: ProjectId.make("parent-project"),
      settledOverride: "settled",
    }),
  );
  const task = presentThreadShell(
    otherEnvironmentId,
    makeRawThreadShell({
      id: ThreadId.make("task"),
      settledOverride: "settled",
      delegatedFrom: { environmentId, threadId: parent.id, title: parent.title },
    }),
  );
  const subagent = {
    ...task,
    id: ThreadId.make("subagent"),
    lineage: {
      parentThreadId: task.id,
      rootThreadId: task.id,
      relationshipToParent: "subagent" as const,
    },
  };
  const archived = { ...task, id: ThreadId.make("archived"), archivedAt: input.now };
  const delegationInput = {
    ...input,
    threads: [parent, task, subagent, archived],
    hideOfflineEnvironments: true,
    settledShelfExpanded: false,
    selectedThreadKey: `${otherEnvironmentId}:${subagent.id}`,
  };
  await act(async () => registry.set(offlineIds, []));
  await act(async () => root.render(<Probe input={delegationInput} tab="chats" />));
  expect(seen.at(-1)!.layout.items.map((item) => item.thread.id)).toEqual([parent.id]);
  await act(async () => registry.set(offlineIds, [otherEnvironmentId]));
  expect(seen.at(-1)!.layout.items.map((item) => item.thread.id)).toEqual([parent.id]);
  await act(async () => registry.set(offlineIds, [environmentId]));
  expect(seen.at(-1)!.layout.items.map((item) => item.thread.id)).toEqual([task.id]);
  const taskScope = { environmentId: otherEnvironmentId, projectId: task.projectId };
  await act(async () =>
    root.render(
      <Probe
        input={{
          ...delegationInput,
          projectRefs: [taskScope, { environmentId, projectId: parent.projectId }],
        }}
        tab="chats"
      />,
    ),
  );
  expect(seen.at(-1)!.layout.items.map((item) => item.thread.id)).toEqual([parent.id]);
  await act(async () =>
    root.render(
      <Probe
        input={{
          ...delegationInput,
          projectRefs: [taskScope, { environmentId, projectId: ProjectId.make("other-project") }],
        }}
        tab="chats"
      />,
    ),
  );
  expect(seen.at(-1)!.layout.items.map((item) => item.thread.id)).toEqual([task.id]);
});

it("keeps list layout, resolvers, and unaffected rows stable across 12 hosts becoming ready while updating real changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const shelfAtom = Atom.make<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>(new Map());
  vi.mocked(olderSettledThreads.shelfAtom).mockReturnValue(shelfAtom);
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };

  const hostIds = Array.from({ length: 12 }, (_, index) =>
    EnvironmentId.make(`host-${String(index + 1).padStart(2, "0")}`),
  );
  const makeServerConfig = (
    hostNumber: number,
    overrides?: { readonly displayName?: string; readonly snoozeMinutes?: number },
  ) =>
    ({
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          displayName: overrides?.displayName ?? `Codex ${hostNumber}`,
          accentColor: "#3b82f6",
        },
      ],
      environment: { capabilities: {}, platform: { machine: "laptop" } },
      settings: {
        snoozePresets: [{ kind: "after", minutes: overrides?.snoozeMinutes ?? 60 }],
      },
    }) as unknown as ServerConfig;

  const configsAtom = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
    new Map(hostIds.map((id, index) => [id, makeServerConfig(index + 1)])),
  );
  const connectedAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]);
  const environmentsAtom = createThreadListEnvironmentsAtom(configsAtom, connectedAtom);

  // Only the last two hosts hold pinned rows; the first ten hold only active rows.
  const threads = hostIds.flatMap((environmentId, hostIndex) =>
    Array.from({ length: 4 }, (_, threadIndex) =>
      presentThreadShell(
        environmentId,
        makeRawThreadShell({
          id: ThreadId.make(`thread-${hostIndex + 1}-${threadIndex}`),
          title: `Host ${hostIndex + 1} thread ${threadIndex}`,
          pinnedAt:
            hostIndex >= 10 && threadIndex === 0
              ? DateTime.makeUnsafe(`2026-01-01T00:${String(hostIndex).padStart(2, "0")}:00.000Z`)
              : null,
          settledOverride: "active",
          settledAt: null,
        }),
      ),
    ),
  );
  const pendingTasks: Parameters<typeof useThreadListV2>[0]["pendingTasks"] = [];
  const searchMatches = new Map<string, unknown>();
  const queuedThreadKeys = new Set<string>();
  const now = "2026-01-02T00:00:00.000Z";

  interface Seen {
    readonly list: ReturnType<typeof useThreadListV2>;
    readonly snoozePresets: ReturnType<typeof useThreadListV2SnoozePresets>["presetsByEnvironment"];
    readonly providerResolver: ReturnType<typeof useThreadRowProviderInstanceResolver>;
    readonly firstProvider: ReturnType<ReturnType<typeof useThreadRowProviderInstanceResolver>>;
  }
  const seen: Seen[] = [];

  function Probe(props: { workingShelfEnabled: boolean }) {
    const envs = useAtomValue(environmentsAtom);
    const { presetsByEnvironment: snoozePresets } = useThreadListV2SnoozePresets(
      envs.snoozePresetsByEnvironmentId,
      now,
    );
    const providerResolver = useThreadRowProviderInstanceResolver(envs.providersByEnvironmentId);
    const firstProvider = providerResolver(threads[0]!);
    const list = useThreadListV2({
      threads,
      pendingTasks,
      hideOfflineEnvironments: false,
      environmentId: null,
      projectRefs: null,
      searchQuery: "",
      searchMatches,
      settlementEnvironmentIds: envs.settlementEnvironmentIds,
      snoozeEnvironmentIds: envs.snoozeEnvironmentIds,
      pinReorderEnvironmentIds: envs.pinReorderEnvironmentIds,
      activeReorderEnvironmentIds: envs.activeReorderEnvironmentIds,
      queuedThreadKeys,
      settledLimit: 10,
      now,
      pendingOrder: null,
      shelfPreferencesLoaded: true,
      workingShelfEnabled: props.workingShelfEnabled,
      workingShelfExpanded: false,
      snoozedShelfExpanded: false,
      settledShelfExpanded: false,
      selectedThreadKey: null,
    });
    useLayoutEffect(() => {
      seen.push({ list, snoozePresets, providerResolver, firstProvider });
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe workingShelfEnabled={true} />
      </RegistryContext>,
    ),
  );
  const initial = seen.at(-1)!;
  expect(initial.firstProvider?.displayName).toBe("Codex 1");

  const pinnedRow = (items: Seen["list"]["items"], hostId: EnvironmentId, threadId: string) =>
    items.find(
      (item) =>
        item.type === "v2-thread" &&
        item.item.thread.environmentId === hostId &&
        item.item.thread.id === threadId,
    );

  expect(pinnedRow(initial.list.items, hostIds[10]!, "thread-11-0")).toMatchObject({
    reorderSupported: false,
    canMoveUp: false,
    canMoveDown: false,
  });

  // First 10 hosts have no pinned rows: becoming ready keeps layout, items, presets, and provider resolver identical.
  for (let index = 0; index < 10; index += 1) {
    await act(async () => registry.set(connectedAtom, hostIds.slice(0, index + 1)));
    const current = seen.at(-1)!;
    expect(current.list.layout).toBe(initial.list.layout);
    expect(current.list.items).toBe(initial.list.items);
    expect(current.list.olderSettledShelf.unloadedCount).toBe(
      initial.list.olderSettledShelf.unloadedCount,
    );
    expect(current.snoozePresets).toBe(initial.snoozePresets);
    expect(current.providerResolver).toBe(initial.providerResolver);
    expect(current.firstProvider).toBe(initial.firstProvider);
  }

  // Hosts 11 and 12 hold the two pinned rows: layout still stays stable while reorderSupported and move availability update.
  for (let index = 10; index < 12; index += 1) {
    await act(async () => registry.set(connectedAtom, hostIds.slice(0, index + 1)));
    const current = seen.at(-1)!;
    expect(current.list.layout).toBe(initial.list.layout);
    expect(current.snoozePresets).toBe(initial.snoozePresets);
    expect(current.providerResolver).toBe(initial.providerResolver);
  }
  const allReady = seen.at(-1)!;
  expect(allReady.list.items).not.toBe(initial.list.items);
  expect(pinnedRow(allReady.list.items, hostIds[10]!, "thread-11-0")).toMatchObject({
    reorderSupported: true,
    canMoveUp: false,
    canMoveDown: true,
  });
  expect(pinnedRow(allReady.list.items, hostIds[11]!, "thread-12-0")).toMatchObject({
    reorderSupported: true,
    canMoveUp: true,
    canMoveDown: false,
  });
  expect(pinnedRow(allReady.list.items, hostIds[0]!, "thread-1-0")).toMatchObject({
    reorderSupported: false,
  });

  // With the working shelf off, active rows can reorder: disconnecting a host keeps layout stable and updates items.
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe workingShelfEnabled={false} />
      </RegistryContext>,
    ),
  );
  const activeReorderBefore = seen.at(-1)!;
  expect(pinnedRow(activeReorderBefore.list.items, hostIds[0]!, "thread-1-0")).toMatchObject({
    reorderSupported: true,
  });
  await act(async () => registry.set(connectedAtom, hostIds.slice(1)));
  const activeReorderAfter = seen.at(-1)!;
  expect(activeReorderAfter.list.layout).toBe(activeReorderBefore.list.layout);
  expect(activeReorderAfter.list.items).not.toBe(activeReorderBefore.list.items);
  expect(pinnedRow(activeReorderAfter.list.items, hostIds[0]!, "thread-1-0")).toMatchObject({
    reorderSupported: false,
    canMoveUp: false,
    canMoveDown: false,
  });
  expect(pinnedRow(activeReorderAfter.list.items, hostIds[1]!, "thread-2-0")).toMatchObject({
    reorderSupported: true,
  });

  // Real provider and snooze preset changes propagate immediately.
  const updatedConfigs = new Map(registry.get(configsAtom));
  updatedConfigs.set(
    hostIds[0]!,
    makeServerConfig(1, { displayName: "Renamed", snoozeMinutes: 90 }),
  );
  await act(async () => registry.set(configsAtom, updatedConfigs));
  const afterConfigChange = seen.at(-1)!;
  expect(afterConfigChange.providerResolver).not.toBe(initial.providerResolver);
  expect(afterConfigChange.firstProvider?.displayName).toBe("Renamed");
  expect(afterConfigChange.snoozePresets).not.toBe(initial.snoozePresets);
});

it("computes per-row reorderSupported accurately across single pinned, active, settled, snoozed, filtered, search, offline, and unusual IDs", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const shelfAtom = Atom.make<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>(new Map());
  vi.mocked(olderSettledThreads.shelfAtom).mockReturnValue(shelfAtom);
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };

  const onlineEnvId = EnvironmentId.make('env:alpha,beta\n["1"]');
  const offlineEnvId = EnvironmentId.make('env:gamma:delta\n["2"]');
  const allEnvIds = new Set([onlineEnvId, offlineEnvId]);
  const onlineOnly = new Set([onlineEnvId]);
  const now = "2026-01-02T00:00:00.000Z";

  const threads = [
    presentThreadShell(
      onlineEnvId,
      makeRawThreadShell({
        id: ThreadId.make("single-pinned"),
        title: "Match Single Pinned",
        pinnedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        settledOverride: "active",
        settledAt: null,
      }),
    ),
    presentThreadShell(
      onlineEnvId,
      makeRawThreadShell({
        id: ThreadId.make("online-active"),
        title: "Match Online Active",
        settledOverride: "active",
        settledAt: null,
      }),
    ),
    presentThreadShell(
      onlineEnvId,
      makeRawThreadShell({
        id: ThreadId.make("online-settled"),
        title: "Match Online Settled",
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      }),
    ),
    presentThreadShell(
      onlineEnvId,
      makeRawThreadShell({
        id: ThreadId.make("online-snoozed"),
        title: "Match Online Snoozed",
        settledOverride: "active",
        settledAt: null,
        snoozedUntil: DateTime.makeUnsafe("2026-01-02T02:00:00.000Z"),
      }),
    ),
    presentThreadShell(
      offlineEnvId,
      makeRawThreadShell({
        id: ThreadId.make("offline-active"),
        title: "Match Offline Active",
        settledOverride: "active",
        settledAt: null,
      }),
    ),
  ];

  const pendingTasks: Parameters<typeof useThreadListV2>[0]["pendingTasks"] = [];
  const searchMatches = new Map<string, unknown>();
  const queuedThreadKeys = new Set<string>();
  let latest: ReturnType<typeof useThreadListV2> | undefined;
  function Probe(props: {
    readonly workingShelfEnabled: boolean;
    readonly environmentId: EnvironmentId | null;
    readonly searchQuery: string;
    readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
    readonly activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  }) {
    const result = useThreadListV2({
      threads,
      pendingTasks,
      hideOfflineEnvironments: false,
      environmentId: props.environmentId,
      projectRefs: null,
      searchQuery: props.searchQuery,
      searchMatches,
      settlementEnvironmentIds: allEnvIds,
      snoozeEnvironmentIds: allEnvIds,
      pinReorderEnvironmentIds: props.pinReorderEnvironmentIds,
      activeReorderEnvironmentIds: props.activeReorderEnvironmentIds,
      queuedThreadKeys,
      settledLimit: 10,
      now,
      pendingOrder: null,
      shelfPreferencesLoaded: true,
      workingShelfEnabled: props.workingShelfEnabled,
      workingShelfExpanded: false,
      snoozedShelfExpanded: true,
      settledShelfExpanded: true,
      selectedThreadKey: null,
    });
    useLayoutEffect(() => {
      latest = result;
    });
    return null;
  }

  const reorderFlags = () =>
    Object.fromEntries(
      latest!.items
        .filter((entry) => entry.type === "v2-thread")
        .map((entry) => [entry.item.thread.id, entry.reorderSupported]),
    );

  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

  // Working shelf on: only the single online pinned row supports reorder (even though canMoveUp/Down are false).
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe
          workingShelfEnabled={true}
          environmentId={null}
          searchQuery=""
          pinReorderEnvironmentIds={onlineOnly}
          activeReorderEnvironmentIds={onlineOnly}
        />
      </RegistryContext>,
    ),
  );
  expect(reorderFlags()).toEqual({
    "single-pinned": true,
    "online-active": false,
    "online-settled": false,
    "online-snoozed": false,
    "offline-active": false,
  });

  // Working shelf off: online pinned, active, and settled rows support reorder; snoozed and offline rows do not.
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe
          workingShelfEnabled={false}
          environmentId={null}
          searchQuery=""
          pinReorderEnvironmentIds={onlineOnly}
          activeReorderEnvironmentIds={onlineOnly}
        />
      </RegistryContext>,
    ),
  );
  expect(reorderFlags()).toEqual({
    "single-pinned": true,
    "online-active": true,
    "online-settled": true,
    "online-snoozed": false,
    "offline-active": false,
  });

  // Filtered to offline host with working shelf on: online single-pin reconnect does not rebuild items.
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe
          workingShelfEnabled={true}
          environmentId={offlineEnvId}
          searchQuery=""
          pinReorderEnvironmentIds={new Set()}
          activeReorderEnvironmentIds={new Set()}
        />
      </RegistryContext>,
    ),
  );
  const filteredBefore = latest!.items;
  expect(reorderFlags()).toEqual({ "offline-active": false });
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe
          workingShelfEnabled={true}
          environmentId={offlineEnvId}
          searchQuery=""
          pinReorderEnvironmentIds={onlineOnly}
          activeReorderEnvironmentIds={onlineOnly}
        />
      </RegistryContext>,
    ),
  );
  expect(latest!.items).toBe(filteredBefore);

  // Filtered to offline host with working shelf off: item equality still holds when the online host reconnects.
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe
          workingShelfEnabled={false}
          environmentId={offlineEnvId}
          searchQuery=""
          pinReorderEnvironmentIds={new Set()}
          activeReorderEnvironmentIds={new Set()}
        />
      </RegistryContext>,
    ),
  );
  const filteredActiveBefore = latest!.items;
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe
          workingShelfEnabled={false}
          environmentId={offlineEnvId}
          searchQuery=""
          pinReorderEnvironmentIds={onlineOnly}
          activeReorderEnvironmentIds={onlineOnly}
        />
      </RegistryContext>,
    ),
  );
  expect(threadListV2ListItemsAreEqual(filteredActiveBefore[0]!, latest!.items[0]!)).toBe(true);

  // Search results preserve exact per-row reorderSupported rights.
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe
          workingShelfEnabled={false}
          environmentId={null}
          searchQuery="Match"
          pinReorderEnvironmentIds={onlineOnly}
          activeReorderEnvironmentIds={onlineOnly}
        />
      </RegistryContext>,
    ),
  );
  expect(reorderFlags()).toEqual({
    "single-pinned": true,
    "online-active": true,
    "online-settled": true,
    "online-snoozed": false,
    "offline-active": false,
  });
});

it("anchors a scrolled thread list only when new active chats are inserted", () => {
  const env = EnvironmentId.make("environment-1");
  const row = (id: string, variant: "card" | "slim" = "card", pinned = false) => ({
    thread: presentThreadShell(env, makeRawThreadShell({ id: ThreadId.make(id), title: id })),
    variant,
    snoozed: false,
    pinned,
    wokeAt: null,
    isLast: false,
  });
  const list = (ids: ReadonlyArray<ReturnType<typeof row>>) =>
    buildThreadListV2ListItems({
      items: ids,
      pendingTasks: [],
      settledCount: 1,
      settledShelfExpanded: true,
      settledShelfHeaderIndex: ids.length - 1,
    });
  const [pinned, a1, a2, settled] = [
    row("p1", "card", true),
    row("a1"),
    row("a2"),
    row("s1", "slim"),
  ];
  const base = list([pinned, a1, a2, settled]);

  expect(isSimpleActiveInsertion(base, list([pinned, row("n1"), row("n2"), a1, a2, settled]))).toBe(
    true,
  );
  // A removal, a new pin or a moved row changes rows the reader sees, so the list does not anchor.
  expect(isSimpleActiveInsertion(base, list([pinned, row("n1"), a2, settled]))).toBe(false);
  expect(
    isSimpleActiveInsertion(base, list([pinned, row("p2", "card", true), a1, a2, settled])),
  ).toBe(false);
  expect(isSimpleActiveInsertion(base, list([pinned, row("n1"), a2, a1, settled]))).toBe(false);
});
