import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { chooseLoadBalancedEnvironment } from "@t3tools/client-runtime/load-balancing";
import * as Option from "effect/Option";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsInput, VcsRef } from "@t3tools/contracts/git";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentPresentation } from "../../state/environments";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  DraftId,
  isAutomaticDraftEnvironment,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { draftFanoutSelectionsAtom } from "./chatViewSend";

const resources = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
  canOperate: true,
  refs: [] as VcsRef[],
  refsEnvironment: "machine-b",
  listRefs: vi.fn(),
  beforeRefs: vi.fn<() => Promise<void>>(),
  projectListeners: new Set<(projects: readonly EnvironmentProject[]) => void>(),
  getProjectFileQueryAtom:
    vi.fn<
      (
        environmentId: EnvironmentId,
        root: string,
      ) => Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, never>>
    >(),
  refreshSelection: vi.fn<(ids: readonly EnvironmentId[]) => Promise<EnvironmentId | null>>(),
  links: new Map<EnvironmentId, ReadonlyMap<EnvironmentId, string>>(),
}));
// The machines each environment links to, as the composer's send guard reads them.
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: (environmentId: EnvironmentId | null) =>
    (environmentId && resources.links.get(environmentId)) || new Map(),
}));
vi.mock("../../hooks/useLoadBalancedEnvironment", () => ({
  useLoadBalancedEnvironment: (
    ids: readonly EnvironmentId[],
    weights: Readonly<Record<string, number>>,
  ) => ({
    pending: false,
    failed: false,
    environmentId: chooseLoadBalancedEnvironment(
      ids.map((environmentId) => ({
        environmentId,
        weight: weights[environmentId] ?? 50,
        resources: {
          sampledAt: 100_000,
          cpuUtilization: 0.2,
          cpuCount: 8,
          availableMemoryBytes: 8000,
          totalMemoryBytes: 16000,
        },
      })),
      100_000,
    ),
    refresh: () => {},
    refreshSelection: resources.refreshSelection,
  }),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => resources.projects,
  readProjects: () => resources.projects,
  subscribeProjects: (listener: (projects: readonly EnvironmentProject[]) => void) => {
    resources.projectListeners.add(listener);
    return () => resources.projectListeners.delete(listener);
  },
  readThreadShells: () => [],
  readProject: (ref: { environmentId: EnvironmentId; projectId: ProjectId }) =>
    resources.projects.find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    ) ?? null,
}));
vi.mock("../../hooks/useScratchProject", () => ({ useScratchProject: () => ({}) }));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => resources.canOperate,
  useEnvironmentScope: () => resources.canOperate,
}));

vi.mock(import("../../state/vcs"), async (original) => {
  const { vcsEnvironment } = await original();
  const Effect = await import("effect/Effect");
  return {
    vcsEnvironment: {
      ...vcsEnvironment,
      listRefs: resources.listRefs,
      readRefs: {
        ...vcsEnvironment.readRefs,
        run: (
          _registry,
          {
            environmentId,
            input,
          }: {
            environmentId: EnvironmentId;
            input: VcsListRefsInput;
          },
        ) =>
          Effect.promise(async () => {
            await resources.beforeRefs();
            const refs =
              environmentId === resources.refsEnvironment
                ? resources.refs.filter((ref) => {
                    if (
                      !input.includeMatchingRemoteRefs &&
                      ref.isRemote &&
                      resources.refs.some(
                        (local) => !local.isRemote && ref.name === `origin/${local.name}`,
                      )
                    )
                      return false;
                    return !input.query || ref.name.includes(input.query);
                  })
                : [];
            return {
              refs,
              isRepo: true,
              hasPrimaryRemote: false,
              nextCursor: null,
              totalCount: refs.length,
            };
          }),
      },
    },
  };
});
vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  getProjectFileQueryAtom: resources.getProjectFileQueryAtom,
}));

function projectFileResult(contents: string) {
  return AsyncResult.success<ProjectReadFileResult>({
    relativePath: "t3.json",
    byteLength: new TextEncoder().encode(contents).byteLength,
    contents,
    truncated: false,
  });
}

function projectFileAtom(contents: string) {
  return Atom.make(projectFileResult(contents));
}

function holdProjectFile() {
  const pending = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
    AsyncResult.initial(),
  );
  resources.getProjectFileQueryAtom.mockReturnValue(pending);
  return (contents: string) => appAtomRegistry.set(pending, projectFileResult(contents));
}

function setup() {
  resources.canOperate = true;
  resources.refreshSelection.mockReset();
  resources.listRefs.mockReset();
  resources.getProjectFileQueryAtom.mockReset().mockReturnValue(projectFileAtom("{}"));
  resources.refs = [];
  resources.refsEnvironment = "machine-b";
  resources.beforeRefs.mockReset().mockResolvedValue(undefined);
  resources.projects = [];
  resources.projectListeners.clear();
  resources.links.clear();
  const a = EnvironmentId.make("machine-a");
  const b = EnvironmentId.make("machine-b");
  const draftId = DraftId.make("fresh-routing-draft");
  const projectId = ProjectId.make("project");
  const store = useComposerDraftStore.getState();
  store.clearDraftThread(draftId);
  store.setProjectDraftThreadId(scopeProjectRef(a, projectId), draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  store.setPrompt(draftId, "Keep this prompt");
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    version: null,
    checkedAt: "2026-11-10T01:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const input: Parameters<typeof useDraftEnvironmentRouting>[0] = {
    draftId,
    draftThread: store.getDraftSession(draftId),
    envLocked: false,
    automaticEnvironment: true,
    logicalProjectEnvironments: [a, b].map((environmentId) => ({
      environmentId,
      projectId,
      label: environmentId,
      isPrimary: environmentId === a,
      machine: "desktop",
    })),
    environmentById: new Map(
      [a, b].map((id): [EnvironmentId, EnvironmentPresentation] => [
        id,
        {
          environmentId: id,
          label: id,
          displayUrl: null,
          relayManaged: false,
          pinned: false,
          entry: {
            target: new PrimaryConnectionTarget({
              environmentId: id,
              label: id,
              httpBaseUrl: "http://localhost:3000",
              wsBaseUrl: "ws://localhost:3000",
            }),
            profile: Option.none(),
            enabled: true,
          },
          connection: { phase: "connected", error: null, traceId: null },
          refusedRouteIds: [],
          serverConfig: null,
        },
      ]),
    ),
    providersByEnvironment: new Map([a, b].map((id) => [id, [provider]])),
    loadBalancingSettings: { loadBalancingEnabled: true, loadBalancingWeights: {} },
    referencedThreadContexts: [],
    activeProviderInstanceId: provider.instanceId,
    selectedProvider: provider.driver,
    composerHasAttachments: false,
    activeProjectKey: "project",
    activeProjectIsScratch: false,
    projectGroupingSettings: DEFAULT_UNIFIED_SETTINGS,
    sendInFlightRef: { current: false },
  };
  resources.refreshSelection.mockImplementation(async (ids) => (ids.includes(b) ? b : null));
  return { a, b, draftId, input, store };
}

function withOfflineMachine(
  input: Parameters<typeof useDraftEnvironmentRouting>[0],
  id: EnvironmentId,
) {
  const environmentById = new Map(input.environmentById);
  const machine = environmentById.get(id)!;
  environmentById.set(id, { ...machine, connection: { ...machine.connection, phase: "offline" } });
  return { ...input, environmentById };
}

it("moves an automatic draft off the preferred machine when it goes offline", async () => {
  const { a, b, draftId, input, store } = setup();
  const preferred = {
    ...input,
    loadBalancingSettings: { loadBalancingEnabled: true, loadBalancingWeights: { [a]: 100 } },
  };
  await using screen = await render(<Harness input={preferred} />);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  await screen.rerender(<Harness input={withOfflineMachine(preferred, a)} />);
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentId: b,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: b,
  });
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
});

interface HarnessProps {
  input: Parameters<typeof useDraftEnvironmentRouting>[0];
  onPrepared?: (ready: boolean | "changed" | null) => void;
}

function Harness(props: HarnessProps) {
  return (
    <AppAtomRegistryProvider>
      <RoutingProbe {...props} />
    </AppAtomRegistryProvider>
  );
}

function RoutingProbe({ input, onPrepared }: HarnessProps) {
  const routing = useDraftEnvironmentRouting(input);
  const draft = useComposerDraftStore((state) => state.getDraftSession(input.draftId!));
  const selections = useAtomValue(
    draftFanoutSelectionsAtom(
      scopedThreadKey(scopeThreadRef(draft!.environmentId, draft!.threadId)),
    ),
  );
  return (
    <>
      <output>
        {selections?.map((selection) => selection.model).join(", ") ?? "single model"}
      </output>
      {input.logicalProjectEnvironments.map(({ environmentId }) => (
        <button
          key={environmentId}
          onClick={() => routing.onEnvironmentChangeStable(environmentId)}
        >
          Switch to {environmentId}
        </button>
      ))}
      <span>{draft?.environmentId}</span>
      <button onClick={routing.onAutoEnvironmentStable}>Auto balance</button>
      <button
        disabled={routing.isEnvironmentChanging}
        onClick={async () => {
          const ready = await routing.refreshBeforeSend();
          onPrepared?.(ready);
        }}
      >
        Send
      </button>
    </>
  );
}

it.each([
  { picked: null, base: "trunk", auto: false, expected: true },
  { picked: "trunk", base: "trunk", auto: false, expected: true },
  { picked: "chosen", base: "trunk", auto: false, expected: "changed" },
  { picked: "chosen", base: "trunk", auto: true, expected: "changed" },
  { picked: "chosen", base: null, auto: false, expected: true },
  { picked: "chosen", base: null, auto: true, expected: true },
])(
  "checks a concurrent pick of $picked against base $base (auto: $auto)",
  async ({ picked, base, auto, expected }) => {
    const { a, draftId, input, store } = fanoutSetup();
    store.setDraftThreadContext(draftId, {
      branch: null,
      environmentSelection: auto ? "auto" : "manual",
    });
    const page = Atom.make<AsyncResult.AsyncResult<{ refs: VcsRef[] }>>(AsyncResult.initial());
    resources.listRefs.mockReturnValue(page);
    const prepared = vi.fn();
    const props = {
      ...input,
      automaticEnvironment: false,
      draftThread: store.getDraftSession(draftId),
    };
    await using screen = await render(<Harness input={props} onPrepared={prepared} />);
    await screen.getByRole("button", { name: "Send" }).click();
    expect(prepared).not.toHaveBeenCalled();
    if (picked) await act(async () => store.setDraftThreadContext(draftId, { branch: picked }));
    await screen.rerender(
      <Harness
        input={{
          ...props,
          loadBalancingSettings: {
            loadBalancingEnabled: false,
            loadBalancingWeights: { [a]: 100 },
          },
        }}
        onPrepared={prepared}
      />,
    );
    await act(async () =>
      appAtomRegistry.set(
        page,
        AsyncResult.success({
          refs: base ? [{ name: base, current: true, isDefault: true, worktreePath: null }] : [],
        }),
      ),
    );
    await vi.waitFor(() => expect(prepared).toHaveBeenCalledWith(expected));
    expect(store.getDraftSession(draftId)).toMatchObject({
      branch: picked ?? base,
      environmentId: a,
      environmentSelection: "manual",
    });
    expect(resources.refreshSelection).not.toHaveBeenCalled();
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
  },
);

it("sends a fresh draft when the picker fills its base during the wait", async () => {
  const { a, draftId, input, store } = fanoutSetup();
  store.clearDraftThread(draftId);
  store.setProjectDraftThreadId(scopeProjectRef(a, input.draftThread!.projectId), draftId, {
    envMode: "worktree",
  });
  const page = Atom.make<AsyncResult.AsyncResult<{ refs: VcsRef[] }>>(AsyncResult.initial());
  resources.listRefs.mockReturnValue(page);
  const prepared = vi.fn();
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
      onPrepared={prepared}
    />,
  );
  await screen.getByRole("button", { name: "Send" }).click();
  expect(prepared).not.toHaveBeenCalled();
  await act(async () =>
    store.setDraftThreadContext(draftId, { branch: "main", environmentSelection: "auto" }),
  );
  await act(async () =>
    appAtomRegistry.set(
      page,
      AsyncResult.success({
        refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
      }),
    ),
  );
  await vi.waitFor(() => expect(prepared).toHaveBeenCalled());
  expect(prepared).toHaveBeenCalledWith(true);
});

it("keeps a base picked before the draft rerenders", async () => {
  const { draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, { branch: null });
  const props = {
    ...input,
    automaticEnvironment: false,
    draftThread: store.getDraftSession(draftId),
  };
  const prepared = vi.fn();
  await using screen = await render(<Harness input={props} onPrepared={prepared} />);
  await act(async () => store.setDraftThreadContext(draftId, { branch: "chosen" }));
  await screen.getByRole("button", { name: "Send" }).click();
  expect(prepared).toHaveBeenCalledWith(null);
  expect(store.getDraftSession(draftId)?.branch).toBe("chosen");
});

it("honors a project default applied before the draft rerenders for send", async () => {
  const { a, draftId, input, store } = setup();
  await using screen = await render(<Harness input={input} />);
  await act(() =>
    store.setDraftThreadContext(draftId, { environmentSelection: "project-default" }),
  );
  await screen.getByRole("button", { name: "Send" }).click();
  expect(resources.refreshSelection).not.toHaveBeenCalled();
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

function lateDefaultSetup(automaticEnvironment: boolean) {
  const routing = fanoutSetup();
  const { a, b, draftId, store, input } = routing;
  resources.projects = resources.projects.map((project) => ({
    ...project,
    repositoryIdentity: {
      canonicalKey: "repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://example.com/repo.git",
      },
    },
  }));
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    branch: "auto-filled",
    environmentSelection: "auto",
    loadBalancedEnvironmentId: automaticEnvironment ? a : null,
  });
  return {
    ...routing,
    input: {
      ...input,
      automaticEnvironment,
      loadBalancingSettings: {
        ...input.loadBalancingSettings,
        loadBalancingEnabled: automaticEnvironment,
      },
      draftThread: store.getDraftSession(draftId),
      projectDefaultEnvironmentIds: { repo: b },
    },
  };
}

it.each([false, true])(
  "moves the open draft to the default as its provider becomes ready with balancing %s",
  async (balance) => {
    const { a, b, draftId, store, input, selectionsOn } = lateDefaultSetup(balance);
    resources.getProjectFileQueryAtom.mockReturnValue(
      projectFileAtom('{"defaultThreadEnvMode":"worktree"}'),
    );
    await using screen = await render(<Harness input={withOfflineMachine(input, b)} />);
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    const providers = new Map(input.providersByEnvironment);
    providers.set(b, [{ ...providers.get(b)![0]!, instanceId: ProviderInstanceId.make("other") }]);
    await screen.rerender(<Harness input={{ ...input, providersByEnvironment: providers }} />);
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    await screen.rerender(<Harness input={input} />);
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: b,
      environmentSelection: "project-default",
      loadBalancedEnvironmentId: null,
      branch: null,
      envMode: "worktree",
    });
    await expect.element(screen.getByText(b)).toBeInTheDocument();
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
    expect(appAtomRegistry.get(selectionsOn(b))).toEqual(appAtomRegistry.get(selectionsOn(a)));
  },
);

it.each([
  { pick: "unchanged", selection: "project-default", branch: "main" },
  { pick: "another base", selection: "manual", branch: "chosen" },
  { pick: "same machine", selection: "manual", branch: "main" },
  { pick: "Auto balance", selection: "user-auto", branch: "main" },
])(
  "resumes a send after checking the destination worktree base with $pick",
  async ({ pick, selection, branch }) => {
    const balance = pick === "another base" || pick === "same machine";
    const { a, b, draftId, store, input } = lateDefaultSetup(balance);
    store.setDraftThreadContext(draftId, {
      envMode: "worktree",
      workspaceExplicit: true,
      branch: "source-only",
      environmentSelection: "auto",
    });
    resources.refs = [{ name: "main", current: true, isDefault: true, worktreePath: null }];
    const refs = Promise.withResolvers<void>();
    resources.beforeRefs.mockReturnValueOnce(refs.promise);
    const routing = balance
      ? withOfflineMachine({ ...input, projectDefaultEnvironmentIds: {} }, a)
      : input;
    await using screen = await render(
      <Harness input={{ ...routing, draftThread: store.getDraftSession(draftId) }} />,
    );
    await expect.element(screen.getByText(b)).toBeInTheDocument();
    if (pick === "another base") {
      await act(() => store.setDraftThreadContext(draftId, { branch: "chosen" }));
    } else if (pick === "same machine") {
      await screen.getByRole("button", { name: `Switch to ${b}` }).click();
      await expect.element(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    } else if (pick === "Auto balance") {
      await screen.getByRole("button", { name: "Auto balance" }).click();
    }
    const waitingSend = readPendingWorkspaceDefault(draftId);
    expect(waitingSend).not.toBeNull();
    await act(async () => {
      refs.resolve();
      await waitingSend;
    });
    await expect(waitingSend).resolves.toBe(true);
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: b,
      environmentSelection: selection,
      branch,
    });
  },
);

it.each([false, true])(
  "uses a newly connected default at send with balancing %s",
  async (balance) => {
    const { a, b, draftId, store, input, selectionsOn } = lateDefaultSetup(balance);
    resources.refreshSelection.mockResolvedValue(a);
    const onPrepared = vi.fn();
    await using screen = await render(<Harness input={withOfflineMachine(input, b)} />);
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    // The session grants access just before send, ahead of the next render.
    resources.canOperate = false;
    await screen.rerender(<Harness input={input} onPrepared={onPrepared} />);
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    resources.canOperate = true;
    await screen.getByRole("button", { name: "Send" }).click();
    await vi.waitFor(() => expect(onPrepared).toHaveBeenCalled());
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: b,
      environmentSelection: "project-default",
      loadBalancedEnvironmentId: null,
      branch: null,
    });
    expect(resources.refreshSelection).not.toHaveBeenCalled();
    expect(onPrepared).toHaveBeenCalledWith(true);
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
    expect(appAtomRegistry.get(selectionsOn(b))).toEqual(appAtomRegistry.get(selectionsOn(a)));
  },
);

it("abandons a default removed during the destination workspace lookup", async () => {
  const { a, draftId, store, input } = lateDefaultSetup(true);
  const resolveFile = holdProjectFile();
  const onPrepared = vi.fn();
  resources.canOperate = false;
  await using screen = await render(<Harness input={input} onPrepared={onPrepared} />);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  resources.canOperate = true;
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(resources.getProjectFileQueryAtom).toHaveBeenCalled());
  await screen.rerender(
    <Harness input={{ ...input, projectDefaultEnvironmentIds: {} }} onPrepared={onPrepared} />,
  );
  await act(async () => resolveFile("{}"));
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalled());
  expect(onPrepared).toHaveBeenCalledWith("changed");
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

it("refreshes a stored automatic choice before sending an unsent draft", async () => {
  const { a, b, draftId, input, store } = fanoutSetup();
  resources.refs = [{ name: "main", current: true, isDefault: true, worktreePath: null }];
  const selections = ["model-a", "model-b"].map((model) =>
    createModelSelection(ProviderInstanceId.make("codex"), model),
  );
  const threadId = input.draftThread!.threadId;
  const destinationSelections = draftFanoutSelectionsAtom(
    scopedThreadKey(scopeThreadRef(b, threadId)),
  );
  appAtomRegistry.set(destinationSelections, null);
  appAtomRegistry.set(
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(a, threadId))),
    selections,
  );
  store.setDraftThreadContext(draftId, {
    branch: "main",
    envMode: "worktree",
    workspaceExplicit: true,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(resources.refreshSelection).toHaveBeenCalledWith([a, b]);
  expect(store.getDraftSession(draftId)).toMatchObject({
    loadBalancedEnvironmentId: b,
    branch: "main",
    envMode: "worktree",
  });
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
  expect(appAtomRegistry.get(destinationSelections)).toEqual(selections);
});

it.each([false, true])(
  "leaves an offline project default and returns when it reconnects with balancing %s",
  async (balance) => {
    const { a, b, draftId, store, input } = lateDefaultSetup(balance);
    const defaults = { repo: a };
    store.setDraftThreadContext(draftId, {
      environmentSelection: "project-default",
      loadBalancedEnvironmentId: null,
    });
    const current = () => {
      const draftThread = store.getDraftSession(draftId);
      return {
        ...input,
        draftThread,
        automaticEnvironment: balance && isAutomaticDraftEnvironment(draftThread),
        projectDefaultEnvironmentIds: defaults,
        loadBalancingSettings: {
          loadBalancingEnabled: balance,
          loadBalancingWeights: { [b]: 100 },
        },
      };
    };
    await using screen = await render(<Harness input={current()} />);
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    await screen.rerender(<Harness input={withOfflineMachine(current(), a)} />);
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: b,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: balance ? b : null,
    });
    expect(defaults).toEqual({ repo: a });
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
    await screen.rerender(<Harness input={current()} />);
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: a,
      environmentSelection: "project-default",
      loadBalancedEnvironmentId: null,
    });
  },
);

it.each([false, true])(
  "rechecks a disconnected project default when send beats routing with balancing %s",
  async (balance) => {
    const { a, b, draftId, store, input } = lateDefaultSetup(balance);
    store.setDraftThreadContext(draftId, {
      environmentSelection: "project-default",
      loadBalancedEnvironmentId: null,
    });
    const onPrepared = vi.fn();
    const offline = withOfflineMachine(
      {
        ...input,
        automaticEnvironment: false,
        draftThread: store.getDraftSession(draftId),
        projectDefaultEnvironmentIds: { repo: a },
      },
      a,
    );
    resources.canOperate = false;
    await using screen = await render(<Harness input={offline} onPrepared={onPrepared} />);
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    resources.canOperate = true;
    await screen.getByRole("button", { name: "Send" }).click();
    await vi.waitFor(() => expect(onPrepared).toHaveBeenCalled());
    expect(onPrepared).toHaveBeenCalledWith(true);
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: b,
      loadBalancedEnvironmentId: balance ? b : null,
    });
  },
);

it.each(["manual", "filter", "attachments", "promoted"] as const)(
  "keeps the machine for %s drafts",
  async (kind) => {
    const { a, draftId, input, store } = lateDefaultSetup(true);
    if (kind === "manual" || kind === "filter")
      store.setDraftThreadContext(draftId, { environmentSelection: kind });
    const guardedInput = {
      ...input,
      automaticEnvironment: isAutomaticDraftEnvironment(store.getDraftSession(draftId)),
      composerHasAttachments: kind === "attachments",
      draftThread:
        kind === "promoted"
          ? {
              ...input.draftThread!,
              promotedTo: { environmentId: a, threadId: input.draftThread!.threadId },
            }
          : store.getDraftSession(draftId),
    };
    await using screen = await render(<Harness input={withOfflineMachine(guardedInput, a)} />);
    await screen.getByRole("button", { name: "Send" }).click();
    expect(resources.refreshSelection).not.toHaveBeenCalled();
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  },
);

it("routes to a machine that reads the other attached threads through a link", async () => {
  const { a, b, draftId, input, store } = lateDefaultSetup(true);
  resources.links.set(a, new Map([[b, "machine-b"]]));
  resources.refreshSelection.mockImplementation(async (ids) => ids[0] ?? null);
  const onPrepared = vi.fn<NonNullable<HarnessProps["onPrepared"]>>();
  const attached = {
    ...input,
    referencedThreadContexts: [
      threadContextRecord(scopeThreadRef(a, ThreadId.make("thread-on-a")), "On A"),
      threadContextRecord(scopeThreadRef(b, ThreadId.make("thread-on-b")), "On B"),
    ],
  };
  store.addThreadContexts(draftId, attached.referencedThreadContexts);
  await using screen = await render(<Harness input={attached} onPrepared={onPrepared} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalled());
  expect(resources.refreshSelection).toHaveBeenCalledWith([a]);
  expect(onPrepared).toHaveBeenCalledWith(true);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

function fanoutSetup() {
  const routing = setup();
  const { a, b, draftId, input, store } = routing;
  resources.projects = [a, b].map((environmentId) => ({
    environmentId,
    id: input.draftThread!.projectId,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-10T01:00:00.000Z",
    updatedAt: "2026-11-10T01:00:00.000Z",
  }));
  const threadId = input.draftThread!.threadId;
  const selectionsOn = (environmentId: EnvironmentId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
  const models = (...names: string[]) =>
    names.map((model) => createModelSelection(ProviderInstanceId.make("codex"), model));
  appAtomRegistry.set(selectionsOn(b), null);
  appAtomRegistry.set(selectionsOn(a), models("gpt-6.1-sol", "gpt-6.1-luna"));
  store.setDraftThreadContext(draftId, {
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
    branch: "main",
    envMode: "worktree",
  });
  return { ...routing, selectionsOn, models };
}

it.each([
  { branch: "source-only", expected: "remote-base" },
  { branch: "shared", expected: "shared" },
])("sends on a usable destination worktree base from $branch", async ({ branch, expected }) => {
  const { a, b, draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    branch,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  resources.refs = [
    { name: "remote-base", current: true, isDefault: true, worktreePath: null },
    { name: "shared", current: false, isDefault: false, worktreePath: null },
    { name: "release", current: false, isDefault: false, worktreePath: null },
    {
      name: "origin/release",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  const resolveFile = holdProjectFile();
  const onPrepared = vi.fn();
  await using screen = await render(
    <Harness
      input={{ ...input, draftThread: store.getDraftSession(draftId) }}
      onPrepared={onPrepared}
    />,
  );

  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(resources.getProjectFileQueryAtom).toHaveBeenCalled());
  expect(onPrepared).not.toHaveBeenCalled();
  await act(async () => resolveFile('{"defaultThreadEnvMode":"worktree"}'));
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(true));
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentId: b,
    envMode: "worktree",
    branch: expected,
  });
});

it("keeps the selected models when the draft switches machine by hand", async () => {
  const { a, b, draftId, input, store, selectionsOn, models } = fanoutSetup();
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");

  // Changes made on the new machine come back with the draft.
  await act(async () => appAtomRegistry.set(selectionsOn(b), models("gpt-6.1-sol")));
  await screen.getByRole("button", { name: `Switch to ${a}` }).click();
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol", { exact: true })).toBeInTheDocument();
});

it.each([
  { name: "takes the destination default", explicit: false, remoteDefault: true, model: "luna" },
  { name: "keeps a model the user picked", explicit: true, remoteDefault: true, model: "sol" },
])("$name when the draft switches machine by hand", async ({ explicit, remoteDefault, model }) => {
  const { b, draftId, input, store } = fanoutSetup();
  const codex = ProviderInstanceId.make("codex");
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b && remoteDefault
      ? { ...project, defaultModelSelection: createModelSelection(codex, "luna") }
      : project,
  );
  store.setStickyModelSelection(createModelSelection(codex, "sol"));
  store.setModelSelection(draftId, createModelSelection(codex, "sol"), { explicit });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  const draft = store.getComposerDraft(draftId);
  expect(draft?.activeProvider).toBe(codex);
  expect(draft?.modelSelectionByProvider[codex]?.model).toBe(model);
  expect(draft?.modelSelectionExplicit === true).toBe(explicit);
});

it("takes the destination's default workspace when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // The source's own default, never picked by the user.
  store.setDraftThreadContext(draftId, { envMode: "local", startFromOrigin: false });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
});

it("keeps a workspace the user picked when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // Picked by hand, even though it is also the source's default.
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    startFromOrigin: false,
    workspaceExplicit: true,
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("local");
});

it("keeps a remote base the user picked when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.refs = [
    { name: "main", current: true, isDefault: true, worktreePath: null },
    {
      name: "origin/release/next",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  // New worktree picked by hand, so the destination's default workspace does not apply.
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    workspaceExplicit: true,
    branch: "origin/release/next",
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.branch).toBe("origin/release/next");
});

it("takes the destination's default base when the picked one is missing there", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.refs = [{ name: "main", current: true, isDefault: true, worktreePath: null }];
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    workspaceExplicit: true,
    branch: "origin/release/next",
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.branch).toBe("main");
});

it("keeps a remote base the user picked when the draft switches to Auto balance", async () => {
  const { a, b, draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, { envMode: "worktree", branch: "origin/release/next" });
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await screen.getByRole("button", { name: "Auto balance" }).click();
  const chosen = store.getDraftSession(draftId);
  expect(chosen).toMatchObject({
    branch: "origin/release/next",
    environmentSelection: "user-auto",
  });
  await screen.rerender(
    <Harness
      input={{
        ...withOfflineMachine(input, a),
        draftThread: chosen,
        automaticEnvironment: isAutomaticDraftEnvironment(chosen),
      }}
    />,
  );
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentSelection: "user-auto",
    loadBalancedEnvironmentId: b,
  });
});

it("keeps a remote base the user picked when Auto balance moves the draft to another machine", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) => ({
    ...project,
    defaultThreadEnvMode: "worktree" as const,
  }));
  resources.refs = [
    { name: "main", current: true, isDefault: true, worktreePath: null },
    {
      name: "origin/release/next",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  // Worktree mode is the project's default; only the base was picked by hand.
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    branch: "origin/release/next",
    environmentSelection: "auto",
    loadBalancedEnvironmentId: null,
  });
  await using screen = await render(
    <Harness
      input={{
        ...input,
        loadBalancingSettings: { loadBalancingEnabled: true, loadBalancingWeights: { [b]: 100 } },
        draftThread: store.getDraftSession(draftId),
      }}
    />,
  );
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect
    .poll(() => store.getDraftSession(draftId))
    .toMatchObject({ environmentId: b, envMode: "worktree", branch: "origin/release/next" });
  // The destination's refs and default workspace settle after the move.
  await vi.waitFor(() => expect(resources.beforeRefs).toHaveBeenCalled());
  await act(async () => {});
  expect(store.getDraftSession(draftId)).toMatchObject({
    envMode: "worktree",
    branch: "origin/release/next",
  });
});
