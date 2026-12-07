import {
  type ContextAgentAccounts,
  type ContextAgentAccountsUpdate,
  ContextAgentAccountError,
  EnvironmentId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  scopes: new Set<string>(),
  update: null as ContextAgentAccountsUpdate | null,
  command: vi.fn(),
  toast: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_id: unknown, scope: string) => state.scopes.has(scope)) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => ({
    data: atom === null ? null : state.update,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: atom !== null && state.update !== null,
    dataUpdatedAt: 0,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.command) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () => ({ dialogs: { confirm: state.confirm } }) as never,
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

const changed = { _tag: "Success", value: { _tag: "Changed" } } as const;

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
  state.update = { _tag: "Available", accounts };
  state.command.mockReset().mockResolvedValue(changed);
  state.toast.mockReset();
  state.confirm.mockReset().mockResolvedValue(true);
}

describe("ContextAgentAccountsSection", () => {
  it("shows the app's accounts and switches to another one", async () => {
    setup();
    await using screen = await render(section());
    await expect.element(screen.getByText("ChatGPT accounts")).toBeVisible();
    await expect
      .element(screen.getByText("None yet. Sign in to Claude above to add one."))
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
        command: { _tag: "SelectAccount", provider: "openai", accountId: "p2" },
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
    expect(sent()).toEqual({
      _tag: "RenameAccount",
      provider: "openai",
      accountId: "p2",
      label: "Personal",
    });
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
    expect(sent(1)).toEqual({ _tag: "RemoveAccount", provider: "openai", accountId: "p2" });
  });

  it("keeps, replaces or removes an endpoint's key as the user chooses", async () => {
    setup();
    await using screen = await render(section());
    const lab = screen.getByRole("group", { name: "Lab" });
    await lab.getByRole("button", { name: "Connection" }).click();
    await screen.getByRole("button", { name: "Save" }).click();
    expect(sent()).toEqual({
      _tag: "ConnectEndpoint",
      endpointId: "e1",
      baseUrl: "http://localhost:8080/v1",
    });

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
      input.command._tag === "DiscoverEndpointModels"
        ? {
            _tag: "Success",
            value: {
              _tag: "Discovered",
              models: [{ id: "qwen", contextWindow: 32768, imageInput: true }],
            },
          }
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
    expect(sent(1)).toEqual({
      _tag: "SaveEndpointModel",
      endpointId: "e1",
      model: {
        id: "qwen",
        contextWindow: 32768,
        outputBudget: null,
        toolCalling: true,
        imageInput: true,
        userReasoning: { options: ["low", "high"], default: "high" },
      },
    });
  });

  it("tests a model and says what the app answered when it refuses", async () => {
    setup();
    await using screen = await render(section());
    const glm = screen.getByRole("group", { name: "glm" });
    await glm.getByRole("button", { name: "Test" }).click();
    expect(sent()).toEqual({ _tag: "TestEndpointModel", endpointId: "e1", modelId: "glm" });
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success", title: "The model answered" }),
    );

    state.command.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new ContextAgentAccountError({
          reason: "refused",
          message: "The endpoint did not answer.",
        }),
      ),
    });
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
    expect(sent()).toEqual({
      _tag: "SelectDefaultModel",
      provider: "openai-compatible",
      endpointId: "e1",
      model: "glm",
      reasoningEffort: "high",
    });
    await userEvent.keyboard("{Escape}");
  });

  it("says when the app does not answer, and shows nothing without the providers scope", async () => {
    setup();
    state.update = { _tag: "Unreachable" };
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
});
