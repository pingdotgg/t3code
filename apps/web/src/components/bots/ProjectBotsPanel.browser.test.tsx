import {
  AuthSourceControlWriteScope,
  BotsRequestError,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type BotsListResult,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProjectBotsPanel } from "./ProjectBotsPanel";

const environmentId = EnvironmentId.make("laptop");
const projectPath = "/repos/invincible";

const sampleProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude Code",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-09T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      { slug: "claude-opus-4-1", name: "Claude Opus 4.1", isCustom: false, capabilities: null },
    ],
  },
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-09T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "gemini-3-pro",
        name: "Gemini 3 Pro",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
  },
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-09T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    models: [
      { slug: "gpt-5", name: "GPT-5", isCustom: false, isDefault: true, capabilities: null },
    ],
  },
];

const state = vi.hoisted(() => ({
  list: null as BotsListResult | null,
  queryError: null as string | null,
  isPending: false,
  calls: [] as Array<{ readonly kind: string; readonly input: unknown }>,
  fail: null as string | null,
  failWith: null as unknown,
  sendResponse: { runId: "run-room-1", kind: "message", posted: true } as {
    readonly runId: string;
    readonly kind: "message" | "stop" | "usage";
    readonly posted?: boolean;
    readonly postError?: string;
  },
  deferSend: null as (() => void) | null,
  holdSend: false,
  canOperateFlag: true,
  canWriteSourceControl: true,
  refresh: vi.fn(),
  canOperateTrue: null as ReturnType<typeof Atom.make<boolean>> | null,
  canOperateFalse: null as ReturnType<typeof Atom.make<boolean>> | null,
  providersAtom: null as ReturnType<typeof Atom.make<ReadonlyArray<ServerProvider>>> | null,
  configAtom: null as ReturnType<typeof Atom.make<unknown>> | null,
  archivedFirst: false,
  mcpServers: {} as Record<string, { readonly enabled: boolean }>,
}));

const canOperateTrue = Atom.make(true);
const canOperateFalse = Atom.make(false);
const providersAtom = Atom.make<ReadonlyArray<ServerProvider>>(sampleProviders);
state.canOperateTrue = canOperateTrue;
state.canOperateFalse = canOperateFalse;
state.providersAtom = providersAtom;
state.configAtom = Atom.make<unknown>(null);

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [
    {
      environmentId,
      id: ProjectId.make("proj-1"),
      title: "Invincible",
      workspaceRoot: projectPath,
      archivedAt: state.archivedFirst ? "2026-12-10T00:00:00.000Z" : null,
      pinned: false,
      scripts: [],
    } as never,
    {
      environmentId,
      id: ProjectId.make("proj-2"),
      title: "Other Repo",
      workspaceRoot: "/repos/other",
      archivedAt: null,
      pinned: false,
      scripts: [],
    } as never,
  ],
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_envId: unknown, scope: unknown) =>
    scope === AuthSourceControlWriteScope ? state.canWriteSourceControl : true,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => state.providersAtom) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
      botsList: ((target: unknown) => target) as never,
      setBot: {
        __botCmd: "setBot",
        permissionAtom: () => (state.canOperateFlag ? state.canOperateTrue : state.canOperateFalse),
      } as never,
      deleteBot: {
        __botCmd: "deleteBot",
        permissionAtom: () => (state.canOperateFlag ? state.canOperateTrue : state.canOperateFalse),
      } as never,
      openBotRoom: {
        __botCmd: "openBotRoom",
        permissionAtom: () => (state.canOperateFlag ? state.canOperateTrue : state.canOperateFalse),
      } as never,
      sendBotMessage: {
        __botCmd: "sendBotMessage",
        permissionAtom: () => (state.canOperateFlag ? state.canOperateTrue : state.canOperateFalse),
      } as never,
    },
  };
});

vi.mock(import("~/hooks/useSettings"), async (original) => {
  const actual = await original();
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  return {
    ...actual,
    useEnvironmentSettings: ((_envId: unknown, selector?: (settings: unknown) => unknown) => {
      const settings = { ...DEFAULT_SERVER_SETTINGS, mcpServers: state.mcpServers };
      return selector ? selector(settings) : settings;
    }) as never,
  };
});

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    if (request === null)
      return { data: null, error: null, isPending: false, refresh: state.refresh };
    return {
      data: state.list,
      error: state.queryError,
      isPending: state.isPending,
      refresh: state.refresh,
    };
  }) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly __botCmd?: string }) =>
    (value: { readonly input: unknown }) => {
      const kind = command.__botCmd ?? "unknown";
      state.calls.push({ kind, input: value.input });
      if (state.fail !== null) {
        return Promise.resolve(AsyncResult.failure(Cause.fail(new Error(state.fail))));
      }
      if (state.failWith !== null) {
        return Promise.resolve(AsyncResult.failure(Cause.fail(state.failWith)));
      }
      if (kind === "sendBotMessage") {
        if (state.holdSend) {
          return new Promise((resolve) => {
            state.deferSend = () =>
              resolve(
                state.fail !== null
                  ? AsyncResult.failure(Cause.fail(new Error(state.fail)))
                  : AsyncResult.success(state.sendResponse),
              );
          });
        }
        return Promise.resolve(AsyncResult.success(state.sendResponse));
      }
      if (kind === "openBotRoom") {
        return Promise.resolve(
          AsyncResult.success({ threadId: ThreadId.make("room-thread-1"), keeper: false }),
        );
      }
      return Promise.resolve(AsyncResult.success({ ok: true }));
    }) as never,
}));

async function desktop() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await browserPage.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => browserPage.viewport(width, height) };
}

function reset(list: BotsListResult | null) {
  state.list = list;
  state.queryError = null;
  state.isPending = false;
  state.calls = [];
  state.fail = null;
  state.failWith = null;
  state.sendResponse = { runId: "run-room-1", kind: "message", posted: true };
  state.holdSend = false;
  state.deferSend = null;
  state.canOperateFlag = true;
  state.canWriteSourceControl = true;
  state.archivedFirst = false;
  state.refresh.mockReset();
  state.configAtom = Atom.make<unknown>(null);
  state.mcpServers = {};
}

const populatedList: BotsListResult = {
  project: projectPath,
  projectTag: "project:abcdef012345",
  workflowsEnabled: true,
  botWorkflowRegistered: true,
  roomWorkflowRegistered: true,
  room: { threadId: ThreadId.make("room-thread-1"), keeper: false },
  roomClaimedBy: null,
  day: "2026-12-09",
  bots: [
    {
      name: "docs",
      record: {
        name: "docs",
        project: projectPath,
        agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
        instructions: "Keep documentation accurate and concise.",
        base: "main",
        deliver: "pr",
        budget: { taskUsd: 1, dayUsd: 5 },
        listen: true,
      },
      problems: [],
      spentToday: { pricedUsd: 1.5, unpriced: false, runs: ["run-1"] },
      dayReached: null,
      activeRuns: [
        {
          runId: "run-active-1",
          status: "waiting",
          title: "@docs: Update README",
          detail: null,
          startedAt: "2026-12-09T00:00:00.000Z",
          updatedAt: "2026-12-09T00:05:00.000Z",
        },
      ],
    },
  ],
};

describe("ProjectBotsPanel", () => {
  it("preserves text typed during a slow room send, sends fresh idempotencyKey, refuses NFKC [bot report, clears draft on project switch, and gates branch/pr by source-control:write", async () => {
    reset({
      ...populatedList,
      bots: [
        {
          ...populatedList.bots[0]!,
          record: {
            ...populatedList.bots[0]!.record!,
            agent: {
              ...populatedList.bots[0]!.record!.agent,
              options: [{ id: "reasoningEffort", value: "high" }],
            },
          },
        },
      ],
    });
    state.canWriteSourceControl = false;
    state.holdSend = true;
    await using _ = await desktop();
    const onSelectProject = vi.fn();

    await using screen = await render(
      <ProjectBotsPanel
        environmentId={environmentId}
        project={projectPath}
        onSelectProject={onSelectProject}
        onOpenRun={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />,
    );

    const composer = screen.getByRole("textbox", { name: "Room message" });
    // NFKC fullwidth + zero-width [bot report prefix is refused before sending.
    await composer.fill("\u200B［bot report］ @docs: loop");
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect
      .element(screen.getByText('Room messages cannot start with "[bot report".'))
      .toBeVisible();
    expect(state.calls.length).toBe(0);

    // Send first message over a slow connection, then immediately draft a second message.
    await composer.fill("@docs first message");
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    expect(state.calls.length).toBe(1);
    const firstInput = state.calls[0]!.input as {
      readonly project: string;
      readonly text: string;
      readonly idempotencyKey?: string;
    };
    expect(firstInput.project).toBe(projectPath);
    expect(firstInput.text).toBe("@docs first message");
    expect(typeof firstInput.idempotencyKey).toBe("string");
    expect(firstInput.idempotencyKey!.length).toBeGreaterThan(0);

    // Composer cleared on submit and remains editable while in flight.
    await expect.element(composer).toHaveValue("");
    await composer.fill("@docs typed while first in flight");

    // First send completes -> newly typed draft must NOT be erased.
    state.deferSend?.();
    await expect.element(screen.getByText("Sent to room.")).toBeVisible();
    await expect.element(composer).toHaveValue("@docs typed while first in flight");

    // Switching projects clears the room draft so it cannot be sent to the wrong project.
    await screen.getByRole("combobox", { name: "Project" }).click();
    await screen.getByRole("option", { name: "Other Repo" }).click();
    expect(onSelectProject).toHaveBeenCalledWith("/repos/other");
    await expect.element(composer).toHaveValue("");

    // Without source-control:write, Add bot disables branch & PR delivery options.
    await screen.getByRole("button", { name: "Add bot" }).click();
    await screen.getByRole("combobox", { name: "Deliver" }).click();
    await expect
      .element(screen.getByRole("option", { name: /Push branch/ }))
      .toHaveAttribute("aria-disabled", "true");
    await expect
      .element(screen.getByRole("option", { name: /Open pull request/ }))
      .toHaveAttribute("aria-disabled", "true");
    await screen.getByRole("option", { name: /Answer in room/ }).click();
    await screen.getByRole("button", { name: "Cancel" }).click();
  });

  it("keeps the project it fell back to while a draft is open, though another client archives it", async () => {
    reset(populatedList);
    await using _ = await desktop();
    const panel = () => (
      <ProjectBotsPanel
        environmentId={environmentId}
        project={null}
        onSelectProject={vi.fn()}
        onOpenRun={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />
    );
    await using screen = await render(panel());
    const composer = screen.getByRole("textbox", { name: "Room message" });
    await composer.fill("@docs for the first project");

    state.archivedFirst = true;
    await screen.rerender(panel());
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    expect(state.calls.length).toBe(1);
    expect((state.calls[0]!.input as { readonly project: string }).project).toBe(projectPath);
  });

  it("refreshes bots.list when the provider config its ceiling instances come from changes, and only then", async () => {
    reset(populatedList);
    const config = (agentId: string, version: string) => ({
      providers: [{ instanceId: "acp", driver: "acpRegistry", version }],
      settings: {
        providerInstances: {
          acp: { driver: "acpRegistry", config: { source: "registry", agentId } },
        },
      },
    });
    // One config atom whose value changes, as a live server config update does.
    const configAtom = Atom.make<unknown>(config("other-agent", "1.0.0"));
    state.configAtom = configAtom;
    const registry = AtomRegistry.make();
    await using _ = await desktop();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectBotsPanel
          environmentId={environmentId}
          project={projectPath}
          onSelectProject={vi.fn()}
          onOpenRun={vi.fn()}
          onOpenDefinitions={vi.fn()}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByRole("button", { name: "Add bot" })).toBeVisible();
    state.refresh.mockReset();

    // The ACP instance now runs Invincible's agent, so it holds the per-task ceiling: the list's ids are stale.
    registry.set(configAtom, config("invincible-agent", "1.0.0"));
    await expect.poll(() => state.refresh.mock.calls.length).toBe(1);

    // A version bump changes nothing the ceiling depends on.
    registry.set(configAtom, config("invincible-agent", "2.0.0"));
    await screen.getByRole("button", { name: "Add bot" }).hover();
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  it("refuses Codex and auto-uncaps Antigravity in Add bot, and preserves agent.options on Edit", async () => {
    reset({
      ...populatedList,
      bots: [
        {
          ...populatedList.bots[0]!,
          record: {
            ...populatedList.bots[0]!.record!,
            agent: {
              ...populatedList.bots[0]!.record!.agent,
              options: [{ id: "reasoningEffort", value: "high" }],
            },
          },
        },
      ],
    });
    await using _ = await desktop();

    await using screen = await render(
      <ProjectBotsPanel
        environmentId={environmentId}
        project={projectPath}
        onSelectProject={vi.fn()}
        onOpenRun={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />,
    );

    // Editing an existing bot without switching agent/model retains saved agent.options.
    await screen.getByRole("button", { name: "Edit" }).click();
    await screen.getByRole("button", { name: "Save changes" }).click();
    expect(state.calls.at(-1)).toEqual({
      kind: "setBot",
      input: {
        name: "docs",
        record: {
          project: projectPath,
          agent: {
            instanceId: "claudeAgent",
            model: "claude-sonnet-4-5",
            ceiling: true,
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          instructions: "Keep documentation accurate and concise.",
          base: "main",
          deliver: "pr",
          budget: { taskUsd: 1, dayUsd: 5 },
          listen: true,
        },
      },
    });

    // Adding an Antigravity bot disables Codex and switches per-task cap to "none" in the dialog UI.
    await screen.getByRole("button", { name: "Add bot" }).click();
    await screen.getByRole("textbox", { name: "Name" }).fill("triage");
    await screen.getByRole("combobox", { name: "Agent" }).click();
    await expect
      .element(screen.getByRole("option", { name: /Codex \(unsupported\)/ }))
      .toHaveAttribute("aria-disabled", "true");
    await screen.getByRole("option", { name: "Antigravity" }).click();
    await expect.element(screen.getByLabelText("Per-task cap (USD)")).toHaveValue("none");
    await screen.getByRole("button", { name: "Cancel" }).click();
  });

  it("prefills the morning brief, walled to the project's GitHub and mail servers, and saves only on Save", async () => {
    reset(populatedList);
    state.mcpServers = {
      github: { enabled: true },
      "work-mail": { enabled: true },
      linear: { enabled: true },
      "old-github": { enabled: false },
    };
    await using _ = await desktop();
    await using screen = await render(
      <ProjectBotsPanel
        environmentId={environmentId}
        project={projectPath}
        onSelectProject={vi.fn()}
        onOpenRun={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />,
    );

    await screen.getByRole("button", { name: "Morning brief" }).click();
    await expect.element(browserPage.getByText("Set up the morning brief")).toBeVisible();
    await expect.element(screen.getByRole("textbox", { name: "Name" })).toHaveValue("brief");
    await expect
      .element(
        browserPage.getByText("It reads only github and work-mail, nothing else of the project's."),
      )
      .toBeVisible();
    // Prefill only: opening the form creates and schedules nothing.
    expect(state.calls).toEqual([]);
    expect(screen.router?.state.location.pathname).toBe("/");

    await screen.getByRole("button", { name: "Save", exact: true }).click();
    const saved = state.calls.at(-1) as {
      readonly kind: string;
      readonly input: { readonly name: string; readonly record: Record<string, unknown> };
    };
    expect(saved.kind).toBe("setBot");
    expect(saved.input.name).toBe("brief");
    expect(saved.input.record).toMatchObject({
      agent: { instanceId: "claudeAgent", ceiling: true },
      deliver: "answer",
      listen: false,
      tools: { mcp: ["github", "work-mail"] },
    });
    // Then the schedule opens, filled in and unsaved: the room, its message, 07:30 daily.
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/settings/scheduled-tasks"),
    );
    expect(screen.router?.state.location.search).toMatchObject({
      roomThreadId: "room-thread-1",
      roomPrompt: "@brief your morning brief, please",
      roomDailyAt: "07:30",
    });
    expect(state.calls.filter((call) => call.kind !== "setBot")).toEqual([]);
  });

  it("says the brief would read nothing when the project has no GitHub or mail server, and walls it shut", async () => {
    reset({ ...populatedList, bots: [] });
    state.mcpServers = { linear: { enabled: true }, github: { enabled: false } };
    await using _ = await desktop();
    await using screen = await render(
      <ProjectBotsPanel
        environmentId={environmentId}
        project={projectPath}
        onSelectProject={vi.fn()}
        onOpenRun={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />,
    );

    await screen.getByRole("button", { name: "Morning brief" }).click();
    await expect
      .element(browserPage.getByText(/has no GitHub or mail server turned on/))
      .toBeVisible();
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(state.calls.at(-1)).toMatchObject({
      kind: "setBot",
      input: { name: "brief", record: { tools: { mcp: [] } } },
    });
  });

  it("offers the morning brief only while no bot is named brief", async () => {
    reset({
      ...populatedList,
      bots: [{ ...populatedList.bots[0]!, name: "brief" }],
    });
    await using _ = await desktop();
    await using screen = await render(
      <ProjectBotsPanel
        environmentId={environmentId}
        project={projectPath}
        onSelectProject={vi.fn()}
        onOpenRun={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />,
    );
    await expect.element(screen.getByRole("button", { name: "Morning brief" })).toBeDisabled();
  });

  it("sends the revision it opened, and on a stale refusal reloads the bot's newer record", async () => {
    const lastSentRevision = () =>
      (state.calls.at(-1)?.input as { readonly expectedRevision?: string } | undefined)
        ?.expectedRevision;
    const opened = populatedList.bots[0]!;
    reset({ ...populatedList, bots: [{ ...opened, revision: "r1" }] });
    state.failWith = new BotsRequestError({
      message: "@docs changed since you opened it: reload it and make your edit again.",
      stale: true,
    });
    await using _ = await desktop();
    await using screen = await render(
      <ProjectBotsPanel
        environmentId={environmentId}
        project={projectPath}
        onSelectProject={vi.fn()}
        onOpenRun={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />,
    );

    await screen.getByRole("button", { name: "Edit" }).click();
    await screen.getByRole("button", { name: "Save changes" }).click();
    expect(lastSentRevision()).toBe("r1");
    await expect.element(screen.getByText(/changed since you opened it/)).toBeVisible();

    // Reload refreshes the list; the editor reopens on the newer record, which the next save is made from.
    state.failWith = null;
    state.refresh.mockImplementation(() => {
      state.list = {
        ...populatedList,
        bots: [
          { ...opened, revision: "r2", record: { ...opened.record!, instructions: "Theirs." } },
        ],
      };
    });
    await screen.getByRole("button", { name: "Reload @docs" }).click();
    expect(state.refresh).toHaveBeenCalled();
    await expect
      .element(screen.getByRole("textbox", { name: "Instructions" }))
      .toHaveValue("Theirs.");
    await screen.getByRole("button", { name: "Save changes" }).click();
    expect(lastSentRevision()).toBe("r2");
  });

  it("shows View run and a warning without restoring draft when room started but post failed", async () => {
    reset(populatedList);
    state.sendResponse = {
      runId: "run-room-partial",
      kind: "message",
      posted: false,
      postError: "room thread locked",
    };
    const onOpenRun = vi.fn();
    await using _ = await desktop();

    await using screen = await render(
      <ProjectBotsPanel
        environmentId={environmentId}
        project={projectPath}
        onSelectProject={vi.fn()}
        onOpenRun={onOpenRun}
        onOpenDefinitions={vi.fn()}
      />,
    );

    const composer = screen.getByRole("textbox", { name: "Room message" });
    await composer.fill("@docs check partial");
    await screen.getByRole("button", { name: "Send", exact: true }).click();

    await expect.element(composer).toHaveValue("");
    await expect.element(screen.getByText(/run-room-partial/)).toBeVisible();
    await expect.element(screen.getByText(/room thread locked/)).toBeVisible();
    await screen.getByRole("button", { name: "View run" }).click();
    expect(onOpenRun).toHaveBeenCalledWith("run-room-partial");

    // Failed pre-start send restores draft and reuses the exact same idempotencyKey on retry.
    state.calls = [];
    state.fail = "temporary outage";
    await composer.fill("@docs retry key");
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect.element(composer).toHaveValue("@docs retry key");
    state.fail = null;
    state.sendResponse = { runId: "run-room-retried", kind: "message", posted: true };
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    expect(state.calls.length).toBe(2);
    const firstKey = (state.calls[0]!.input as { readonly idempotencyKey: string }).idempotencyKey;
    const retryKey = (state.calls[1]!.input as { readonly idempotencyKey: string }).idempotencyKey;
    expect(retryKey).toBe(firstKey);

    // If the user typed a newer draft while the first send failed, keep the newer draft and offer Retry failed message with the original key.
    state.calls = [];
    state.holdSend = true;
    await composer.fill("@docs failed first");
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect.element(composer).toHaveValue("");
    await composer.fill("@docs newer draft");
    state.fail = "server hiccup";
    state.deferSend?.();
    await expect.element(composer).toHaveValue("@docs newer draft");
    await expect
      .element(screen.getByRole("button", { name: "Retry failed message" }))
      .toBeVisible();
    state.holdSend = false;
    state.fail = null;
    state.sendResponse = { runId: "run-room-recovered", kind: "message", posted: true };
    await screen.getByRole("button", { name: "Retry failed message" }).click();
    expect(state.calls.length).toBe(2);
    const failedInput = state.calls[0]!.input as {
      readonly text: string;
      readonly idempotencyKey: string;
    };
    const recoveredInput = state.calls[1]!.input as {
      readonly text: string;
      readonly idempotencyKey: string;
    };
    expect(recoveredInput.text).toBe("@docs failed first");
    expect(recoveredInput.idempotencyKey).toBe(failedInput.idempotencyKey);
    await expect.element(composer).toHaveValue("@docs newer draft");

    // While a failed message waits, Send stays off, so a second failure can't replace the first (CodeRabbit
    // r4866338849); the newer draft is kept.
    state.calls = [];
    state.holdSend = true;
    await composer.fill("@docs message A");
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await composer.fill("@docs message B");
    state.fail = "server hiccup";
    state.deferSend?.();
    await expect
      .element(screen.getByRole("button", { name: "Retry failed message" }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await expect.element(composer).toHaveValue("@docs message B");
    expect(state.calls.length).toBe(1);

    // A retry that starts the run but can't post it keeps the message and its key for another retry (CodeRabbit
    // r4866338861); posting it then clears it.
    const keyA = (state.calls[0]!.input as { readonly idempotencyKey: string }).idempotencyKey;
    state.holdSend = false;
    state.fail = null;
    state.sendResponse = {
      runId: "run-room-a",
      kind: "message",
      posted: false,
      postError: "room thread locked",
    };
    await screen.getByRole("button", { name: "Retry failed message" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Retry failed message" }))
      .toBeVisible();
    state.sendResponse = { runId: "run-room-a", kind: "message", posted: true };
    await screen.getByRole("button", { name: "Retry failed message" }).click();
    expect(
      state.calls
        .slice(1)
        .map((one) => (one.input as { readonly idempotencyKey: string }).idempotencyKey),
    ).toEqual([keyA, keyA]);
    await expect
      .element(screen.getByRole("button", { name: "Retry failed message" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    await expect.element(composer).toHaveValue("@docs message B");
  });

  it("renders loading, error, empty, and read-only/offline states and supports keyboard focus and shortcuts", async () => {
    await using _ = await desktop();

    // 1. Loading state
    reset(null);
    state.isPending = true;
    {
      await using screen = await render(
        <ProjectBotsPanel
          environmentId={environmentId}
          project={projectPath}
          onSelectProject={vi.fn()}
          onOpenRun={vi.fn()}
          onOpenDefinitions={vi.fn()}
        />,
      );
      await expect.element(screen.getByRole("status")).toHaveTextContent("Loading bots…");
      await expect.element(screen.getByRole("button", { name: "Add bot" })).toBeDisabled();
    }

    // 2. Error state
    reset(null);
    state.queryError = "Server unreachable";
    {
      await using screen = await render(
        <ProjectBotsPanel
          environmentId={environmentId}
          project={projectPath}
          onSelectProject={vi.fn()}
          onOpenRun={vi.fn()}
          onOpenDefinitions={vi.fn()}
        />,
      );
      await expect.element(screen.getByText("Could not load bots")).toBeVisible();
      await expect.element(screen.getByText("Server unreachable")).toBeVisible();
    }

    // 2a. A server from before the Bots RPC refuses bots.list at its auth layer: that's "update", not an error.
    reset(null);
    state.queryError = "RPC method bots.list has no declared authorization scope.";
    {
      await using screen = await render(
        <ProjectBotsPanel
          environmentId={environmentId}
          project={projectPath}
          onSelectProject={vi.fn()}
          onOpenRun={vi.fn()}
          onOpenDefinitions={vi.fn()}
        />,
      );
      await expect.element(screen.getByText("This server doesn't support bots yet")).toBeVisible();
      await expect.element(screen.getByText("Could not load bots")).not.toBeInTheDocument();
      await expect.element(screen.getByRole("button", { name: "Add bot" })).toBeDisabled();
    }

    // 2b. A path the server doesn't know as a project: it says so instead of an empty list.
    reset({
      ...populatedList,
      bots: [],
      room: null,
      unregistered: `No project is registered at ${projectPath}.`,
    });
    {
      await using screen = await render(
        <ProjectBotsPanel
          environmentId={environmentId}
          project={projectPath}
          onSelectProject={vi.fn()}
          onOpenRun={vi.fn()}
          onOpenDefinitions={vi.fn()}
        />,
      );
      await expect
        .element(screen.getByText(`No project is registered at ${projectPath}.`))
        .toBeVisible();
    }

    // 3. Empty first-run state + workflows-unregistered warning
    const onOpenDefinitions = vi.fn();
    reset({
      ...populatedList,
      room: null,
      bots: [],
      botWorkflowRegistered: false,
      roomWorkflowRegistered: false,
    });
    {
      await using screen = await render(
        <ProjectBotsPanel
          environmentId={environmentId}
          project={projectPath}
          onSelectProject={vi.fn()}
          onOpenRun={vi.fn()}
          onOpenDefinitions={onOpenDefinitions}
        />,
      );
      await expect.element(screen.getByText("Bot workflows are not loaded yet")).toBeVisible();
      await screen.getByRole("button", { name: "Open definitions" }).click();
      expect(onOpenDefinitions).toHaveBeenCalledTimes(1);
      await expect.element(screen.getByText("Not opened")).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Open room" })).toBeEnabled();
      await expect.element(screen.getByText("No bots in this project yet")).toBeVisible();
    }

    // 4. Read-only / offline permission state disables mutating controls
    reset(populatedList);
    state.canOperateFlag = false;
    {
      await using screen = await render(
        <ProjectBotsPanel
          environmentId={environmentId}
          project={projectPath}
          onSelectProject={vi.fn()}
          onOpenRun={vi.fn()}
          onOpenDefinitions={vi.fn()}
        />,
      );
      await expect.element(screen.getByRole("button", { name: "Add bot" })).toBeDisabled();
      await expect.element(screen.getByRole("button", { name: "Edit" })).toBeDisabled();
      await expect.element(screen.getByRole("button", { name: "Delete @docs" })).toBeDisabled();
      await expect
        .element(screen.getByRole("button", { name: "Stop", exact: true }))
        .toBeDisabled();
      await expect.element(screen.getByRole("button", { name: "Stop all" })).toBeDisabled();
      await expect.element(screen.getByRole("textbox", { name: "Room message" })).toBeDisabled();
    }

    // 5. Keyboard focus (Add bot auto-focus, Tab navigation inside dialog, Escape closes) & Ctrl+Enter send
    reset(populatedList);
    {
      await using screen = await render(
        <ProjectBotsPanel
          environmentId={environmentId}
          project={projectPath}
          onSelectProject={vi.fn()}
          onOpenRun={vi.fn()}
          onOpenDefinitions={vi.fn()}
        />,
      );
      await screen.getByRole("button", { name: "Add bot" }).click();
      const dialog = screen.getByRole("dialog");
      await expect.element(dialog).toBeVisible();
      const nameInput = screen.getByRole("textbox", { name: "Name" });
      await expect.element(nameInput).toHaveFocus();
      await userEvent.tab();
      expect(dialog.element().contains(document.activeElement)).toBe(true);
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();

      const composer = screen.getByRole("textbox", { name: "Room message" });
      await userEvent.click(composer);
      await userEvent.type(composer, "@docs keyboard send");
      await userEvent.keyboard("{Control>}{Enter}{/Control}");
      await expect.element(screen.getByText("Sent to room.")).toBeVisible();
      expect((state.calls.at(-1)?.input as { readonly text?: string } | undefined)?.text).toBe(
        "@docs keyboard send",
      );
    }
  });
});
