import type { NavigationState, PartialState } from "@react-navigation/native";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  applied: [] as { draftKey: string; text: string }[],
  root: undefined as NavigationState | undefined,
  detailOpens: 0,
  activeWindow: null as number | null,
}));

vi.mock("../../components/ui/Dialog", () => ({ alert: () => {} }));
vi.mock("./prompt-link-actions", () => ({
  applyLinkedPromptToThreadDraft: async (draftKey: string, prompt: { text: string }) => {
    fixture.applied.push({ draftKey, text: prompt.text });
  },
}));
vi.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: { getRootState: () => fixture.root },
  rootNavigationWindowId: () => fixture.activeWindow,
  rootNavigationWindowStatus: (id: number | null) =>
    id === null || id === fixture.activeWindow ? "current" : "waiting",
}));
vi.mock("../../state/atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("../../state/threads", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const shell = Atom.make<object | null>(null);
  const detailSource = Atom.make(AsyncResult.success({ data: Option.none() }));
  // Computing the real detail atom opens the thread's server stream.
  const detail = Atom.make((get) => {
    fixture.detailOpens += 1;
    return get(detailSource);
  });
  return {
    environmentThreadShells: { threadShellAtom: () => shell },
    environmentThreads: { stateAtom: () => detail },
    fixtureShell: shell,
    fixtureDetail: detail,
    fixtureDetailSource: detailSource,
  };
});

const { appAtomRegistry } = await import("../../state/atom-registry");
const { fixtureDetailSource, fixtureShell } = (await import("../../state/threads")) as unknown as {
  fixtureShell: Atom.Writable<object | null>;
  fixtureDetail: Atom.Atom<unknown>;
  fixtureDetailSource: Atom.Writable<AsyncResult.AsyncResult<{ data: Option.Option<object> }>>;
};
const { resolvePendingThreadPromptLink, takeThreadPromptLink } = await import("./threadPromptLink");

function setup() {
  fixture.applied.length = 0;
  fixture.root = undefined;
  fixture.activeWindow = null;
  appAtomRegistry.reset();
  appAtomRegistry.set(fixtureShell, null);
  appAtomRegistry.set(fixtureDetailSource, AsyncResult.success({ data: Option.none() }));
  fixture.detailOpens = 0;
}

const threadParams = { environmentId: "env-1", threadId: "thread-1" };

function linkedState(prompt = "Fix the bug"): PartialState<NavigationState> {
  return { routes: [{ name: "Thread", params: { ...threadParams, prompt } }] };
}

function stack(routes: NavigationState["routes"]): NavigationState {
  return {
    key: "root",
    index: routes.length - 1,
    routeNames: routes.map((route) => route.name),
    routes,
    stale: false,
    type: "stack",
  };
}

const threadRoute = stack([{ key: "thread", name: "Thread", params: threadParams }]);

describe("takeThreadPromptLink", () => {
  it("fills the draft when its shell arrives without clearing another window's pending link", () => {
    setup();
    // Window 1 takes a link while its shell is not loaded yet.
    takeThreadPromptLink(linkedState("Window 1 prompt"), 1);
    fixture.activeWindow = 2;
    resolvePendingThreadPromptLink(stack([{ key: "home", name: "Home" }]), 2);
    // Window 2 taking its own link must not overwrite window 1's waiting prompt.
    takeThreadPromptLink(linkedState("Window 2 prompt"), 2);
    expect(fixture.applied).toEqual([]);

    // Return to window 1 while its shell is still missing, then publish the shell without another navigation call.
    fixture.activeWindow = 1;
    fixture.root = threadRoute;
    resolvePendingThreadPromptLink(threadRoute, 1);
    expect(fixture.applied).toEqual([]);

    appAtomRegistry.set(fixtureShell, { id: "thread-1" });
    expect(fixture.applied).toEqual([{ draftKey: expect.any(String), text: "Window 1 prompt" }]);
    appAtomRegistry.set(fixtureShell, { id: "thread-1", title: "renamed" });
    expect(fixture.applied).toHaveLength(1);

    // Switching back to window 2 still resolves window 2's prompt.
    fixture.activeWindow = 2;
    resolvePendingThreadPromptLink(threadRoute, 2);
    expect(fixture.applied).toEqual([
      { draftKey: expect.any(String), text: "Window 1 prompt" },
      { draftKey: expect.any(String), text: "Window 2 prompt" },
    ]);
  });
});
