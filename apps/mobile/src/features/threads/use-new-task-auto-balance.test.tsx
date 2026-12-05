import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { HomeProjectScope } from "../home/homeThreadList";
import { INITIAL_NEW_TASK_FLOW_STATE, type NewTaskFlowState } from "./new-task-flow-state";

const mocks = vi.hoisted(() => ({
  registry: vi.fn(),
  snapshot: vi.fn(),
  updateSettings: vi.fn(),
  access: { a: "granted", b: "granted" } as Record<string, "granted" | "pending" | "denied">,
}));
vi.mock("gt-react-native", () => ({ msg: (value: string) => value }));
vi.mock("../../i18n/messages", () => ({ m: (value: string) => value }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: Atom.Atom<unknown>) => mocks.registry().get(atom),
    refresh: vi.fn(),
  },
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(
    AsyncResult.success({ loadBalancingEnabled: true, loadBalancingWeights: {} }),
  ),
}));
vi.mock("../../state/server", () => {
  const atoms = new Map<string, Atom.Atom<unknown>>();
  // Machine "b" has four times the free CPU of machine "a".
  const free = { a: 0.2, b: 0.8 } as Record<string, number>;
  return {
    serverEnvironment: {
      hostResources: ({ environmentId }: { environmentId: string }) => {
        let atom = atoms.get(environmentId);
        if (!atom) {
          atom = Atom.make(
            AsyncResult.success(
              {
                sampledAt: Date.now(),
                cpuUtilization: 1 - free[environmentId]!,
                cpuCount: 8,
                availableMemoryBytes: 8,
                totalMemoryBytes: 16,
              },
              { timestamp: Date.now() },
            ),
          );
          atoms.set(environmentId, atom);
        }
        return atom;
      },
    },
  };
});
vi.mock("../../state/entities", () => {
  const provider = {
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
  };
  const config = { providers: [provider] };
  return {
    useServerConfigs: () =>
      new Map([
        ["a", config],
        ["b", config],
      ]),
  };
});
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnectionStatus: () => ({
    connectedEnvironments: [
      { environmentId: "a", connectionState: "connected" },
      { environmentId: "b", connectionState: "connected" },
    ],
  }),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  composerContextImportsAtom: Atom.make({}),
  getComposerDraftSnapshot: mocks.snapshot,
  updateComposerDraftSettings: mocks.updateSettings,
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateAtom: (environmentId: string) =>
      Atom.make(
        mocks.access[environmentId] === "pending"
          ? AsyncResult.initial()
          : AsyncResult.success({ environmentId }),
      ),
  },
  sessionHasScope: (result: AsyncResult.Success<{ environmentId: string }>) =>
    mocks.access[result.value.environmentId] === "granted",
}));

const { useNewTaskAutoBalance } = await import("./use-new-task-auto-balance");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = (environmentId: string, workspaceRoot = "/repo") =>
  ({
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(`project-${environmentId}${workspaceRoot.replaceAll("/", "-")}`),
    title: "Repo",
    workspaceRoot,
    repositoryIdentity: { canonicalKey: "github.com/acme/repo", rootPath: "/repo" },
  }) as EnvironmentProject;
const projectA = project("a");
const projectB = project("b");
// A repository group also holds sub-folder projects, listed here before B's root.
const scopes = [
  { projects: [projectA, project("b", "/repo/app"), projectB] } as unknown as HomeProjectScope,
];

async function renderAutoBalance(
  initialFlow: Partial<NewTaskFlowState>,
  draft: {
    readonly attachments: ReadonlyArray<unknown>;
    readonly workspaceSelection?: unknown;
  } = { attachments: [] },
  projectScopes = scopes,
) {
  const registry = AtomRegistry.make();
  mocks.registry.mockReturnValue(registry);
  mocks.updateSettings.mockClear();
  const fullDraft = { text: "hello", ...draft };
  mocks.snapshot.mockReturnValue(fullDraft);
  let flow: NewTaskFlowState = {
    ...INITIAL_NEW_TASK_FLOW_STATE,
    environmentId: projectA.environmentId,
    draftKey: "new-task:1",
    ...initialFlow,
  };
  const carried: EnvironmentProject[] = [];
  let status: string | null = null;
  function Probe() {
    status = useNewTaskAutoBalance({
      allowed: true,
      flow,
      projectScopes,
      selectedProject:
        projectScopes[0]!.projects.find(
          (candidate) =>
            candidate.environmentId === flow.environmentId && candidate.workspaceRoot === "/repo",
        ) ?? null,
      draftKey: flow.draftKey,
      draft: fullDraft as never,
      linkedEnvironments: new Map(),
      selectedModel: null,
      selectedProviderDriver: "codex",
      readFlow: () => flow,
      updateFlow: (patch) => {
        flow = { ...flow, ...patch };
        void Promise.resolve().then(render);
      },
      carryDraftContentTo: (target) => {
        carried.push(target);
        return "new-task:1";
      },
    }).autoBalanceStatus;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe />
      </RegistryContext.Provider>,
    );
  await act(async () => render());
  await act(async () => Promise.resolve());
  return { flow: () => flow, carried, status: () => status, unmount: () => root.unmount() };
}

it("moves a new draft once to the same folder on the machine with the most free resources", async () => {
  const workspaceSelection = {
    mode: "worktree",
    branch: null,
    worktreePath: null,
    startFromOrigin: true,
  };
  const view = await renderAutoBalance({}, { attachments: [], workspaceSelection });
  expect(view.carried).toEqual([projectB]);
  expect(mocks.updateSettings).toHaveBeenCalledWith("new-task:1", { workspaceSelection });
  expect(view.flow()).toMatchObject({
    environmentId: projectB.environmentId,
    loadBalancedEnvironmentId: projectB.environmentId,
  });
  expect(view.status()).toBe("balanced");
  view.unmount();
});

it("leaves a draft on its machine when it may not start threads on the other", async () => {
  mocks.access = { a: "granted", b: "denied" };
  const view = await renderAutoBalance({});
  mocks.access = { a: "granted", b: "granted" };
  expect(view.carried).toEqual([projectA]);
  expect(view.flow().environmentId).toBe(projectA.environmentId);
  view.unmount();
});

it("leaves a draft on the machine the user picked", async () => {
  const view = await renderAutoBalance({ environmentSelection: "manual" });
  expect(view.carried).toEqual([]);
  expect(view.status()).toBeNull();
  view.unmount();
});

it("leaves a draft with attachments on its machine", async () => {
  const view = await renderAutoBalance({}, { attachments: [{ id: "image" }] });
  expect(view.carried).toEqual([]);
  expect(view.status()).toBeNull();
  view.unmount();
});

it("leaves a draft on its machine when the other copy is archived", async () => {
  const archivedB = { ...projectB, archivedAt: "2026-07-02T00:00:00.000Z" };
  const view = await renderAutoBalance({}, undefined, [
    { projects: [projectA, archivedB] } as unknown as HomeProjectScope,
  ]);
  expect(view.carried).toEqual([]);
  expect(view.flow().environmentId).toBe(projectA.environmentId);
  view.unmount();
});
