import {
  ContextAgentAccountCommand,
  ContextAgentAccountCommandResult,
  ContextAgentAccountError,
  type ContextAgentAccounts,
  ContextAgentAccountsUpdate,
  EnvironmentId,
  type ProviderAuthState,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  scopes: new Set<string>(),
  update: null as ContextAgentAccountsUpdate | null,
  auth: null as ProviderAuthState | null,
  command: vi.fn(),
  authState: vi.fn(() => "auth"),
  startAuth: vi.fn(),
  completeAuth: vi.fn(),
  cancelAuth: vi.fn(),
  toast: vi.fn(),
  confirm: vi.fn(),
  openExternal: vi.fn(),
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_id: unknown, scope: string) => state.scopes.has(scope)) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: state.authState as never,
      startProviderAuth: state.startAuth as never,
      completeProviderAuth: state.completeAuth as never,
      cancelProviderAuth: state.cancelAuth as never,
    },
  };
});
vi.mock(import("../../state/query"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  };
  return {
    ...(await original()),
    useEnvironmentQuery: ((atom: unknown) => {
      const data = useSyncExternalStore(subscribe, () =>
        atom === null ? null : atom === "auth" ? state.auth : state.update,
      );
      return {
        data,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: data !== null,
        dataUpdatedAt: 0,
        refresh: vi.fn(),
      };
    }) as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  // The sign-in's commands answer themselves; every account command goes to `state.command`.
  useAtomCommand: ((atom: unknown) =>
    atom === state.startAuth || atom === state.completeAuth || atom === state.cancelAuth
      ? atom
      : state.command) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () =>
    ({ dialogs: { confirm: state.confirm }, shell: { openExternal: state.openExternal } }) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});

import { ContextAgentAccountsSection } from "./ContextAgentAccountsSection";

const environmentId = EnvironmentId.make("local");
const instanceId = ProviderInstanceId.make("contextAgent");

const accounts: ContextAgentAccounts = {
  subscriptions: [
    {
      provider: "openai",
      accounts: [
        { id: "p1", label: "ChatGPT 1", selected: true },
        { id: "p2", label: "Work", selected: false },
      ],
    },
    { provider: "anthropic", accounts: [] },
  ],
  endpoints: [
    {
      id: "e1",
      label: "Lab",
      baseUrl: "http://localhost:8080/v1",
      hasApiKey: true,
      selected: true,
      models: [
        {
          id: "glm",
          contextWindow: 131072,
          outputBudget: null,
          toolCalling: true,
          publishedReasoning: { options: ["low", "high"] },
        },
      ],
    },
  ],
  defaultModel: {
    provider: "openai",
    endpointId: null,
    model: "gpt-5.5",
    reasoningEffort: "medium",
  },
  defaultModelChoices: [
    {
      provider: "openai",
      endpointId: null,
      model: "gpt-5.5",
      displayName: "GPT-5.5",
      reasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    },
    {
      provider: "openai-compatible",
      endpointId: "e1",
      model: "glm",
      displayName: "glm",
      reasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high",
    },
  ],
};

const changed = AsyncResult.success(ContextAgentAccountCommandResult.cases.Changed.make({}));

function authState(patch: Partial<ProviderAuthState> = {}): ProviderAuthState {
  return {
    instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    ...patch,
  };
}

const claudeLogin = authState({
  phase: "waiting",
  flowId: "flow-1",
  interaction: {
    type: "browser",
    id: "flow-1",
    url: "https://claude.ai/oauth/authorize?state=test-only",
    requiresConsent: false,
    acceptsCallback: true,
  },
});

/** The sign-in moves on, as the server's subscription would tell it. */
const publishAuth = (next: ProviderAuthState) =>
  act(async () => {
    state.auth = next;
    for (const listener of state.listeners) listener();
  });

const sent = (index = 0) => state.command.mock.calls[index]?.[0]?.input.command;

const section = () => (
  <ContextAgentAccountsSection
    environmentId={environmentId}
    instanceId={instanceId}
    readOnly={false}
  />
);

function setup() {
  state.scopes = new Set(["providers:manage"]);
  state.update = ContextAgentAccountsUpdate.cases.Available.make({ accounts });
  state.auth = authState();
  state.command.mockReset().mockResolvedValue(changed);
  for (const command of [state.startAuth, state.completeAuth, state.cancelAuth])
    command.mockReset().mockResolvedValue(AsyncResult.success(authState()));
  state.toast.mockReset();
  state.confirm.mockReset().mockResolvedValue(true);
  state.openExternal.mockReset().mockResolvedValue(undefined);
}

describe("ContextAgentAccountsSection", () => {
  it("shows the app's accounts and switches to another one", async () => {
    setup();
    await using screen = await render(section());
    await expect.element(screen.getByText("ChatGPT accounts")).toBeVisible();
    await expect
      .element(screen.getByText("None yet. Add one to sign in to Claude in your browser."))
      .toBeVisible();
    expect(screen.getByRole("group", { name: "Lab" }).element().textContent).toContain(
      "http://localhost:8080/v1 · Key saved",
    );
    expect(screen.getByRole("group", { name: "glm" }).element().textContent).toContain(
      "131,072 token context · tools · low/high",
    );
    // The account in use offers no switch to itself.
    await expect
      .element(
        screen.getByRole("group", { name: "ChatGPT 1" }).getByRole("button", { name: "Use" }),
      )
      .not.toBeInTheDocument();
    await screen.getByRole("group", { name: "Work" }).getByRole("button", { name: "Use" }).click();
    expect(state.command).toHaveBeenCalledWith({
      environmentId,
      input: {
        instanceId,
        command: ContextAgentAccountCommand.cases.SelectAccount.make({
          provider: "openai",
          accountId: "p2",
        }),
      },
    });
  });

  it("renames an account in place and removes one only when confirmed", async () => {
    setup();
    await using screen = await render(section());
    const work = screen.getByRole("group", { name: "Work" });
    await work.getByRole("button", { name: "Rename" }).click();
    const name = screen.getByRole("textbox", { name: "New name for Work" });
    await name.clear();
    await name.fill("  Personal ");
    await screen.getByRole("button", { name: "Save" }).click();
    expect(sent()).toEqual(
      ContextAgentAccountCommand.cases.RenameAccount.make({
        provider: "openai",
        accountId: "p2",
        label: "Personal",
      }),
    );
    await expect.element(name).not.toBeInTheDocument();

    state.confirm.mockResolvedValueOnce(false);
    await screen
      .getByRole("group", { name: "Work" })
      .getByRole("button", { name: "Remove" })
      .click();
    expect(state.command).toHaveBeenCalledTimes(1);
    await screen
      .getByRole("group", { name: "Work" })
      .getByRole("button", { name: "Remove" })
      .click();
    expect(sent(1)).toEqual(
      ContextAgentAccountCommand.cases.RemoveAccount.make({ provider: "openai", accountId: "p2" }),
    );
  });

  it("adds a subscription account through the provider's sign-in, followed under its group", async () => {
    setup();
    await using screen = await render(section());
    await screen.getByRole("button", { name: "Add a Claude account" }).click();
    expect(state.startAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, methodId: "anthropic" },
    });

    await publishAuth(claudeLogin);
    await expect.element(screen.getByText("Finish signing in in your browser.")).toBeVisible();
    // One sign-in at a time: no group starts another while this one runs.
    await expect
      .element(screen.getByRole("button", { name: "Add a ChatGPT account" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Add a Claude account" }))
      .toBeDisabled();

    await screen.getByRole("button", { name: "Open browser" }).click();
    expect(state.openExternal).toHaveBeenCalledWith(
      "https://claude.ai/oauth/authorize?state=test-only",
    );
    await screen
      .getByLabelText("If the final localhost page does not load, paste its full URL here.")
      .fill(" http://localhost:54545/callback?code=test-only ");
    await screen.getByRole("button", { name: "Continue" }).click();
    expect(state.completeAuth).toHaveBeenCalledWith({
      environmentId,
      input: {
        instanceId,
        flowId: "flow-1",
        callbackUrl: "http://localhost:54545/callback?code=test-only",
      },
    });
    await screen.getByRole("button", { name: "Cancel" }).click();
    expect(state.cancelAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, flowId: "flow-1" },
    });

    await publishAuth(
      authState({ phase: "failed", message: "The Claude sign-in failed. Start again." }),
    );
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("The Claude sign-in failed. Start again.");
    await expect
      .element(screen.getByRole("button", { name: "Add a Claude account" }))
      .toBeEnabled();
  });

  it("follows a sign-in already under way when the page opens", async () => {
    setup();
    state.auth = claudeLogin;
    await using screen = await render(section());
    await expect.element(screen.getByText("Finish signing in in your browser.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await expect
      .element(screen.getByRole("button", { name: "Add a Claude account" }))
      .toBeDisabled();
  });

  it("adds an endpoint by its address, with or without a name and key", async () => {
    setup();
    await using screen = await render(section());
    await screen.getByRole("button", { name: "Add endpoint" }).click();
    await screen.getByRole("textbox", { name: "New endpoint's name" }).fill(" Home ");
    await screen
      .getByRole("textbox", { name: "New endpoint's base URL" })
      .fill("http://localhost:9000/v1");
    await screen.getByLabelText("New endpoint's key").fill("sk-home");
    await screen.getByRole("button", { name: "Add", exact: true }).click();
    expect(sent()).toEqual(
      ContextAgentAccountCommand.cases.AddEndpoint.make({
        label: "Home",
        baseUrl: "http://localhost:9000/v1",
        apiKey: "sk-home",
      }),
    );
    await expect
      .element(screen.getByRole("textbox", { name: "New endpoint's base URL" }))
      .not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Add endpoint" }).click();
    await screen
      .getByRole("textbox", { name: "New endpoint's base URL" })
      .fill("http://localhost:9001/v1");
    await screen.getByRole("button", { name: "Add", exact: true }).click();
    expect(sent(1)).toEqual(
      ContextAgentAccountCommand.cases.AddEndpoint.make({
        baseUrl: "http://localhost:9001/v1",
        apiKey: null,
      }),
    );
  });

  it("keeps, replaces or removes an endpoint's key as the user chooses", async () => {
    setup();
    await using screen = await render(section());
    const lab = screen.getByRole("group", { name: "Lab" });
    await lab.getByRole("button", { name: "Connection" }).click();
    await screen.getByRole("button", { name: "Save" }).click();
    expect(sent()).toEqual(
      ContextAgentAccountCommand.cases.ConnectEndpoint.make({
        endpointId: "e1",
        baseUrl: "http://localhost:8080/v1",
      }),
    );

    await lab.getByRole("button", { name: "Connection" }).click();
    await screen.getByLabelText("New key for Lab").fill("sk-new");
    await screen.getByRole("button", { name: "Save" }).click();
    expect(sent(1)).toMatchObject({ apiKey: "sk-new" });

    await lab.getByRole("button", { name: "Connection" }).click();
    await screen.getByRole("switch").click();
    await screen.getByRole("button", { name: "Save" }).click();
    expect(sent(2)).toMatchObject({ apiKey: null });
  });

  it("registers a model the endpoint lists, and checks the form first", async () => {
    setup();
    state.command.mockImplementation(async ({ input }) =>
      ContextAgentAccountCommand.guards.DiscoverEndpointModels(input.command)
        ? AsyncResult.success(
            ContextAgentAccountCommandResult.cases.Discovered.make({
              models: [{ id: "qwen", contextWindow: 32768, imageInput: true }],
            }),
          )
        : changed,
    );
    await using screen = await render(section());
    await screen.getByRole("button", { name: "Add a model" }).click();
    await screen.getByRole("button", { name: "Save" }).click();
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error", description: "Enter the model's id." }),
    );
    expect(state.command).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Find the endpoint's models" }).click();
    await screen.getByRole("button", { name: "qwen" }).click();
    await screen.getByRole("textbox", { name: "Reasoning efforts" }).fill("low, high");
    await screen.getByRole("textbox", { name: "Default reasoning effort" }).fill("high");
    await screen.getByRole("button", { name: "Save" }).click();
    expect(sent(1)).toEqual(
      ContextAgentAccountCommand.cases.SaveEndpointModel.make({
        endpointId: "e1",
        model: {
          id: "qwen",
          contextWindow: 32768,
          outputBudget: null,
          toolCalling: true,
          imageInput: true,
          userReasoning: { options: ["low", "high"], default: "high" },
        },
      }),
    );
  });

  it("tests a model and says what the app answered when it refuses", async () => {
    setup();
    await using screen = await render(section());
    const glm = screen.getByRole("group", { name: "glm" });
    await glm.getByRole("button", { name: "Test" }).click();
    expect(sent()).toEqual(
      ContextAgentAccountCommand.cases.TestEndpointModel.make({ endpointId: "e1", modelId: "glm" }),
    );
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success", title: "The model answered" }),
    );

    state.command.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new ContextAgentAccountError({
            reason: "refused",
            message: "The endpoint did not answer.",
          }),
        ),
      ),
    );
    await glm.getByRole("button", { name: "Test" }).click();
    expect(state.toast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "error",
        title: "The model did not answer",
        description: "The endpoint did not answer.",
      }),
    );
  });

  it("chooses the default model with the effort it starts on", async () => {
    setup();
    await using screen = await render(section());
    const model = screen.getByRole("combobox", { name: "Default model", exact: true });
    // The model already set sends nothing when chosen again.
    await model.click();
    await browserPage.getByRole("option", { name: "GPT-5.5 · ChatGPT" }).click();
    expect(state.command).not.toHaveBeenCalled();
    await model.click();
    await browserPage.getByRole("option", { name: "glm · Lab" }).click();
    expect(sent()).toEqual(
      ContextAgentAccountCommand.cases.SelectDefaultModel.make({
        provider: "openai-compatible",
        endpointId: "e1",
        model: "glm",
        reasoningEffort: "high",
      }),
    );
    await userEvent.keyboard("{Escape}");
  });

  it("says when the app does not answer, and shows nothing without the providers scope", async () => {
    setup();
    state.update = ContextAgentAccountsUpdate.cases.Unreachable.make({});
    {
      await using screen = await render(section());
      await expect
        .element(screen.getByText(/The context-agent app did not answer or could not list/))
        .toBeVisible();
    }

    state.scopes = new Set();
    await using hidden = await render(section());
    expect(hidden.container.textContent).toBe("");
  });

  it("guides the user when disabled, preparing the engine, or before any models are connected", async () => {
    setup();
    {
      await using screen = await render(
        <ContextAgentAccountsSection
          environmentId={environmentId}
          instanceId={instanceId}
          readOnly={false}
          enabled={false}
        />,
      );
      await expect
        .element(
          screen.getByText(
            /Enable this provider to automatically download and start the context-agent engine/,
          ),
        )
        .toBeVisible();
    }

    state.update = ContextAgentAccountsUpdate.cases.Unreachable.make({});
    {
      const downloadingProvider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("contextAgent"),
        enabled: true,
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Downloading the context-agent engine 0.5.1: 42% of 90 MB.",
        checkedAt: "2026-12-13T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      };
      await using screen = await render(
        <ContextAgentAccountsSection
          environmentId={environmentId}
          instanceId={instanceId}
          readOnly={false}
          enabled
          provider={downloadingProvider}
        />,
      );
      await expect
        .element(screen.getByText("Downloading the context-agent engine 0.5.1: 42% of 90 MB."))
        .toBeVisible();
      await expect
        .element(screen.getByText(/The context-agent app did not answer/))
        .not.toBeInTheDocument();
    }

    state.update = ContextAgentAccountsUpdate.cases.Available.make({
      accounts: {
        subscriptions: [
          { provider: "openai", accounts: [] },
          { provider: "anthropic", accounts: [] },
        ],
        endpoints: [],
        defaultModel: null,
        defaultModelChoices: [],
      },
    });
    await using empty = await render(section());
    await expect.element(empty.getByText(/No models are connected yet\./)).toBeVisible();
  });
});
