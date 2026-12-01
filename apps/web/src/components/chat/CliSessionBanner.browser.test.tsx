import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { UpdateProjectInput } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type PluginLiveCliSession,
  type PluginLiveState,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import * as pluginCardsRpc from "~/rpc/pluginCards";
import { act, render, type Screen } from "../../../test/render";
import { useCliSessionComposer } from "./CliSessionBanner";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";

const state = vi.hoisted(() => ({
  update:
    vi.fn<
      (request: {
        environmentId: string;
        input: UpdateProjectInput;
      }) => Promise<AsyncResult.Success<void> | AsyncResult.Failure<void, Error>>
    >(),
  canOrganize: true,
}));
const projectAtom = Atom.make<EnvironmentProject | null>(null);
const shellAtom = Atom.make<{ readonly projectId: ProjectId } | null>(null);

vi.mock(import("~/rpc/pluginCards"), { spy: true });
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => useAtomValue(shellAtom)) as never,
  useProject: (() => useAtomValue(projectAtom)) as never,
  useServerConfigs: (() =>
    new Map([
      [
        EnvironmentId.make(`cli-sessions-${environmentCount}`),
        { environment: { capabilities: { projectOrganization: state.canOrganize } } },
      ],
    ])) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  readEnvironment: (() => ({ connection: { phase: "connected" }, serverConfig: {} })) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      update: "update",
    } as unknown as typeof actual.projectEnvironment,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: unknown, options?: never) =>
      command === "update"
        ? state.update
        : actual.useAtomCommand(command as never, options)) as never,
  };
});
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: vi.fn() } };
});
vi.mock("~/hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
  useClientSettings: () => false,
}));
vi.mock("../SidebarStageBackdrop", () => ({
  StageBackdropButtonArt: () => null,
  useSidebarStageBackdropVariant: () => null,
}));

const threadId = ThreadId.make("chat");
let environmentCount = 0;

function setup() {
  state.update.mockReset();
  state.canOrganize = true;
  localStorage.clear();
  const stack = new DisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());
  const live = Atom.make<AsyncResult.AsyncResult<PluginLiveState>>(AsyncResult.initial());
  stack.use(vi.spyOn(pluginCardsRpc, "pluginLiveStateAtomFamily").mockReturnValue(live));
  // Live atoms are keyed by environment, so each test gets its own.
  const threadRef: ScopedThreadRef = {
    environmentId: EnvironmentId.make(`cli-sessions-${++environmentCount}`),
    threadId,
  };
  const publish = (cliSessions: ReadonlyArray<PluginLiveCliSession>) =>
    act(() =>
      registry.set(
        live,
        AsyncResult.success({
          asOf: "2026-11-22T09:00:00Z",
          initiatives: [],
          children: [],
          decisions: [],
          waitingThreadIds: [],
          cliSessions,
        }),
      ),
    );
  return { registry, threadRef, publish, [Symbol.dispose]: () => stack.dispose() };
}

function session(overrides: Partial<PluginLiveCliSession> = {}): PluginLiveCliSession {
  return {
    threadId,
    sessionId: "session-1",
    owner: "terminal",
    status: "idle",
    name: "work",
    inTmux: true,
    backgroundWorkKept: false,
    ...overrides,
  };
}

function Composer({ threadRef }: { threadRef: ScopedThreadRef }) {
  const { bannerItem, sendDisabledReason } = useCliSessionComposer(threadRef, false);
  return (
    <>
      <ComposerBannerStack items={bannerItem === null ? [] : [bannerItem]} />
      <ComposerPrimaryActions
        compact={false}
        canOperateThread
        pendingAction={null}
        isRunning={false}
        canInterrupt={false}
        isSendBusy={false}
        sendDisabledReason={sendDisabledReason}
        isEnvironmentUnavailable={false}
        isPreparingWorktree={false}
        hasSendableContent
        onPreviousPendingQuestion={() => {}}
        onInterrupt={() => {}}
      />
    </>
  );
}

const renderComposer = (env: ReturnType<typeof setup>) =>
  render(
    <RegistryContext.Provider value={env.registry}>
      <Composer threadRef={env.threadRef} />
    </RegistryContext.Provider>,
  );

const takeOverButton = (screen: Screen) => screen.getByRole("button", { name: "Take over" });

it("holds Send while a terminal has the chat open and releases it once the terminal lets go", async () => {
  using env = setup();
  await using screen = await renderComposer(env);
  await env.publish([session()]);

  await expect.element(screen.getByText("Open in a terminal · idle")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open in a terminal", exact: true }))
    .toBeDisabled();

  await env.publish([]);

  await expect.element(screen.getByRole("button", { name: "Submit message" })).toBeEnabled();
  expect(screen.container.textContent).not.toContain("Open in a terminal");
});

it.each([
  ["idle", true, true],
  ["idle", false, false],
  ["busy", true, false],
  ["shell", true, false],
  ["unknown", true, false],
] as const)(
  "offers Take over for a %s terminal session (in tmux: %s): %s",
  async (status, inTmux, available) => {
    using env = setup();
    await using screen = await renderComposer(env);
    await env.publish([session({ status, inTmux })]);

    if (available) await expect.element(takeOverButton(screen)).toBeEnabled();
    else await expect.element(takeOverButton(screen)).toBeDisabled();
    await expect
      .element(
        screen.getByText(
          available ? "Exit it there, or take over here." : "Exit it there to continue here.",
        ),
      )
      .toBeVisible();
  },
);

const NOTICE = "Terminal sync created this project";
const syncProjectId = ProjectId.make("cli-sync:abc");

function syncProject(
  env: ReturnType<typeof setup>,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    id: syncProjectId,
    environmentId: env.threadRef.environmentId,
    title: "Terminal",
    workspaceRoot: "/work/terminal",
    archivedAt: null,
    ...overrides,
  } as EnvironmentProject;
}

const openThreadIn = (env: ReturnType<typeof setup>, project: EnvironmentProject | null) =>
  act(() => {
    env.registry.set(shellAtom, { projectId: project?.id ?? syncProjectId });
    env.registry.set(projectAtom, project);
  });

const archiveButton = (screen: Screen) =>
  screen.getByRole("button", { name: "Archive", exact: true });
const keepButton = (screen: Screen) => screen.getByRole("button", { name: "Keep", exact: true });
const submitButton = (screen: Screen) => screen.getByRole("button", { name: "Submit message" });

it("offers Archive and Keep for a thread in an unarchived terminal-sync project without blocking Send", async () => {
  using env = setup();
  await using screen = await renderComposer(env);
  await env.publish([]);
  await openThreadIn(env, syncProject(env));

  await expect.element(screen.getByText(NOTICE)).toBeVisible();
  await expect.element(archiveButton(screen)).toBeEnabled();
  await expect.element(keepButton(screen)).toBeEnabled();
  await expect.element(submitButton(screen)).toBeEnabled();
});

it.each([
  ["an ordinary project", { id: ProjectId.make("proj-1") }],
  ["an archived terminal-sync project", { archivedAt: "2026-11-29T09:00:00Z" }],
  ["no loaded project", null],
] as const)("shows no notice and leaves Send enabled for %s", async (_name, overrides) => {
  using env = setup();
  await using screen = await renderComposer(env);
  await env.publish([]);
  await openThreadIn(env, overrides === null ? null : syncProject(env, overrides as never));

  await expect.element(submitButton(screen)).toBeEnabled();
  expect(screen.container.textContent).not.toContain(NOTICE);
});

it("shows no notice while the thread is still loading, then shows it once the project has loaded", async () => {
  using env = setup();
  await using screen = await renderComposer(env);
  await env.publish([]);

  await expect.element(submitButton(screen)).toBeEnabled();
  expect(screen.container.textContent).not.toContain(NOTICE);

  await openThreadIn(env, syncProject(env));
  await expect.element(screen.getByText(NOTICE)).toBeVisible();
});

it("archives the project through project.update and removes the notice once the project reads archived", async () => {
  using env = setup();
  state.update.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await renderComposer(env);
  await env.publish([]);
  await openThreadIn(env, syncProject(env));

  await archiveButton(screen).click();

  await vi.waitFor(() => expect(state.update).toHaveBeenCalledOnce());
  expect(state.update).toHaveBeenCalledWith({
    environmentId: env.threadRef.environmentId,
    input: { projectId: syncProjectId, archived: true },
  });
  await expect.element(screen.getByText(NOTICE)).toBeVisible();

  await openThreadIn(env, syncProject(env, { archivedAt: "2026-11-30T09:00:00Z" }));
  await vi.waitFor(() => expect(screen.container.textContent).not.toContain(NOTICE));
});

it("offers a fresh Archive when the project is unarchived after a successful archive", async () => {
  using env = setup();
  state.update.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await renderComposer(env);
  await env.publish([]);
  await openThreadIn(env, syncProject(env));

  await archiveButton(screen).click();
  await vi.waitFor(() => expect(state.update).toHaveBeenCalledOnce());
  await openThreadIn(env, syncProject(env, { archivedAt: "2026-11-30T09:00:00Z" }));
  await vi.waitFor(() => expect(screen.container.textContent).not.toContain(NOTICE));

  await openThreadIn(env, syncProject(env));

  await expect.element(screen.getByText(NOTICE)).toBeVisible();
  await expect.element(archiveButton(screen)).toBeEnabled();
  expect(screen.container.textContent).not.toContain("Archiving…");
});

it("shows the failure text and re-enables Archive when archiving fails", async () => {
  using env = setup();
  state.update.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Server refused"))));
  await using screen = await renderComposer(env);
  await env.publish([]);
  await openThreadIn(env, syncProject(env));

  await archiveButton(screen).click();

  await expect.element(screen.getByText("Server refused")).toBeVisible();
  await expect.element(archiveButton(screen)).toBeEnabled();
});

it("re-enables Archive and keeps the notice when the archive command was interrupted", async () => {
  using env = setup();
  state.update.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  await using screen = await renderComposer(env);
  await env.publish([]);
  await openThreadIn(env, syncProject(env));

  await archiveButton(screen).click();

  await vi.waitFor(() => expect(state.update).toHaveBeenCalledOnce());
  await expect.element(archiveButton(screen)).toBeEnabled();
  await expect.element(screen.getByText(NOTICE)).toBeVisible();
  expect(screen.container.textContent).toContain("Archive it to hide it from project pickers.");
});

it("disables Archive when the connection cannot organize projects", async () => {
  using env = setup();
  state.canOrganize = false;
  await using screen = await renderComposer(env);
  await env.publish([]);
  await openThreadIn(env, syncProject(env));

  await expect.element(archiveButton(screen)).toBeDisabled();
  await expect.element(keepButton(screen)).toBeEnabled();
});

it("stops showing the notice for a kept project on this client only", async () => {
  using env = setup();
  await using screen = await renderComposer(env);
  await env.publish([]);
  await openThreadIn(env, syncProject(env));

  await keepButton(screen).click();

  await vi.waitFor(() => expect(screen.container.textContent).not.toContain(NOTICE));
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(submitButton(screen)).toBeEnabled();

  await openThreadIn(env, syncProject(env, { id: ProjectId.make("cli-sync:other") }));
  await expect.element(screen.getByText(NOTICE)).toBeVisible();
});

it("shows the terminal banner instead of the notice while a terminal holds the session", async () => {
  using env = setup();
  await using screen = await renderComposer(env);
  await openThreadIn(env, syncProject(env));
  await env.publish([session()]);

  await expect.element(screen.getByText("Open in a terminal · idle")).toBeVisible();
  expect(screen.container.textContent).not.toContain(NOTICE);
  await expect
    .element(screen.getByRole("button", { name: "Open in a terminal", exact: true }))
    .toBeDisabled();
});
