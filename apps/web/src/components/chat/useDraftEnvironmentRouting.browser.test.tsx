import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { chooseLoadBalancedEnvironment } from "@t3tools/shared/loadBalancing";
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
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { draftFanoutSelectionsAtom } from "./chatViewSend";

const resources = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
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
  cloneProjectOverSsh:
    vi.fn<
      (
        project: EnvironmentProject,
        target: { readonly environmentId: EnvironmentId },
        options?: { readonly onStarted?: (projectId: ProjectId) => void },
      ) => Promise<ProjectId>
    >(),
}));
// The machines each environment links to, as the composer's send guard reads them.
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: (environmentId: EnvironmentId | null) =>
    (environmentId && resources.links.get(environmentId)) || new Map(),
}));
vi.mock("../../lib/addProjectToMachine", () => ({
  cloneProjectOverSsh: resources.cloneProjectOverSsh,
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
  resources.refreshSelection.mockReset();
  resources.listRefs.mockReset();
  resources.cloneProjectOverSsh.mockReset();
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
    cloneTargets: [],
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
    loadBalancingSettings: { loadBalancingWeights: {} },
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

it.each([false, true])(
  "moves an automatic draft off an offline machine (higher-ranked clone target: %s)",
  async (hasCloneTarget) => {
    const { a, b, draftId, input, store } = setup();
    const c = EnvironmentId.make("machine-c");
    const preferred = {
      ...input,
      loadBalancingSettings: { loadBalancingWeights: { [a]: 100, [c]: 75 } },
    };
    if (hasCloneTarget) {
      preferred.cloneTargets = [{ environmentId: c, label: "Machine C", machine: "desktop" }];
      preferred.environmentById = new Map(input.environmentById).set(c, {
        ...input.environmentById.get(b)!,
        environmentId: c,
        label: "Machine C",
      });
      preferred.providersByEnvironment = new Map(input.providersByEnvironment).set(
        c,
        input.providersByEnvironment.get(b)!,
      );
    }
    await using screen = await render(<Harness input={preferred} />);
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
    await screen.rerender(<Harness input={withOfflineMachine(preferred, a)} />);
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: b,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: b,
    });
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
    expect(resources.cloneProjectOverSsh).not.toHaveBeenCalled();
  },
);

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
      {[...input.logicalProjectEnvironments, ...input.cloneTargets].map(({ environmentId }) => (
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
        input={{ ...props, loadBalancingSettings: { loadBalancingWeights: { [a]: 100 } } }}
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

it("starts a project's thread on its only machine when no other can take it", async () => {
  const { a, b, draftId, input, store } = setup();
  store.setDraftThreadContext(draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: null,
  });
  const stays: typeof input = {
    ...input,
    logicalProjectEnvironments: input.logicalProjectEnvironments.slice(0, 1),
    cloneTargets: [{ environmentId: b, label: b, machine: "desktop" }],
    loadBalancingSettings: { loadBalancingWeights: { [a]: 0, [b]: 0 } },
  };
  const prepared = vi.fn<NonNullable<HarnessProps["onPrepared"]>>();
  await using screen = await render(
    <Harness
      input={{ ...stays, draftThread: store.getDraftSession(draftId) }}
      onPrepared={prepared}
    />,
  );
  expect(store.getDraftSession(draftId)?.loadBalancedEnvironmentId).toBe(a);
  await screen.rerender(
    <Harness
      input={{ ...stays, draftThread: store.getDraftSession(draftId) }}
      onPrepared={prepared}
    />,
  );
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => prepared.mock.calls).toEqual([[true]]);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  expect(resources.cloneProjectOverSsh).not.toHaveBeenCalled();
});

it("sends from the draft's own machine when Auto may use none of the project's", async () => {
  const { a, b, draftId, input, store } = setup();
  store.setDraftThreadContext(draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: null,
  });
  const prepared = vi.fn<NonNullable<HarnessProps["onPrepared"]>>();
  await using screen = await render(
    <Harness
      input={{
        ...input,
        loadBalancingSettings: { loadBalancingWeights: { [a]: 0, [b]: 0 } },
        draftThread: store.getDraftSession(draftId),
      }}
      onPrepared={prepared}
    />,
  );
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => prepared.mock.calls).toEqual([[true]]);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

it.each(["another machine", "the picked machine", "the last alternative"])(
  "still sends when %s drops out while Auto chooses",
  async (gone) => {
    const { a, b, draftId, input, store } = setup();
    const prepared = vi.fn<NonNullable<HarnessProps["onPrepared"]>>();
    await using screen = await render(<Harness input={input} onPrepared={prepared} />);
    resources.refreshSelection.mockImplementation(async () => {
      const left = {
        ...withOfflineMachine(input, b),
        automaticEnvironment: gone !== "the last alternative",
      };
      await screen.rerender(<Harness input={left} onPrepared={prepared} />);
      return gone === "another machine" ? a : b;
    });
    await screen.getByRole("button", { name: "Send" }).click();
    await expect.poll(() => prepared.mock.calls).toEqual([[true]]);
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  },
);

it("still sends a fresh draft whose base arrives while Auto chooses", async () => {
  const { a, draftId, input, store } = setup();
  store.clearDraftThread(draftId);
  store.setProjectDraftThreadId(scopeProjectRef(a, input.draftThread!.projectId), draftId, {
    envMode: "worktree",
  });
  const prepared = vi.fn<NonNullable<HarnessProps["onPrepared"]>>();
  await using screen = await render(
    <Harness
      input={{
        ...input,
        draftThread: store.getDraftSession(draftId),
        sendInFlightRef: { current: true },
      }}
      onPrepared={prepared}
    />,
  );
  expect(store.getDraftSession(draftId)?.loadBalancedEnvironmentId).toBeUndefined();
  resources.refreshSelection.mockImplementation(async () => {
    store.setDraftThreadContext(draftId, { branch: "main", environmentSelection: "auto" });
    return a;
  });
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => prepared.mock.calls).toEqual([[true]]);
  expect(store.getDraftSession(draftId)?.branch).toBe("main");
});

it("still sends when the picked machine drops out while its branches are read", async () => {
  const { a, b, draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
    workspaceExplicit: true,
  });
  const auto = { ...input, draftThread: store.getDraftSession(draftId) };
  const prepared = vi.fn<NonNullable<HarnessProps["onPrepared"]>>();
  await using screen = await render(<Harness input={auto} onPrepared={prepared} />);
  resources.beforeRefs.mockImplementation(() =>
    screen.rerender(<Harness input={withOfflineMachine(auto, b)} onPrepared={prepared} />),
  );
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => prepared.mock.calls).toEqual([[true]]);
  expect(store.getDraftSession(draftId)).toMatchObject({ environmentId: a, branch: "main" });
});

it("sends work that needs a Mac to a Mac", async () => {
  const { a, draftId, input, store } = setup();
  store.setPrompt(draftId, "Fix the iOS build");
  const environmentById = new Map(input.environmentById).set(a, {
    ...input.environmentById.get(a)!,
    serverConfig: { environment: { platform: { os: "darwin" } } } as never,
  });
  await using screen = await render(<Harness input={{ ...input, environmentById }} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => resources.refreshSelection.mock.calls).toEqual([[[a]]]);
});

it.each(["manual", "attachments", "promoted"] as const)(
  "keeps the machine for %s drafts",
  async (kind) => {
    const { a, draftId, input, store } = setup();
    if (kind === "manual") store.setDraftThreadContext(draftId, { environmentSelection: "manual" });
    const guardedInput = {
      ...input,
      automaticEnvironment: kind !== "manual",
      composerHasAttachments: kind === "attachments",
      draftThread:
        kind === "promoted"
          ? {
              ...input.draftThread!,
              promotedTo: { environmentId: a, threadId: input.draftThread!.threadId },
            }
          : input.draftThread,
    };
    await using screen = await render(<Harness input={withOfflineMachine(guardedInput, a)} />);
    await screen.getByRole("button", { name: "Send" }).click();
    expect(resources.refreshSelection).not.toHaveBeenCalled();
    expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  },
);

it("routes to a machine that reads the other attached threads through a link", async () => {
  const { a, b, draftId, input, store } = setup();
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
  { envMode: "local", branch: "source-only", readable: true, expected: "remote-base" },
  { envMode: "local", branch: "shared", readable: true, expected: "shared" },
  { envMode: "local", branch: "shared", readable: false, expected: null },
  { envMode: "worktree", branch: "shared", readable: false, expected: "shared" },
] as const)(
  "sends a $envMode draft on $branch to a machine with branches readable: $readable on base $expected",
  async ({ envMode, branch, readable, expected }) => {
    const { a, b, draftId, input, store } = fanoutSetup();
    store.setDraftThreadContext(draftId, {
      envMode,
      branch,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: a,
    });
    if (readable)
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
  },
);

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

it("clones the project onto a machine without it and moves the draft there", async () => {
  const { a, draftId, input, store } = fanoutSetup();
  const c = EnvironmentId.make("machine-c");
  const cloned = ProjectId.make("cloned-project");
  resources.cloneProjectOverSsh.mockImplementation(async (_project, _target, options) => {
    options?.onStarted?.(cloned);
    return cloned;
  });
  await using screen = await render(
    <Harness
      input={{
        ...input,
        automaticEnvironment: false,
        draftThread: store.getDraftSession(draftId),
        cloneTargets: [{ environmentId: c, label: "Machine C", machine: "desktop" }],
      }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${c}` }).click();
  await expect.element(screen.getByText(c)).toBeInTheDocument();
  expect(resources.cloneProjectOverSsh).toHaveBeenCalledWith(
    expect.objectContaining({ environmentId: a, id: input.draftThread!.projectId }),
    expect.objectContaining({ environmentId: c }),
    expect.anything(),
  );
  expect(store.getDraftSession(draftId)?.projectId).toBe(cloned);
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
});

it("sends once the clone has made its machine the project's first", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: input.draftThread!.environmentId,
  });
  const cloned = ProjectId.make("cloned-project");
  const [source, target] = input.logicalProjectEnvironments;
  const draftThread = store.getDraftSession(draftId);
  const prepared = vi.fn<NonNullable<HarnessProps["onPrepared"]>>();
  await using screen = await render(
    <Harness
      input={{
        ...input,
        draftThread,
        logicalProjectEnvironments: [{ ...source!, isPrimary: false }],
        cloneTargets: [target!],
      }}
      onPrepared={prepared}
    />,
  );
  resources.cloneProjectOverSsh.mockImplementation(async () => {
    await screen.rerender(
      <Harness
        input={{
          ...input,
          draftThread,
          logicalProjectEnvironments: [
            { ...target!, projectId: cloned, isPrimary: true },
            { ...source!, isPrimary: false },
          ],
        }}
        onPrepared={prepared}
      />,
    );
    return cloned;
  });
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => prepared.mock.calls).toEqual([[true]]);
  expect(store.getDraftSession(draftId)).toMatchObject({ environmentId: b, projectId: cloned });
});

it("does not clone onto a machine whose own checkout is not grouped with the project", async () => {
  const { a, b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) => ({
    ...project,
    repositoryIdentity: {
      canonicalKey: "github.com/octocat/hello-world",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:octocat/Hello-World.git",
      },
    },
  }));
  store.setDraftThreadContext(draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  await using screen = await render(
    <Harness
      input={{
        ...input,
        draftThread: store.getDraftSession(draftId),
        logicalProjectEnvironments: input.logicalProjectEnvironments.slice(0, 1),
        cloneTargets: [{ environmentId: b, label: b, machine: "desktop" }],
      }}
    />,
  );
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => resources.refreshSelection.mock.calls).toEqual([[[a]]]);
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

it.each([
  { destination: ["main"], expected: "main" },
  { destination: [], expected: "origin/release/next" },
])(
  "switches by hand to base $expected when the destination lists $destination",
  async ({ destination, expected }) => {
    const { b, draftId, input, store } = fanoutSetup();
    resources.refs = destination.map((name) => ({
      name,
      current: true,
      isDefault: true,
      worktreePath: null,
    }));
    store.setDraftThreadContext(draftId, {
      envMode: "worktree",
      workspaceExplicit: true,
      branch: "origin/release/next",
    });
    await using screen = await render(
      <Harness
        input={{
          ...input,
          automaticEnvironment: false,
          draftThread: store.getDraftSession(draftId),
        }}
      />,
    );
    await screen.getByRole("button", { name: `Switch to ${b}` }).click();
    await expect.element(screen.getByText(b)).toBeInTheDocument();
    expect(store.getDraftSession(draftId)?.branch).toBe(expected);
  },
);

it("keeps a remote base the user picked when the draft switches to Auto balance", async () => {
  const { draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, { envMode: "worktree", branch: "origin/release/next" });
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await screen.getByRole("button", { name: "Auto balance" }).click();
  expect(store.getDraftSession(draftId)?.branch).toBe("origin/release/next");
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
        loadBalancingSettings: { loadBalancingWeights: { [b]: 100 } },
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
