import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  type ProjectCloneSnapshot,
} from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import "../index.css";

const clone = vi.hoisted(() => vi.fn());
const runCommand = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
const snapshots = vi.hoisted(() => vi.fn<() => ReadonlyArray<ProjectCloneSnapshot>>());

vi.mock(import("../lib/addProjectToMachine"), async (original) => ({
  ...(await original()),
  addProjectToMachine: clone,
}));
vi.mock(import("../state/projectClones"), async (original) => ({
  ...(await original()),
  // Clones land on the target machine only.
  useEnvironmentProjectClones: (environmentId) =>
    environmentId === "environment-2" ? snapshots() : [],
}));

const project = vi.hoisted(() => {
  let value: unknown = null;
  const listeners = new Set<() => void>();
  return {
    // Each test starts from no project and no listeners left by an earlier test.
    setup: (initial: unknown) => {
      value = initial;
      listeners.clear();
    },
    get: () => value,
    set: (next: unknown) => {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock(import("../state/entities"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await original()),
    readProject: (() => project.get()) as never,
    subscribeProject: ((_ref: unknown, listener: (value: unknown) => void) =>
      project.subscribe(() => listener(project.get()))) as never,
    useProject: (() => useSyncExternalStore(project.subscribe, project.get)) as never,
    useThreadShell: (() => ({ projectId: projectRef.projectId })) as never,
    useProjects: () => [targetProject],
  };
});
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      { environmentId: EnvironmentId.make("environment-2") },
      {
        environmentId: EnvironmentId.make("environment-3"),
        serverConfig: {
          environment: {
            platform: { machine: "linux" },
            capabilities: { ignoredFileListing: true, ignoredFileSearch: true },
          },
        },
      },
    ],
  })) as never,
}));
vi.mock(import("../state/projects"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await original();
  const listing = Atom.make(
    AsyncResult.success({ files: [{ path: ".env", byteLength: 12 }], truncated: true }),
  );
  return {
    ...actual,
    projectEnvironment: { ...actual.projectEnvironment, listIgnoredFiles: () => listing },
  };
});
vi.mock(import("../hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => () => undefined) as never,
}));
vi.mock(import("../hooks/useAddProjectTargets"), async (original) => ({
  ...(await original()),
  useAddProjectTargets: () => [
    {
      environmentId: EnvironmentId.make("environment-2"),
      label: "Remote machine",
      machine: "linux",
    },
  ],
}));
vi.mock(import("../hooks/useLogicalProjectEnvironments"), async (original) => ({
  ...(await original()),
  useLogicalProjectEnvironments: (() => []) as never,
}));
vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: (() => runCommand) as never,
}));
vi.mock(import("../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkableMachines: () => [],
}));
vi.mock(import("../state/threadHandoff"), async (original) => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const actual = await original();
  const canMove = Atom.make(true);
  const options = Atom.make(
    AsyncResult.success({
      options: [
        {
          environmentId: EnvironmentId.make("environment-2"),
          label: "Remote machine",
          projectId: null,
          projectSelectionRequired: true,
          reason: "Choose the destination project for this thread.",
        },
      ],
    }),
  );
  return {
    ...actual,
    canMoveThreadsAtom: () => canMove,
    threadHandoffEnvironment: { ...actual.threadHandoffEnvironment, options: () => options },
  };
});

import {
  AddProjectToMachineDialogHost,
  openAddProjectToMachine,
} from "./AddProjectToMachineDialog";
import { HandoffRequestCard } from "./chat/HandoffRequestCard";

const environmentId = EnvironmentId.make("environment-1");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
const PROJECT = {
  environmentId,
  id: projectRef.projectId,
  title: "Repo",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
};
const targetId = EnvironmentId.make("environment-2");
const targetProject = {
  environmentId: targetId,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  id: ProjectId.make("existing"),
  workspaceRoot: "/checkout/existing",
  title: "Existing checkout",
} satisfies ReturnType<typeof import("../state/entities").useProjects>[number];
const HANDOFF_REQUEST = {
  type: "handoff_request",
  handoffStatus: "pending",
  id: TurnItemId.make("handoff-request"),
  threadId: ThreadId.make("demo-thread"),
  environmentId: targetId,
} as Extract<OrchestrationV2TurnItem, { type: "handoff_request" }>;

describe("AddProjectToMachineDialog", () => {
  it("keeps the move waiting in the clone dialog until project setup finishes", async () => {
    project.setup(PROJECT);
    const ready = Promise.withResolvers<ProjectId>();
    clone.mockImplementationOnce(() => ready.promise);
    const onReady = vi.fn();
    const targetEnvironmentId = EnvironmentId.make("environment-2");
    await using screen = await render(<AddProjectToMachineDialogHost />);

    await act(() => openAddProjectToMachine({ projectRef, targetEnvironmentId, onReady }));
    await screen.getByRole("textbox", { name: /^Folder on/ }).fill("/checkout");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
    expect(onReady).not.toHaveBeenCalled();
    const projectId = ProjectId.make("cloned-project");
    await act(() => ready.resolve(projectId));
    await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
    expect(onReady).toHaveBeenCalledWith(scopeProjectRef(targetEnvironmentId, projectId));
  });

  it("keeps cloning available after selecting a checkout", async () => {
    clone.mockClear();
    runCommand.mockClear();
    project.setup({
      ...PROJECT,
      repositoryIdentity: { locator: { remoteUrl: "https://github.com/pingdotgg/t3code.git" } },
    });
    await using screen = await render(
      <>
        <HandoffRequestCard
          environmentId={environmentId}
          item={HANDOFF_REQUEST}
          visibility="local"
        />
        <AddProjectToMachineDialogHost />
      </>,
    );

    const picker = screen.getByRole("combobox", { name: "Choose a project" });
    await picker.click();
    await page
      .getByRole("option", { name: `${targetProject.title} · ${targetProject.workspaceRoot}` })
      .click();
    await picker.click();
    await page.getByRole("option", { name: "Add project and move" }).click();
    await expect.element(page.getByRole("textbox", { name: /^Folder on/ })).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.element(picker).toHaveTextContent(targetProject.title);
    expect(clone).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Move", exact: true }).click();
    expect(runCommand).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        threadId: HANDOFF_REQUEST.threadId,
        environmentId: targetId,
        turnItemId: HANDOFF_REQUEST.id,
        projectId: targetProject.id,
      },
    });
  });
});
