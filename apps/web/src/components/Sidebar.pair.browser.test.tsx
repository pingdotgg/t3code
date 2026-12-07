import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type DispatchPair,
  type DispatchPairSnapshot,
  type LocalApi,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const pairTest = vi.hoisted(() => ({
  snapshot: null as unknown as Atom.Writable<
    AsyncResult.AsyncResult<DispatchPairSnapshot, unknown>
  >,
  permitted: new Set<string>(),
  run: vi.fn(),
  actionsFor: [] as Array<{ environmentId: unknown; initiative: unknown }>,
}));

vi.mock("@t3tools/client-runtime/state/dispatch-pair", async (importOriginal) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  // One atom for the file: the app's pair state caches what it derives from it.
  pairTest.snapshot = Atom.make<AsyncResult.AsyncResult<DispatchPairSnapshot, unknown>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  const command = (name: string) => ({
    permissionAtom: () => Atom.make(() => pairTest.permitted.has(name)),
  });
  return {
    ...(await importOriginal<typeof import("@t3tools/client-runtime/state/dispatch-pair")>()),
    createDispatchPairEnvironmentAtoms: () => ({
      snapshot: () => pairTest.snapshot,
      setSupervision: command("supervision"),
      checkIn: command("check-in"),
      stop: command("stop"),
      settle: command("settle"),
    }),
  };
});
vi.mock("./chat/pair/usePairActions", () => ({
  usePairActions: (environmentId: unknown, pair: { initiative: unknown } | null) => {
    pairTest.actionsFor.push({ environmentId, initiative: pair?.initiative });
    return { run: pairTest.run, busy: null, allowed: () => true };
  },
}));
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));
vi.mock("../pluginCards/live/liveAtoms", { spy: true });
vi.mock("../pluginCards/core/usePluginCards", { spy: true });

import { render } from "../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { readLocalApi } from "../localApi";
import {
  useDispatchDecisionCounts,
  useDispatchDecisionThreadKeys,
  useThreadCliSession,
} from "../pluginCards/live/liveAtoms";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { useProjects, useQuietThreadShells } from "../state/entities";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { makeThreadFixture } from "../test-fixtures";
import type { Project } from "../types";
import type { ThreadActionMenuId } from "./threadActionMenu.logic";
import Sidebar from "./Sidebar";
import { SidebarProvider } from "./ui/sidebar";

vi.mocked(useDispatchDecisionThreadKeys).mockReturnValue(new Set());
vi.mocked(useDispatchDecisionCounts).mockReturnValue(new Map());
vi.mocked(useThreadCliSession).mockReturnValue(null);

const environmentId = EnvironmentId.make("local");
const planner = ThreadId.make("thread-0");
const activeProject: Project = {
  id: ProjectId.make("active"),
  environmentId,
  title: "active",
  workspaceRoot: "/projects/active",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};
const thread = makeThreadFixture({
  environmentId,
  id: planner,
  projectId: activeProject.id,
  title: "Plan the notes UX",
});
const threadRef = { environmentId, threadId: planner };

function pairOf(lifecycle: DispatchPair["lifecycle"], paused = false) {
  return {
    initiative: "notes-ux",
    title: "Notes UX",
    environmentId,
    parentThreadId: planner,
    lifecycle,
    supervision: { paused },
    seats: [],
    attention: [],
    decisions: [],
    notes: [],
  } as unknown as DispatchPair;
}

function publish(pairs: ReadonlyArray<DispatchPair>) {
  appAtomRegistry.set(
    pairTest.snapshot,
    AsyncResult.success({ status: "ready", detail: "", pairs }),
  );
}

async function openThreadMenu(choice: ThreadActionMenuId | null = null) {
  const show = vi.fn().mockResolvedValue(choice);
  vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  await userEvent.click(screen.getByText("Plan the notes UX").first(), { button: "right" });
  await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
  const items: ReadonlyArray<{ id: string }> = show.mock.lastCall![0];
  const ids = items.map((item) => item.id);
  if (choice !== null) await vi.waitFor(() => expect(pairTest.run).toHaveBeenCalled());
  return { ids };
}

function arrange() {
  appAtomRegistry.set(pairTest.snapshot, AsyncResult.initial(true));
  pairTest.permitted = new Set(["supervision", "check-in", "stop", "settle"]);
  pairTest.run.mockReset().mockResolvedValue(undefined);
  pairTest.actionsFor = [];
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS });
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useProjects).mockReturnValue([activeProject]);
  vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: { environmentId, projectId: activeProject.id },
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef: threadRef,
  });
  const previousSettings = getClientSettings();
  return { [Symbol.dispose]: () => __setClientSettingsForTests(previousSettings) };
}

const pairIds = (ids: ReadonlyArray<string>) => ids.filter((id) => id.startsWith("pair-"));

describe("sidebar row menu for a pair's planner thread", () => {
  it("leads with the running pair's controls", async () => {
    using _arranged = arrange();
    publish([pairOf("running")]);
    const { ids } = await openThreadMenu();
    expect(ids.slice(0, 4)).toEqual([
      "pair-pause-supervision",
      "pair-check-in",
      "pair-stop",
      "pair-settle",
    ]);
  });

  it("offers Resume supervision while the pair is paused", async () => {
    using _arranged = arrange();
    publish([pairOf("paused", true)]);
    const { ids } = await openThreadMenu();
    expect(pairIds(ids)).toEqual([
      "pair-resume-supervision",
      "pair-check-in",
      "pair-stop",
      "pair-settle",
    ]);
  });

  it("offers only Settle once the pair has stopped", async () => {
    using _arranged = arrange();
    publish([pairOf("stopped")]);
    const { ids } = await openThreadMenu();
    expect(pairIds(ids)).toEqual(["pair-settle"]);
  });

  it("shows nothing pair-related for a thread with no pair", async () => {
    using _arranged = arrange();
    publish([{ ...pairOf("running"), parentThreadId: ThreadId.make("another-thread") }]);
    const { ids } = await openThreadMenu();
    expect(pairIds(ids)).toEqual([]);
  });

  it("leaves out an action the connection may not run", async () => {
    using _arranged = arrange();
    pairTest.permitted.delete("check-in");
    publish([pairOf("running")]);
    const { ids } = await openThreadMenu();
    expect(pairIds(ids)).toEqual(["pair-pause-supervision", "pair-stop", "pair-settle"]);
  });

  it("shows no pair items without operate permission", async () => {
    using _arranged = arrange();
    vi.mocked(readEnvironmentScope).mockReturnValue(false);
    publish([pairOf("running")]);
    const { ids } = await openThreadMenu();
    expect(pairIds(ids)).toEqual([]);
  });

  it("runs the chosen action once, on the thread's own pair", async () => {
    using _arranged = arrange();
    publish([pairOf("running")]);
    await openThreadMenu("pair-stop");
    expect(pairTest.run).toHaveBeenCalledTimes(1);
    expect(pairTest.run).toHaveBeenCalledWith("stop");
    expect(pairTest.actionsFor.at(-1)).toEqual({ environmentId, initiative: "notes-ux" });
  });
});
