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

it("follows the selected command across edits only while it remains eligible", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onChangeDraftMessage = vi.fn();
  const onOpenModelPicker = vi.fn();
  const onFreshSession = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe({ text = "fix this /mod" }: { text?: string }) {
    menu = useComposerCommandMenu({
      draftMessage: text,
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker,
      onFreshSession,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const model = menu?.items.find((item) => item.id === "cmd:model");
  if (!menu || !model) throw new Error("Expected /model in the slash menu");
  const { onSelect } = menu;
  await act(async () => onSelect(model));

  expect(onOpenModelPicker).toHaveBeenCalledOnce();
  expect(onChangeDraftMessage).toHaveBeenCalledWith("fix this ");
  await act(async () => onSelect(model, { text: "fix this /mod /clear", start: 20, end: 20 }));
  expect(onChangeDraftMessage).toHaveBeenLastCalledWith("fix this  /clear");
  await act(async () => onSelect(model, { text: "please fix this /mod", start: 0, end: 0 }));
  expect(onChangeDraftMessage).toHaveBeenLastCalledWith("please fix this ");
  await act(async () => onSelect(model, { text: "fix this /clear", start: 15, end: 15 }));
  await act(async () =>
    onSelect(model, { text: "fix this /mod fix this /mod", start: 14, end: 14 }),
  );
  expect(onOpenModelPicker).toHaveBeenCalledTimes(3);
  expect(onChangeDraftMessage).toHaveBeenCalledTimes(3);
  await act(async () => root.render(<Probe key="clear" text="/cl" />));
  const clear = menu.items.find((item) => item.id === "cmd:clear");
  if (!clear) throw new Error("Expected /clear in the slash menu");
  await act(async () => menu?.onSelect(clear, { text: "hello /cl", start: 9, end: 9 }));
  expect(onFreshSession).not.toHaveBeenCalled();
  expect(onChangeDraftMessage).toHaveBeenCalledTimes(3);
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
