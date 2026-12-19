import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { OlderSettledShelfEnvironment } from "@t3tools/client-runtime/state/threads";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { EnvironmentId, ProjectId, ThreadId, type ServerConfig } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { createThreadListEnvironmentsAtom } from "../../state/thread-list-environments";
import { olderSettledThreads } from "../../state/threads";
import { makeRawThreadShell } from "../../test-fixtures";
import { useThreadRowProviderInstanceResolver } from "./thread-provider-instance";
import { buildThreadListRowItems, threadListRowsAreEqual } from "./threadList";
import { isSimpleActiveInsertion } from "./thread-list-scroll-anchor";
import { useThreadList, useThreadListSnoozePresets } from "./useThreadList";

vi.mock("../../state/threads", () => ({
  olderSettledThreads: {
    shelfAtom: vi.fn(),
    folderShelvesAtom: vi.fn(),
    retryPages: vi.fn(),
    rowsKey: vi.fn(() => "rows-key"),
    pageRowsAtom: vi.fn(() => Atom.make([])),
  },
  threadFamilies: { mountRows: () => () => {} },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: undefined }));

it("reuses a large thread list across tab renders and updates when its inputs change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const shelfAtom = Atom.make<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>(new Map());
  vi.mocked(olderSettledThreads.shelfAtom).mockReturnValue(shelfAtom);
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
  const input: Parameters<typeof useThreadList>[0] = {
    threads,
    pendingTasks: [],
    environmentId: null,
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
  const seen: Array<ReturnType<typeof useThreadList>> = [];
  function Probe(props: { input: typeof input; tab: string }) {
    return (
      <RegistryContext value={registry}>
        <ListProbe {...props} />
      </RegistryContext>
    );
  }
  function ListProbe(props: { input: typeof input; tab: string }) {
    const result = useThreadList(props.input);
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
  expect(seen.at(-1)!.items.find((item) => item.type === "list-thread")).toMatchObject({
    snoozePresetMinute: nextMinute.now,
  });

  await act(async () => root.render(<Probe input={{ ...input, environmentId }} tab="chats" />));
  expect(seen.at(-1)!.layout.items).toHaveLength(85);
  expect(seen.at(-1)!.layout.settledCount).toBe(525);
  expect(
    seen.at(-1)!.layout.items.every((item) => item.thread.environmentId === environmentId),
  ).toBe(true);

  const queuedThreadKeys = new Set([`${environmentId}:thread-150`]);
  await act(async () => root.render(<Probe input={{ ...input, queuedThreadKeys }} tab="chats" />));
  const queued = seen.at(-1)!;
  expect(queued.layout.items).toHaveLength(161);
  expect(queued.layout.settledCount).toBe(1049);
  expect(
    queued.items.find(
      (item) => item.type === "list-thread" && item.item.thread.id === "thread-150",
    ),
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
  const pendingTasks: Parameters<typeof useThreadList>[0]["pendingTasks"] = [];
  const searchMatches = new Map<string, unknown>();
  const queuedThreadKeys = new Set<string>();
  const now = "2026-01-02T00:00:00.000Z";

  interface Seen {
    readonly list: ReturnType<typeof useThreadList>;
    readonly snoozePresets: ReturnType<typeof useThreadListSnoozePresets>["presetsByEnvironment"];
    readonly providerResolver: ReturnType<typeof useThreadRowProviderInstanceResolver>;
    readonly firstProvider: ReturnType<ReturnType<typeof useThreadRowProviderInstanceResolver>>;
  }
  const seen: Seen[] = [];

  function Probe(props: { workingShelfEnabled: boolean }) {
    const envs = useAtomValue(environmentsAtom);
    const { presetsByEnvironment: snoozePresets } = useThreadListSnoozePresets(
      envs.snoozePresetsByEnvironmentId,
      now,
    );
    const providerResolver = useThreadRowProviderInstanceResolver(envs.providersByEnvironmentId);
    const firstProvider = providerResolver(threads[0]!);
    const list = useThreadList({
      threads,
      pendingTasks,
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
        item.type === "list-thread" &&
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

  const pendingTasks: Parameters<typeof useThreadList>[0]["pendingTasks"] = [];
  const searchMatches = new Map<string, unknown>();
  const queuedThreadKeys = new Set<string>();
  let latest: ReturnType<typeof useThreadList> | undefined;
  function Probe(props: {
    readonly workingShelfEnabled: boolean;
    readonly environmentId: EnvironmentId | null;
    readonly searchQuery: string;
    readonly pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
    readonly activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
  }) {
    const result = useThreadList({
      threads,
      pendingTasks,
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
        .filter((entry) => entry.type === "list-thread")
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
  expect(threadListRowsAreEqual(filteredActiveBefore[0]!, latest!.items[0]!)).toBe(true);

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
    buildThreadListRowItems({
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

it("manages Settled project folders independently from Active folders with paging, retry, filtering, and search", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const shelfAtom = Atom.make<ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>(new Map());
  const folderShelvesAtom = Atom.make<
    ReadonlyMap<string, ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>>
  >(new Map());
  vi.mocked(olderSettledThreads.shelfAtom).mockReturnValue(shelfAtom);
  vi.mocked(olderSettledThreads.folderShelvesAtom).mockReturnValue(folderShelvesAtom);
  vi.mocked(olderSettledThreads.retryPages).mockReset();

  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };

  const envId = EnvironmentId.make("environment-1");
  const projA = ProjectId.make("project-a");
  const projB = ProjectId.make("project-b");
  const projEmpty = ProjectId.make("project-empty");
  const envIds = new Set([envId]);
  const before = "2026-01-01T12:00:00.000Z";
  const older = {
    before,
    beforeMs: Date.parse(before),
    counts: new Map([
      [projA, 2],
      [projB, 5],
      [projEmpty, 0],
    ]),
  };

  const makeSettled = (id: string, projectId: ProjectId, index: number) =>
    presentThreadShell(
      envId,
      makeRawThreadShell({
        id: ThreadId.make(id),
        projectId,
        title: `Thread ${id}`,
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe(`2026-01-02T00:${String(index).padStart(2, "0")}:00.000Z`),
      }),
    );

  // 30 local settled threads in projA (> 25 page size), 1 in projB, 1 active in projA, 0 settled in projEmpty.
  const threads = [
    presentThreadShell(
      envId,
      makeRawThreadShell({
        id: ThreadId.make("active-a"),
        projectId: projA,
        title: "Active A",
        settledOverride: "active",
        settledAt: null,
      }),
    ),
    ...Array.from({ length: 30 }, (_, index) => makeSettled(`a-${index}`, projA, index)),
    makeSettled("b-open", projB, 1),
  ];

  const folderGroups = [
    { key: "folder-a", memberProjectRefs: [{ environmentId: envId, projectId: projA }] },
    { key: "folder-empty", memberProjectRefs: [{ environmentId: envId, projectId: projEmpty }] },
    { key: "folder-b", memberProjectRefs: [{ environmentId: envId, projectId: projB }] },
  ];

  const makeFolderShelves = (
    statusB: "ready" | "pending" | "failed",
    frontierB: { readonly settledAt: string } | null = { settledAt: before },
  ): ReadonlyMap<string, ReadonlyMap<EnvironmentId, OlderSettledShelfEnvironment>> =>
    new Map([
      [
        "folder-a",
        new Map<EnvironmentId, OlderSettledShelfEnvironment>([
          [envId, { older, pages: { reads: [], frontier: null, status: "ready" } }],
        ]),
      ],
      [
        "folder-empty",
        new Map<EnvironmentId, OlderSettledShelfEnvironment>([
          [envId, { older, pages: { reads: [], frontier: null, status: "ready" } }],
        ]),
      ],
      [
        "folder-b",
        new Map<EnvironmentId, OlderSettledShelfEnvironment>([
          [
            envId,
            {
              older,
              pages: {
                reads: [],
                frontier: frontierB,
                status: statusB,
              },
            },
          ],
        ]),
      ],
    ]);

  const idleFolderShelvesAtom = Atom.make(makeFolderShelves("ready"));
  const pendingFolderShelvesAtom = Atom.make(makeFolderShelves("pending"));
  const failedFolderShelvesAtom = Atom.make(makeFolderShelves("failed"));
  const folderShelvesMock = vi.mocked(olderSettledThreads.folderShelvesAtom);
  let folderBAtom = pendingFolderShelvesAtom;
  folderShelvesMock.mockImplementation((folders) => {
    const folderB = folders.find((f) => f.key === "folder-b");
    const pagesB = folderB?.scopes[0]?.pages ?? 0;
    return pagesB === 0 ? idleFolderShelvesAtom : folderBAtom;
  });

  let latest: ReturnType<typeof useThreadList> | undefined;
  function Probe(props: {
    readonly collapsedActiveKeys?: ReadonlySet<string>;
    readonly projectRefs?: Parameters<typeof useThreadList>[0]["projectRefs"];
    readonly searchQuery?: string;
    readonly selectedThreadKey?: string | null;
  }) {
    const result = useThreadList({
      threads,
      pendingTasks: [],
      environmentId: null,
      projectRefs: props.projectRefs ?? null,
      searchQuery: props.searchQuery ?? "",
      searchMatches: new Map(),
      settlementEnvironmentIds: envIds,
      snoozeEnvironmentIds: envIds,
      pinReorderEnvironmentIds: envIds,
      activeReorderEnvironmentIds: envIds,
      queuedThreadKeys: new Set(),
      settledLimit: 10,
      now: "2026-01-03T00:00:00.000Z",
      pendingOrder: null,
      shelfPreferencesLoaded: true,
      workingShelfEnabled: false,
      workingShelfExpanded: false,
      projectFolders: {
        groups: folderGroups,
        collapsedKeys: props.collapsedActiveKeys ?? new Set(),
        showAllKeys: new Set(),
      },
      boringSidebarSettledProjectFolders: true,
      snoozedShelfExpanded: false,
      settledShelfExpanded: true,
      selectedThreadKey: props.selectedThreadKey ?? `${envId}:b-open`,
    });
    useLayoutEffect(() => {
      latest = result;
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe />
      </RegistryContext>,
    ),
  );

  // Settled folders start collapsed by default, omit zero-settled projects, preserve order & real counts, and keep open route thread visible.
  expect(
    latest!.items.map((item) =>
      item.type === "list-settled-project-folder"
        ? `settled-folder:${item.folderKey}:expanded=${item.expanded}:total=${item.totalCount}`
        : item.type === "list-settled-project-folder-more"
          ? `settled-more:${item.folderKey}:hidden=${item.hiddenCount}:failed=${item.failed}`
          : item.type === "list-thread"
            ? `thread:${item.item.thread.id}:folder=${item.item.inProjectFolder === true}`
            : item.type,
    ),
  ).toEqual([
    "list-project-folder",
    "thread:active-a:folder=false",
    "list-settled-shelf",
    "settled-folder:folder-a:expanded=false:total=32",
    "settled-folder:folder-b:expanded=false:total=6",
    "thread:b-open:folder=true",
  ]);

  // Expand Settled folder-a: shows initial 25 rows + Show more, independent of Active folder collapse state.
  await act(async () => latest!.toggleSettledProjectFolder("folder-a"));
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe collapsedActiveKeys={new Set(["folder-a"])} />
      </RegistryContext>,
    ),
  );
  const settledFolderAThreads = latest!.items.filter(
    (item) =>
      item.type === "list-thread" &&
      item.item.variant === "slim" &&
      item.item.thread.projectId === projA,
  );
  expect(settledFolderAThreads).toHaveLength(25);
  expect(
    latest!.items.find(
      (item) => item.type === "list-settled-project-folder-more" && item.folderKey === "folder-a",
    ),
  ).toMatchObject({ hiddenCount: 7, failed: false });
  expect(
    latest!.items.find(
      (item) => item.type === "list-project-folder" && item.folderKey === "folder-a",
    ),
  ).toMatchObject({ collapsed: true });

  // Show more on folder-a reveals the remaining 5 local rows (25 -> 50 visible limit).
  await act(async () => latest!.showMoreSettledProjectFolder("folder-a"));
  const settledFolderAThreadsAfterMore = latest!.items.filter(
    (item) =>
      item.type === "list-thread" &&
      item.item.variant === "slim" &&
      item.item.thread.projectId === projA,
  );
  expect(settledFolderAThreadsAfterMore).toHaveLength(30);

  // Expanding failed folder-b: starts ready (requests page 1), transitions to pending then failed, then Retry calls retryPages without bumping limit.
  await act(async () => latest!.toggleSettledProjectFolder("folder-b"));
  expect(folderShelvesMock.mock.calls.at(-1)?.[0]).toEqual([
    {
      key: "folder-a",
      scopes: [{ scope: { environmentId: envId, projectIds: [projA] }, pages: 0 }],
    },
    {
      key: "folder-b",
      scopes: [{ scope: { environmentId: envId, projectIds: [projB] }, pages: 1 }],
    },
    {
      key: "folder-empty",
      scopes: [{ scope: { environmentId: envId, projectIds: [projEmpty] }, pages: 0 }],
    },
  ]);

  folderBAtom = failedFolderShelvesAtom;
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe />
      </RegistryContext>,
    ),
  );
  expect(
    latest!.items.find(
      (item) => item.type === "list-settled-project-folder-more" && item.folderKey === "folder-b",
    ),
  ).toMatchObject({ failed: true });
  await act(async () => latest!.showMoreSettledProjectFolder("folder-b"));
  expect(olderSettledThreads.retryPages).toHaveBeenCalledWith(
    undefined,
    { environmentId: envId, projectIds: [projB] },
    1,
  );
  expect(latest!.layout.settledProjectFolders?.find((f) => f.key === "folder-b")).toMatchObject({
    expanded: true,
    failed: true,
  });

  // Filtering to 1 project flattens Settled directly under list-settled-shelf.
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe projectRefs={[{ environmentId: envId, projectId: projA }]} />
      </RegistryContext>,
    ),
  );
  expect(latest!.items.some((item) => item.type === "list-settled-project-folder")).toBe(false);
  expect(latest!.items.some((item) => item.type === "list-settled-shelf")).toBe(true);

  // Searching bypasses Settled project folders.
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe searchQuery="b-open" />
      </RegistryContext>,
    ),
  );
  expect(latest!.items.map((item) => item.type)).toEqual(["list-thread"]);
  expect(latest!.layout.settledProjectFolders).toBeUndefined();
  expect(
    latest!.items[0]?.type === "list-thread" ? latest!.items[0].item.inProjectFolder : null,
  ).toBeUndefined();
});
