import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
  useThreadSearch: () => undefined,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: () => null,
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: Symbol("refreshProviders"),
  },
}));

import { useComposerCommandMenu } from "./use-composer-command-menu";

it("/model clears only its trigger and opens the model picker", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onChangeDraftMessage = vi.fn();
  const onOpenModelPicker = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "fix this /mod",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const model = menu?.items.find((item) => item.id === "cmd:model");
  if (!model) throw new Error("Expected /model in the slash menu");
  await act(async () => menu?.onSelect(model));

  expect(onOpenModelPicker).toHaveBeenCalledOnce();
  expect(onChangeDraftMessage).toHaveBeenCalledWith("fix this ");
  act(() => root.unmount());
});

it("/ ranks a skill whose name matches exactly above skills that only mention it", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const skill = (name: string, description: string) => ({
    name,
    description,
    path: `/skills/${name}/SKILL.md`,
    enabled: true,
  });
  const provider = {
    instanceId: "codex",
    driver: "codex",
    slashCommands: [],
    skills: [
      skill("lint", "Run lint before review"),
      skill("ship", "Open a pull request after review"),
      skill("review", "Review the current diff"),
    ],
  } as unknown as NonNullable<
    Parameters<typeof useComposerCommandMenu>[0]["selectedProviderStatus"]
  >;
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "/review",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: provider,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage: vi.fn(),
      onOpenModelPicker: vi.fn(),
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));

  expect(menu?.items[0]?.id).toBe("skill:review");
  act(() => root.unmount());
});

it("only subscribes to visible thread shells while @ mention search is active", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const shellsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("env-1");
  const makeShell = (id: string, title: string) =>
    ({
      id: ThreadId.make(id),
      environmentId,
      projectId: ProjectId.make("project-1"),
      title,
      updatedAt: "2026-11-30T00:00:00.000Z",
      createdAt: "2026-11-30T00:00:00.000Z",
      opens: null,
      archivedAt: null,
      settledAt: null,
      snoozedUntil: null,
      pinnedAt: null,
      branch: null,
      worktreePath: null,
      runtime: null,
      latestRun: null,
      latestUserMessageAt: "2026-11-30T00:00:00.000Z",
      pullRequests: [],
      lineage: {
        rootThreadId: ThreadId.make(id),
        parentThreadId: null,
        relationshipToParent: null,
      },
      source: {
        id: ThreadId.make(id),
        title,
      },
    }) as unknown as EnvironmentThreadShell;

  registry.set(shellsAtom, [makeShell("thread-1", "Auth token refresh")]);

  let renderCount = 0;
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe({ draftMessage }: { readonly draftMessage: string }) {
    renderCount += 1;
    menu = useComposerCommandMenu({
      draftMessage,
      ownerKey: "draft",
      environmentId,
      threadShellsAtom: shellsAtom,
      projectCwd: "/repo",
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage: vi.fn(),
      onOpenModelPicker: vi.fn(),
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe draftMessage="normal typing without mention" />
      </RegistryContext.Provider>,
    ),
  );
  const rendersBeforeBackgroundUpdate = renderCount;

  await act(async () => {
    registry.set(shellsAtom, [
      makeShell("thread-1", "Auth token refresh"),
      makeShell("thread-2", "Background streaming thread"),
    ]);
  });
  expect(renderCount).toBe(rendersBeforeBackgroundUpdate);

  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe draftMessage="@Auth" />
      </RegistryContext.Provider>,
    ),
  );
  expect(
    menu?.items.some((item) => item.type === "thread" && item.label === "Auth token refresh"),
  ).toBe(true);

  act(() => root.unmount());
});
