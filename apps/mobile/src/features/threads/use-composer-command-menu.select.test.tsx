import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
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
const pullRequestSearchMock = vi.hoisted(() =>
  vi.fn(() => ({ entries: [] as Array<Record<string, unknown>>, isPending: false, error: null })),
);

vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({
    entries: [{ path: "Foreign Subsidiaries", kind: "directory" }],
    isPending: false,
  }),
  useComposerPullRequestSearch: pullRequestSearchMock,
  useThreadSearch: () => ({ query: "", isPending: false, isSettled: false }),
}));
vi.mock("../../state/use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerContextImportsAtom: Atom.make({}).pipe(Atom.keepAlive),
    setComposerContextImporting: vi.fn(),
    getComposerDraftSnapshot: vi.fn(),
    setComposerDraftContext: vi.fn(),
    useComposerDraftSelection: () => null,
  };
});
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../../state/projects", () => ({ projectEnvironment: { readFile: vi.fn() } }));
vi.mock("../../state/server", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  return {
    environmentServerConfigsAtom: ReactivityAtom.make(new Map()),
    serverEnvironment: {
      providersValueAtom: vi.fn(),
      refreshProviders: {
        label: "refresh-providers",
        run: () => Effect.succeed({ providers: [] }),
      },
    },
  };
});

import * as Effect from "effect/Effect";
import { appAtomRegistry } from "../../state/atom-registry";
import { useVisibleThreadShells } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import {
  composerContextImportsAtom,
  getComposerDraftSnapshot,
  setComposerContextImporting,
} from "../../state/use-composer-drafts";
import { useComposerCommandMenu } from "./use-composer-command-menu";

it.each([":", "$", ":range", ":timeout"])(
  "%s selects a skill without replacing a later selection",
  async (variant) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const prefix = variant === "$" ? "$" : ":";
    const draftMessage = `Please check ${prefix}verify`;
    const importFinished = Promise.withResolvers<void>();
    appAtomRegistry.set(composerContextImportsAtom, {});
    vi.mocked(setComposerContextImporting).mockImplementation((key, pending) => {
      appAtomRegistry.set(composerContextImportsAtom, pending ? { [key]: true } : {});
      if (!pending) importFinished.resolve();
    });
    vi.mocked(serverEnvironment.providersValueAtom).mockReturnValue(Atom.make(null));
    vi.mocked(getComposerDraftSnapshot).mockReturnValue({ text: draftMessage, attachments: [] });
    const file = Promise.withResolvers<void>();
    vi.mocked(projectEnvironment.readFile).mockReturnValue(
      Atom.make(
        Effect.promise(() => file.promise).pipe(
          Effect.as({
            relativePath: "/skills/verify/SKILL.md",
            contents: "---\nname: verify\n---\nRun checks.",
            truncated: false,
            byteLength: 43,
          }),
        ),
      ),
    );
    const onChangeDraftMessage = vi.fn();
    let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
    function Probe() {
      menu = useComposerCommandMenu({
        draftMessage,
        ownerKey: "draft",
        environmentId: EnvironmentId.make("env"),
        projectCwd: "/project",
        hasThread: true,
        hasCompactableConversation: false,
        selectedProviderStatus: {
          instanceId: "codex",
          driver: "codex",
          slashCommands: [],
          skills: [{ name: "verify", path: "/skills/verify/SKILL.md", enabled: true }],
        } as unknown as NonNullable<
          Parameters<typeof useComposerCommandMenu>[0]["selectedProviderStatus"]
        >,
        onChangeDraftMessage,
        onOpenModelPicker: vi.fn(),
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe />));
    const skill = menu?.items.find((item) => item.id === "skill:verify");
    if (!skill) throw new Error("Expected verify in the skill picker");
    if (variant === ":timeout") vi.useFakeTimers();
    await act(async () => menu?.onSelect(skill));
    expect(appAtomRegistry.get(composerContextImportsAtom).draft === true).toBe(prefix === ":");
    if (variant === ":range") {
      await act(async () => menu?.onSelectionChange({ start: 0, end: draftMessage.length }));
    }
    if (variant === ":timeout") {
      try {
        await act(async () => vi.advanceTimersByTimeAsync(15_000));
      } finally {
        vi.useRealTimers();
      }
      expect(appAtomRegistry.get(composerContextImportsAtom).draft).not.toBe(true);
    } else {
      await act(async () => {
        file.resolve();
        if (prefix === ":") await importFinished.promise;
      });
      expect(appAtomRegistry.get(composerContextImportsAtom).draft).not.toBe(true);
    }
    if (variant === ":range" || variant === ":timeout")
      expect(onChangeDraftMessage).not.toHaveBeenCalled();
    else {
      expect(onChangeDraftMessage).toHaveBeenCalledWith(
        prefix === ":" ? "Please check Run checks.\n" : "Please check $verify ",
      );
    }
    act(() => root.unmount());
  },
);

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

it("keeps an active @ search open when text changes before selection catches up", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe({ text }: { text: string }) {
    menu = useComposerCommandMenu({
      draftMessage: text,
      ownerKey: "draft",
      environmentId: null,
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
  // Text follows the caret, so a stale caret is not clamped to the end of the draft.
  const type = (query: string) =>
    act(async () => root.render(<Probe text={`@${query}\nThanks`} />));
  const reportCaret = (end: number) =>
    act(async () => menu?.onSelectionChange({ start: end, end }));
  const expectSearch = (query: string) =>
    expect(menu?.trigger).toEqual({
      kind: "path",
      query,
      rangeStart: 0,
      rangeEnd: query.length + 1,
    });

  await type("Foreign");
  await reportCaret(8);
  await type("Foreign ");
  await type("Foreign S");
  expectSearch("Foreign S");
  await reportCaret(10);
  expectSearch("Foreign S");
  await type("Foreign ");
  await reportCaret(9);
  expectSearch("Foreign ");
  await type("Foreign policy ");
  await type("Foreign policy i");
  await type("Foreign policy is ");
  expect(menu?.trigger).toBeNull();
  act(() => root.unmount());
});

it.each(["openrouter kimi", "moonshotai kimi", "kimi openrouter"])(
  "keeps offering a model for @%s, whose words match its name, ID and service",
  async (query) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    type MenuInput = Parameters<typeof useComposerCommandMenu>[0];
    const modelProviders = [
      {
        instanceId: "opencode",
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
      },
    ] as unknown as NonNullable<MenuInput["modelProviders"]>;
    const modelOptions = [
      {
        key: "opencode:openrouter/moonshotai/kimi-k3",
        slug: "openrouter/moonshotai/kimi-k3",
        label: "Kimi K3",
        subtitle: "OpenRouter",
        providerLabel: "OpenCode",
        providerDriver: "opencode",
        selection: { instanceId: "opencode", model: "openrouter/moonshotai/kimi-k3" },
      },
    ] as unknown as NonNullable<MenuInput["modelOptions"]>;
    let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
    function Probe({ text }: { text: string }) {
      menu = useComposerCommandMenu({
        draftMessage: text,
        ownerKey: "draft",
        environmentId: null,
        projectCwd: null,
        selectedProviderStatus: null,
        modelOptions,
        modelProviders,
        hasThread: true,
        hasCompactableConversation: false,
        onChangeDraftMessage: vi.fn(),
        onOpenModelPicker: vi.fn(),
      });
      return null;
    }

    const root = createRoot(document.createElement("div"));
    const offeredModels = async (text: string) => {
      await act(async () => root.render(<Probe text={text} />));
      return menu?.items.filter((item) => item.type === "model").map((item) => item.label);
    };
    expect(await offeredModels(`@${query.split(" ")[0]}`)).toEqual(["Kimi K3"]);
    for (let end = query.indexOf(" ") + 1; end <= query.length; end += 1) {
      expect(await offeredModels(`@${query.slice(0, end)}`)).toEqual(["Kimi K3"]);
    }
    act(() => root.unmount());
  },
);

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

it.each([
  ["an image", { attachments: [{ id: "image-1" }] }],
  ["context", { context: { version: 1, records: [] } }],
])("/fork from the menu leaves a draft with %s alone, as sending /fork does", async (_, extra) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(getComposerDraftSnapshot).mockReturnValue({
    text: "/fork",
    attachments: [],
    ...extra,
  } as unknown as ReturnType<typeof getComposerDraftSnapshot>);
  let consumed: boolean | undefined;
  const onForkLatest = vi.fn(async (consumeCommand: () => boolean) => {
    consumed = consumeCommand();
  });
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;
  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "/fork",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage: vi.fn(),
      onOpenModelPicker: vi.fn(),
      onForkLatest,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const fork = menu?.items.find((item) => item.id === "cmd:fork");
  if (!fork) throw new Error("Expected /fork in the slash menu");
  await act(async () => menu?.onSelect(fork));
  expect(consumed).toBe(false);
  act(() => root.unmount());
});

it("omits the trailing space when selecting thread, environment, or pull-request mentions before closing Markdown delimiters", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const environmentId = EnvironmentId.make("env-1");
  const linkedEnvironmentId = EnvironmentId.make("env-2");
  const projectId = ProjectId.make("proj-1");
  const now = Date.parse("2026-12-01T00:00:00.000Z");
  const onChangeDraftMessage = vi.fn();
  vi.mocked(getComposerDraftSnapshot).mockReturnValue({ text: "", attachments: [] });
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;

  function Probe({ text }: { readonly text: string }) {
    menu = useComposerCommandMenu({
      draftMessage: text,
      ownerKey: "draft",
      environmentId,
      threadShells: [threadShell("t-alpha", "Alpha thread", 10, now)],
      environments: [
        { environmentId: linkedEnvironmentId, label: "Alpha host", machine: "desktop" },
      ],
      linkedEnvironments: new Map([[linkedEnvironmentId, "Alpha host"]]),
      projectCwd: "/project",
      pullRequestProjectId: projectId,
      pullRequestRepository: "org/repo",
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker: vi.fn(),
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  try {
    const boldAt = "**bold @alpha**";
    await act(async () => root.render(<Probe text={boldAt} />));
    await act(async () => menu?.onSelectionChange({ start: 13, end: 13 }));
    const threadItem = menu?.items.find((item) => item.type === "thread");
    const envItem = menu?.items.find((item) => item.type === "environment");
    if (!threadItem || !envItem) throw new Error("Expected thread and environment items");

    await act(async () => menu?.onSelect(threadItem));
    expect(onChangeDraftMessage).toHaveBeenLastCalledWith(
      "**bold [Alpha thread](t3-context://v1/thread/thread_t-alpha)**",
    );

    await act(async () => menu?.onSelectionChange({ start: 13, end: 13 }));
    await act(async () => menu?.onSelect(envItem));
    expect(onChangeDraftMessage).toHaveBeenLastCalledWith(
      "**bold [Alpha host](t3-context://v1/environment/environment_env-2)**",
    );

    pullRequestSearchMock.mockReturnValue({
      entries: [
        {
          projectId,
          provider: "github",
          host: "github.com",
          repository: "org/repo",
          number: 42,
          title: "Fix styling",
          url: "https://github.com/org/repo/pull/42",
          headBranch: "fix/styling",
          baseBranch: "main",
          state: "open",
          isDraft: false,
        },
      ],
      isPending: false,
      error: null,
    });
    const boldPr = "**bold #42**";
    await act(async () => root.render(<Probe text={boldPr} />));
    await act(async () => menu?.onSelectionChange({ start: 10, end: 10 }));
    const prItem = menu?.items.find((item) => item.type === "pull-request");
    if (!prItem) throw new Error("Expected pull-request item");

    await act(async () => menu?.onSelect(prItem));
    expect(onChangeDraftMessage).toHaveBeenLastCalledWith(
      "**bold [#42](t3-context://v1/review-comment/context-id)**",
    );
  } finally {
    pullRequestSearchMock.mockReturnValue({ entries: [], isPending: false, error: null });
    act(() => root.unmount());
  }
});
