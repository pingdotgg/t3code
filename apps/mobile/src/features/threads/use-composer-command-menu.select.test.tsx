import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../../native/ProjectChipIconImages", () => ({
  projectGlyphImageAtom: vi.fn(),
  projectGlyphKey: vi.fn(),
}));
vi.mock("../../state/assets", () => ({ projectFaviconUrlAtom: vi.fn() }));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../../state/projects", () => ({ environmentProjects: {} }));
vi.mock("../../state/threads", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  return {
    environmentThreadDetails: {},
    environmentThreadShells: {
      visibleThreadShellsAtom: ReactivityAtom.make<ReadonlyArray<EnvironmentThreadShell>>([]).pipe(
        ReactivityAtom.keepAlive,
      ),
    },
  };
});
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
vi.mock("../../state/server", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  return {
    environmentServerConfigsAtom: ReactivityAtom.make(new Map()),
    serverEnvironment: {
      providersValueAtom: vi.fn(),
      refreshProviders: Symbol("refreshProviders"),
    },
  };
});

import { appAtomRegistry } from "../../state/atom-registry";
import { useVisibleThreadShells } from "../../state/entities";
import { environmentThreadShells } from "../../state/threads";
import { useComposerCommandMenu } from "./use-composer-command-menu";

const visibleThreadShellsAtom =
  environmentThreadShells.visibleThreadShellsAtom as unknown as Atom.Writable<
    ReadonlyArray<EnvironmentThreadShell>
  >;

function threadShell(
  id: string,
  title: string,
  opensScore: number,
  openedAt: number,
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-1"),
    projectId: ProjectId.make("proj-1"),
    title,
    branch: null,
    worktreePath: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    latestUserMessageAt: "2026-12-01T00:00:00.000Z",
    latestUserAuthoredMessageAt: "2026-12-01T00:00:00.000Z",
    lineage: { kind: "root", parentThreadId: null, sideChat: false },
    opens: { score: opensScore, openedAt, picks: [] },
  } as unknown as EnvironmentThreadShell;
}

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

it("gates visible thread shell subscriptions until @ is typed and reflects live opens.score ranking", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const environmentId = EnvironmentId.make("env-1");
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const initialShells = [
    threadShell("t1", "Alpha one", 50, now),
    threadShell("t2", "Alpha two", 40, now),
    threadShell("t3", "Alpha three", 30, now),
    threadShell("t4", "Alpha four", 20, now),
    threadShell("t5", "Alpha five", 10, now),
    threadShell("t6", "Alpha six", 1, now),
  ];
  appAtomRegistry.set(visibleThreadShellsAtom, initialShells);

  let renders = 0;
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe({ draftMessage }: { readonly draftMessage: string }) {
    renders += 1;
    menu = useComposerCommandMenu({
      draftMessage,
      ownerKey: "draft",
      environmentId,
      threadShells: useVisibleThreadShells(draftMessage.includes("@")),
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage: vi.fn(),
      onOpenModelPicker: vi.fn(),
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  const renderDraft = async (draftMessage: string) => {
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <Probe draftMessage={draftMessage} />
        </RegistryContext.Provider>,
      );
    });
  };

  try {
    // Without '@', thread shell churn must not re-render the composer.
    await renderDraft("ordinary typing");
    const rendersBeforeChurn = renders;
    await act(async () => {
      appAtomRegistry.set(visibleThreadShellsAtom, [...initialShells]);
    });
    expect(renders).toBe(rendersBeforeChurn);

    // With '@', the 5-result cutoff initially omits t6 (lowest opens.score).
    await renderDraft("see @alpha");
    const idsBefore = menu?.items
      .filter((item) => item.type === "thread")
      .map((item) => item.thread.threadId);
    expect(idsBefore).toHaveLength(5);
    expect(idsBefore).not.toContain(ThreadId.make("t6"));

    // When t6's opens.score rises while '@' is open, live shells promote it into the top 5.
    await act(async () => {
      appAtomRegistry.set(
        visibleThreadShellsAtom,
        initialShells.map((shell) =>
          shell.id === ThreadId.make("t6") ? threadShell("t6", "Alpha six", 500, now) : shell,
        ),
      );
    });
    const idsAfter = menu?.items
      .filter((item) => item.type === "thread")
      .map((item) => item.thread.threadId);
    expect(idsAfter?.[0]).toBe(ThreadId.make("t6"));
  } finally {
    act(() => root.unmount());
    appAtomRegistry.set(visibleThreadShellsAtom, []);
  }
});
