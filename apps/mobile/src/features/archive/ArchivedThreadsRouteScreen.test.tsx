import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ArchivedShellSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  v2Project,
  v2ThreadShell,
} from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import type { ArchivedThreadsScreen } from "./ArchivedThreadsScreen";
import { ArchivedThreadsRouteScreen } from "./ArchivedThreadsRouteScreen";

const parentEnvironmentId = EnvironmentId.make("parent-environment");
const taskEnvironmentId = EnvironmentId.make("task-environment");
const offlineEnvironmentId = EnvironmentId.make("offline-environment");
const disabledEnvironmentId = EnvironmentId.make("disabled-environment");
const parentThreadId = ThreadId.make("archived-parent");
const mockEnvironments = [
  {
    environmentId: taskEnvironmentId,
    label: taskEnvironmentId,
    pinned: false,
    entry: { enabled: true },
    connection: { phase: "connected" },
  },
  {
    environmentId: parentEnvironmentId,
    label: parentEnvironmentId,
    pinned: false,
    entry: { enabled: true },
    connection: { phase: "connected" },
  },
  {
    environmentId: offlineEnvironmentId,
    label: offlineEnvironmentId,
    pinned: false,
    entry: { enabled: true },
    connection: { phase: "offline" },
  },
  {
    environmentId: disabledEnvironmentId,
    label: disabledEnvironmentId,
    pinned: false,
    entry: { enabled: false },
    connection: { phase: "connected" },
  },
];
const archivePage = (thread: OrchestrationV2ArchivedShellSnapshot["threads"][number]) =>
  Atom.make(
    AsyncResult.success({
      schemaVersion: 1 as const,
      snapshotSequence: 1,
      projects: [v2Project],
      threads: [{ ...thread, archivedAt: thread.updatedAt }],
    }),
  );
const archivePages = new Map<
  EnvironmentId,
  Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, Error>>
>([
  [parentEnvironmentId, archivePage({ ...v2ThreadShell, id: parentThreadId })],
  [
    taskEnvironmentId,
    archivePage({
      ...v2ThreadShell,
      id: ThreadId.make("archived-task"),
      title: "Delegated task",
      delegatedFrom: {
        environmentId: parentEnvironmentId,
        threadId: parentThreadId,
        title: "Parent",
      },
    }),
  ],
  [
    offlineEnvironmentId,
    Atom.make(
      AsyncResult.failure<OrchestrationV2ArchivedShellSnapshot, Error>(
        Cause.fail(new Error("Offline")),
      ),
    ),
  ],
]);

vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => {},
  useNavigation: () => ({}),
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mockEnvironments }),
}));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    archivedShellSnapshot: ({ environmentId }: { environmentId: EnvironmentId }) =>
      archivePages.get(environmentId)!,
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { hiddenThreadTagsAtom: () => Atom.make(["private"]) },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    hiddenThreadKeysAtom: Atom.make(new Set()),
    threadRefsAtom: Atom.make([]),
    anyEnvironmentHidingAtom: Atom.make(true),
  },
}));
vi.mock("../home/useThreadListActions", () => ({ useArchivedThreadListActions: () => ({}) }));
vi.mock("./ArchivedThreadsScreen", () => ({
  ArchivedThreadsScreen: (props: React.ComponentProps<typeof ArchivedThreadsScreen>) => (
    <div
      data-error={props.error ?? undefined}
      data-environments={props.environments
        .map((environment) => environment.environmentId)
        .join(",")}
      data-selected-environment={props.selectedEnvironmentId ?? undefined}
    >
      {props.groups.flatMap((group) => group.threads.map((thread) => thread.title)).join(", ")}
    </div>
  ),
}));

it("shows a delegated archive scoped to its target when its parent is archived elsewhere", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <ArchivedThreadsRouteScreen route={{ params: { environmentId: taskEnvironmentId } }} />
        </RegistryContext>,
      ),
    );
    expect(container.textContent).toBe("Delegated task");
    expect(container.querySelector("[data-error]")).toBeNull();
    expect(container.querySelector("[data-environments]")?.getAttribute("data-environments")).toBe(
      `${parentEnvironmentId},${taskEnvironmentId}`,
    );
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

it("clears selectedEnvironmentId and skips disconnected or disabled environments", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <ArchivedThreadsRouteScreen route={{ params: { environmentId: offlineEnvironmentId } }} />
        </RegistryContext>,
      ),
    );
    const screen = container.firstElementChild;
    expect(screen?.getAttribute("data-error")).toBeNull();
    expect(screen?.getAttribute("data-selected-environment")).toBeNull();
    expect(screen?.getAttribute("data-environments")).toBe(
      `${parentEnvironmentId},${taskEnvironmentId}`,
    );
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
