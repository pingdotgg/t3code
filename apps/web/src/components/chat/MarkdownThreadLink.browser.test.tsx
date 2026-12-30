import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { ThreadContextChip } from "../ThreadContextChip";
import { MarkdownThreadLink } from "./MarkdownThreadLink";

const HERE = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("here"));
const panel = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, HERE);

type TestCatalogEntry = { readonly target: { readonly label: string } };
type TestCatalogState = {
  readonly isReady: boolean;
  readonly entries: ReadonlyMap<EnvironmentId, TestCatalogEntry>;
};
type TestConnectionPhase = "connected" | "disconnected" | "reconnecting";
type TestPeerLink = { readonly environmentId: EnvironmentId; readonly label: string };

const makeCatalogEntries = (
  entries: ReadonlyArray<readonly [string, string]>,
): ReadonlyMap<EnvironmentId, TestCatalogEntry> =>
  new Map(entries.map(([id, label]) => [EnvironmentId.make(id), { target: { label } }]));

const makePhases = (
  entries: ReadonlyArray<readonly [string, TestConnectionPhase]>,
): ReadonlyMap<EnvironmentId, TestConnectionPhase> =>
  new Map(entries.map(([id, phase]) => [EnvironmentId.make(id), phase]));

const state = vi.hoisted(() => ({
  reply: null as unknown,
  remote: null as unknown,
  cached: null as unknown,
  here: null as unknown,
  detailReads: 0,
  linkedLinksAtom: null as Atom.Writable<
    AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<TestPeerLink> }, never>
  > | null,
  catalogAtom: null as Atom.Writable<TestCatalogState> | null,
  phasesAtom: null as Atom.Writable<ReadonlyMap<EnvironmentId, TestConnectionPhase>> | null,
}));
vi.mock(import("../../state/threads"), async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const byEnvironment = new Map<string, Atom.Atom<unknown>>();
  const hereAtom = EffectAtom.make(() => state.here);
  return {
    environmentThreadDetails: {
      quietThreadAtom: () => {
        state.detailReads += 1;
        return hereAtom;
      },
    } as never,
    environmentThreadShells: {
      quietThreadShellAtom: (ref: { environmentId: string }) => {
        let atom = byEnvironment.get(ref.environmentId);
        if (atom === undefined) {
          atom = EffectAtom.make(() =>
            ref.environmentId === "remote"
              ? state.remote
              : ref.environmentId === "saved-vm"
                ? state.cached
                : null,
          );
          byEnvironment.set(ref.environmentId, atom);
        }
        return atom;
      },
    } as never,
  };
});
vi.mock(import("../../state/entities"), () => ({
  readThreadShell: ((ref: { environmentId: string } | null) =>
    ref?.environmentId === "remote"
      ? state.remote
      : ref?.environmentId === "saved-vm"
        ? state.cached
        : null) as never,
  // oxlint-disable-next-line typescript/no-useless-default-assignment -- mirrors the real useThreadRefs(enabled = true), which callers may call with no argument
  useThreadRefs: (enabled = true) =>
    enabled
      ? [{ environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("older-thread") }]
      : [],
  useProject: (ref: { projectId: string } | null) =>
    ref?.projectId === "essay-project" ? ({ title: "Essays" } as never) : null,
}));
vi.mock(import("../../connection/catalog"), async (importOriginal) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const catalogAtom = EffectAtom.make<TestCatalogState>({ isReady: true, entries: new Map() }).pipe(
    EffectAtom.keepAlive,
  );
  state.catalogAtom = catalogAtom;
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: catalogAtom as never,
    },
  };
});
vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const phasesAtom = EffectAtom.make<ReadonlyMap<EnvironmentId, TestConnectionPhase>>(
    new Map(),
  ).pipe(EffectAtom.keepAlive);
  state.phasesAtom = phasesAtom;
  const connectionPhaseAtom = EffectAtom.family((environmentId: EnvironmentId) =>
    EffectAtom.make((get) => {
      const catalog = get(state.catalogAtom!);
      if (!catalog.entries.has(environmentId)) return undefined;
      return get(phasesAtom).get(environmentId);
    }),
  );
  const serverConfigsAtom = EffectAtom.make(
    new Map([
      [EnvironmentId.make("environment"), { environment: { capabilities: { peerLinks: true } } }],
    ]),
  );
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      connectionPhaseAtom: connectionPhaseAtom as never,
      serverConfigsAtom: serverConfigsAtom as never,
    },
  };
});
vi.mock(import("@t3tools/client-runtime/state/peerLinks"), async (importOriginal) => {
  const { AsyncResult: EffectAsyncResult, Atom: EffectAtom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const linkedLinksAtom = EffectAtom.make<
    AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<TestPeerLink> }, never>
  >(EffectAsyncResult.success({ links: [] })).pipe(EffectAtom.keepAlive);
  state.linkedLinksAtom = linkedLinksAtom;
  return {
    ...actual,
    createPeerLinkEnvironmentAtoms: (() => ({
      list: () => linkedLinksAtom,
      names: () => linkedLinksAtom,
      refreshNamesLacking: () => undefined,
    })) as never,
  };
});
vi.mock(import("../../state/environments"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // The click rule reads the client setting, whose module asks for these.
    useEnvironments: (() => []) as never,
    usePrimaryEnvironment: (() => null) as never,
  };
});
vi.mock(import("../ProjectFavicon"), () => ({
  ProjectFavicon: () => (
    <span role="img" aria-label="Essays project icon">
      P
    </span>
  ),
}));
vi.mock(import("../ThreadChipHoverCard"), () => ({ ThreadChipHoverCard: () => <span /> }));
vi.mock(import("../contextChipParts"), () => ({
  UnresolvedChip: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock(import("../../state/orchestration"), () => ({
  orchestrationEnvironment: { threadLinkMetadata: () => state.reply } as never,
}));

function setup() {
  const reply = Atom.make<
    AsyncResult.AsyncResult<Record<string, { title: string; projectId: ProjectId | null }>, string>
  >(AsyncResult.initial());
  const registry = AtomRegistry.make();
  state.reply = reply;
  state.cached = null;
  state.here = null;
  state.detailReads = 0;
  registry.set(state.linkedLinksAtom!, AsyncResult.success({ links: [] }));
  registry.set(state.catalogAtom!, {
    isReady: true,
    entries: makeCatalogEntries([
      ["environment", "Here"],
      ["remote", "Remote"],
      ["saved-vm", "Saved VM"],
    ]),
  });
  registry.set(
    state.phasesAtom!,
    makePhases([
      ["environment", "connected"],
      ["remote", "connected"],
      ["saved-vm", "disconnected"],
    ]),
  );
  useRightPanelStore.setState({ byThreadKey: {} });
  state.remote = {
    environmentId: EnvironmentId.make("remote"),
    id: ThreadId.make("older-thread"),
    title: "Remote thread",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: ThreadId.make("older-thread"),
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
  return { reply, registry };
}

it("resolves an unloaded thread with its icon and the correct destination", async () => {
  const { reply, registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("older-thread");
  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink
        environmentId={environmentId}
        link={{ environmentId, threadId }}
        label={null}
      />
    </RegistryContext>,
  );
  await expect
    .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
    .toBeVisible();
  await act(() => registry.set(reply, AsyncResult.failure(Cause.fail("offline"))));
  await expect
    .element(screen.getByRole("link", { name: "Thread, Thread", exact: true }))
    .toBeVisible();
  await act(() =>
    registry.set(
      reply,
      AsyncResult.success({
        [threadId]: { title: "Older essay", projectId: ProjectId.make("essay-project") },
      }),
    ),
  );
  const link = screen.getByRole("link", { name: "Thread, Older essay" });
  await expect.element(link).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "Essays project icon" })).toBeVisible();
  await link.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/environment/older-thread"),
  );
  await act(() => registry.set(reply, AsyncResult.success({})));
  await expect
    .element(screen.getByText("Thread no longer available", { exact: true }))
    .toBeVisible();
});

it.for([{ name: "a machine only this environment links to", linkedId: "linked-vm" }])(
  "opens a thread on $name as a read through the link",
  async ({ linkedId }) => {
    const { registry } = setup();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(
      state.linkedLinksAtom!,
      AsyncResult.success({
        links: [{ environmentId: EnvironmentId.make(linkedId), label: "fs-17" }],
      }),
    );
    const environmentId = EnvironmentId.make("environment");
    const link = { environmentId: EnvironmentId.make(linkedId), threadId: ThreadId.make("there") };
    await using screen = await render(
      <RegistryContext value={registry}>
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={link}
          label={null}
        />
      </RegistryContext>,
    );
    const chip = screen.getByRole("button", { name: "Thread, Thread on fs-17" });
    await chip.click();
    const surface = linkedThreadSurface({
      viaEnvironmentId: environmentId,
      ...link,
      label: "fs-17",
      title: null,
    });
    expect(panel()).toMatchObject({
      isOpen: true,
      activeSurfaceId: surface.id,
      surfaces: [surface],
    });
    await chip.click();
    expect(panel().surfaces).toHaveLength(1);
    expect(screen.router?.state.location.pathname).toBe("/");
    // The modifier reads it on the main screen instead, through the same environment.
    await chip.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/linked/environment/${linkedId}/there`),
    );
    expect(panel().surfaces).toHaveLength(1);
  },
);

it("opens a finished subagent where a click, a middle click or the menu asks", async () => {
  const { reply, registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("child");
  // The shell leaves it out, so only the thread that started it says what it is.
  state.here = {
    projection: {
      thread: { lineage: { parentThreadId: null } },
      subagents: [{ childThreadId: threadId }],
    },
  };
  registry.set(
    reply,
    AsyncResult.success({
      [threadId]: { title: "Better pages", projectId: null },
      [ThreadId.make("other")]: { title: "Other thread", projectId: null },
    }),
  );
  await using screen = await render(
    <RegistryContext value={registry}>
      {[threadId, ThreadId.make("other")].map((id) => (
        <MarkdownThreadLink
          key={id}
          environmentId={environmentId}
          threadRef={HERE}
          link={{ environmentId, threadId: id }}
          label={null}
        />
      ))}
    </RegistryContext>,
  );
  const chip = screen.getByRole("link", { name: "Thread, Better pages" });
  const path = () => screen.router?.state.location.pathname;

  await chip.click();
  expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "thread:child" });
  expect(path()).toBe("/");

  useRightPanelStore.setState({ byThreadKey: {} });
  await chip.click({ button: "right" });
  await page.getByText("Open in side panel", { exact: true }).click();
  await vi.waitFor(() => expect(panel().activeSurfaceId).toBe("thread:child"));
  expect(path()).toBe("/");

  // The middle button takes the place the setting does not name.
  useRightPanelStore.setState({ byThreadKey: {} });
  await chip.click({ button: "middle" });
  await vi.waitFor(() => expect(path()).toBe("/environment/child"));
  expect(panel().surfaces).toHaveLength(0);

  // Any other thread stays a plain link.
  await screen.getByRole("link", { name: "Thread, Other thread" }).click();
  await vi.waitFor(() => expect(path()).toBe("/environment/other"));
  expect(panel().surfaces).toHaveLength(0);
});

it("opens a finished subagent's own parent in place, though the shell omits the subagent", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("remote");
  const threadId = ThreadId.make("older-thread");
  const grandparent = ThreadId.make("grandparent");
  // The parent is itself a listed subagent, so its kind alone would let it open beside.
  state.remote = {
    ...(state.remote as object),
    lineage: {
      rootThreadId: grandparent,
      parentThreadId: grandparent,
      relationshipToParent: "subagent",
    },
  };
  state.here = {
    projection: { thread: { lineage: { parentThreadId: threadId } }, subagents: [] },
  };
  const host = scopeThreadRef(environmentId, ThreadId.make("finished"));
  await using screen = await render(
    <RegistryContext value={registry}>
      <ThreadContextChip record={{ environmentId, threadId, title: "Parent" }} panelRef={host} />
    </RegistryContext>,
  );
  await screen.getByRole("link", { name: "Thread, Remote thread" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/remote/older-thread"),
  );
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, host).surfaces,
  ).toHaveLength(0);
});

it("loads no thread for a chip outside a conversation", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext value={registry}>
      <ThreadContextChip
        record={{
          environmentId: EnvironmentId.make("remote"),
          threadId: ThreadId.make("older-thread"),
          title: "Remote thread",
        }}
      />
    </RegistryContext>,
  );
  await expect.element(screen.getByRole("link", { name: "Thread, Remote thread" })).toBeVisible();
  expect(state.detailReads).toBe(0);
});

it("skips re-renders on unrelated environment changes while tracking its target environment", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.set(
    state.linkedLinksAtom!,
    AsyncResult.success({
      links: [{ environmentId: EnvironmentId.make("saved-vm"), label: "Saved VM (remote)" }],
    }),
  );
  state.cached = {
    environmentId: EnvironmentId.make("saved-vm"),
    id: ThreadId.make("there"),
    title: "Saved thread",
    projectId: ProjectId.make("essay-project"),
    lineage: {
      rootThreadId: ThreadId.make("there"),
      parentThreadId: null,
      relationshipToParent: null,
    },
  };
  let renders = 0;
  const environmentId = EnvironmentId.make("environment");
  const link = {
    environmentId: EnvironmentId.make("saved-vm"),
    threadId: ThreadId.make("there"),
  };
  await using screen = await render(
    <RegistryContext value={registry}>
      <Profiler
        id="markdown-thread-link"
        onRender={() => {
          renders += 1;
        }}
      >
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={HERE}
          link={link}
          label={null}
        />
      </Profiler>
    </RegistryContext>,
  );

  // Saved but disconnected, with a peer link: starts as a read-only linked button.
  await expect.element(screen.getByRole("button", { name: "Thread, Saved thread" })).toBeVisible();
  renders = 0;

  // An unrelated environment is added, then connects.
  await act(() => {
    registry.set(state.catalogAtom!, {
      isReady: true,
      entries: makeCatalogEntries([
        ["environment", "Here"],
        ["remote", "Remote"],
        ["saved-vm", "Saved VM"],
        ["other-env", "Other"],
      ]),
    });
  });
  await act(() => {
    registry.set(
      state.phasesAtom!,
      makePhases([
        ["environment", "connected"],
        ["remote", "connected"],
        ["saved-vm", "disconnected"],
        ["other-env", "connected"],
      ]),
    );
  });
  // Target environment transitions between two non-connected phases: still disconnected.
  await act(() => {
    registry.set(
      state.phasesAtom!,
      makePhases([
        ["environment", "connected"],
        ["remote", "connected"],
        ["saved-vm", "reconnecting"],
      ]),
    );
  });
  expect(renders).toBe(0);

  // Target environment connects: switches from linked read button to direct thread link.
  await act(() => {
    registry.set(
      state.phasesAtom!,
      makePhases([
        ["environment", "connected"],
        ["remote", "connected"],
        ["saved-vm", "connected"],
      ]),
    );
  });
  await expect.element(screen.getByRole("link", { name: "Thread, Saved thread" })).toBeVisible();
  expect(renders).toBeGreaterThan(0);
});

it("becomes unreachable when its target environment is removed", async () => {
  const { registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const link = {
    environmentId: EnvironmentId.make("saved-vm"),
    threadId: ThreadId.make("there"),
  };
  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink environmentId={environmentId} threadRef={HERE} link={link} label={null} />
    </RegistryContext>,
  );

  // Saved in catalog (no peer links, metadata lookup still pending): stays a thread link.
  await expect.element(screen.getByRole("link", { name: "Thread, Thread" })).toBeVisible();

  // Removed from catalog: becomes unreachable and renders the unresolved chip.
  await act(() => {
    registry.set(state.catalogAtom!, {
      isReady: true,
      entries: makeCatalogEntries([
        ["environment", "Here"],
        ["remote", "Remote"],
      ]),
    });
  });
  await expect
    .element(screen.getByRole("link", { name: "Thread, Thread" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByText("Thread on another machine", { exact: true }))
    .toBeVisible();
});
