import {
  type ContextAgentAccounts,
  type ContextAgentAccountsUpdate,
  type ContextAgentAppSettingsUpdate,
  type ContextAgentGoalSettings,
  ContextAgentAppSettingsError,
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
  appSettings: null as ContextAgentAppSettingsUpdate | null,
  accounts: null as ContextAgentAccountsUpdate | null,
  providers: [] as ReadonlyArray<{ readonly instanceId: string; readonly driver: string }>,
  command: vi.fn(),
  toast: vi.fn(),
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_id: unknown, scope: string) => state.scopes.has(scope)) as never,
}));
vi.mock(import("../../state/contextAgentSettings"), () => ({
  contextAgentSettingsEnvironment: {
    appSettings: () => "appSettings",
    accounts: () => "accounts",
    appSettingsCommand: "appSettingsCommand",
  } as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => {
    const data =
      atom === "appSettings" ? state.appSettings : atom === "accounts" ? state.accounts : null;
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
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.command) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: (() => new Map([["local", state.providers]])) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});

import { ContextAgentSettingsPanel } from "./ContextAgentSettingsPanel";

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
  ],
  endpoints: [
    {
      id: "e1",
      label: "Lab",
      baseUrl: "http://localhost:8080/v1",
      hasApiKey: true,
      selected: true,
      models: [],
    },
  ],
  defaultModel: null,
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

const goals: ContextAgentGoalSettings = {
  concurrency: 2,
  effectiveConcurrency: 2,
  concurrencyLimit: 32,
  projectOrder: [
    { id: "web", name: "web", root: "/Users/me/work/web" },
    { id: "api", name: "api", root: "/Users/me/work/api" },
    { id: "docs", name: "docs", root: "/Users/me/work/docs" },
  ],
  roleModels: {
    planner: {
      provider: "openai-compatible",
      account: "e1",
      model: "glm",
      reasoningEffort: "high",
    },
    executor: null,
    verifier: {
      provider: "anthropic",
      account: "c1",
      model: "claude-fable-5-2",
      reasoningEffort: "medium",
    },
  },
  skillRouterModel: {
    provider: "openai",
    account: null,
    model: "gpt-5.5",
    reasoningEffort: "medium",
  },
  improvementModel: null,
};

const sent = (index = 0) => state.command.mock.calls[index]?.[0]?.input.command;

const panel = () => (
  <ContextAgentSettingsPanel environmentId={environmentId} instanceId={instanceId} />
);

function setup() {
  state.scopes = new Set(["providers:manage"]);
  state.appSettings = { _tag: "Available", settings: { goals } };
  state.accounts = { _tag: "Available", accounts };
  state.providers = [{ instanceId: "contextAgent", driver: "contextAgent" }];
  state.command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.toast.mockReset();
}

describe("ContextAgentSettingsPanel", () => {
  it("saves how many cards run at once, or goes back to the device's default", async () => {
    setup();
    await using screen = await render(panel());
    const count = screen.getByRole("spinbutton", { name: "Cards at once" });
    await expect.element(count).toHaveValue(2);
    await expect.element(screen.getByText("Now 2.")).toBeVisible();
    const save = screen.getByRole("button", { name: "Save" });
    // The number already set saves nothing.
    await expect.element(save).toBeDisabled();
    await count.fill("40");
    await expect.element(save).toBeDisabled();
    await count.fill("4");
    await save.click();
    expect(sent()).toEqual({ _tag: "SetConcurrency", concurrency: 4 });
    await screen.getByRole("button", { name: "Use default" }).click();
    expect(sent(1)).toEqual({ _tag: "SetConcurrency", concurrency: null });
  });

  it("moves a project up or down the order Goals run in", async () => {
    setup();
    await using screen = await render(panel());
    await expect.element(screen.getByRole("button", { name: "Move web up" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Move docs down" })).toBeDisabled();
    await screen.getByRole("button", { name: "Move api up" }).click();
    expect(sent()).toEqual({ _tag: "MoveProject", projectId: "api", before: "web" });
    await screen.getByRole("button", { name: "Move api down" }).click();
    // Moving down the second to last project puts it last.
    expect(sent(1)).toEqual({ _tag: "MoveProject", projectId: "api", before: null });
  });

  it("chooses each role's model, account and effort, and sends nothing for the one set", async () => {
    setup();
    await using screen = await render(panel());
    await expect
      .element(screen.getByRole("combobox", { name: "Verifier model", exact: true }))
      .toHaveTextContent("claude-fable-5-2 · Claude (not available now)");

    const planner = screen.getByRole("combobox", { name: "Planner model", exact: true });
    await expect.element(planner).toHaveTextContent("glm · Lab");
    await planner.click();
    await browserPage.getByRole("option", { name: "glm · Lab" }).click();
    expect(state.command).not.toHaveBeenCalled();
    await screen.getByRole("combobox", { name: "Planner model's reasoning effort" }).click();
    await browserPage.getByRole("option", { name: "low" }).click();
    expect(sent()).toEqual({
      _tag: "SetRoleModel",
      role: "planner",
      selection: {
        provider: "openai-compatible",
        account: "e1",
        model: "glm",
        reasoningEffort: "low",
      },
    });

    await screen.getByRole("combobox", { name: "Executor model", exact: true }).click();
    await browserPage.getByRole("option", { name: "GPT-5.5 · ChatGPT" }).click();
    expect(sent(1)).toEqual({
      _tag: "SetRoleModel",
      role: "executor",
      selection: { provider: "openai", account: null, model: "gpt-5.5", reasoningEffort: "medium" },
    });

    await screen.getByRole("combobox", { name: "Skill picker model's account" }).click();
    await browserPage.getByRole("option", { name: "Work" }).click();
    expect(sent(2)).toEqual({
      _tag: "SetSkillRouterModel",
      selection: { provider: "openai", account: "p2", model: "gpt-5.5", reasoningEffort: "medium" },
    });
    await screen.getByRole("combobox", { name: "Skill picker model", exact: true }).click();
    await browserPage.getByRole("option", { name: "Off" }).click();
    expect(sent(3)).toEqual({ _tag: "SetSkillRouterModel", selection: null });
    await userEvent.keyboard("{Escape}");
  });

  it("says what the app answered when it refuses a change", async () => {
    setup();
    state.command.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new ContextAgentAppSettingsError({
          reason: "refused",
          message: "The context-agent app no longer has this project.",
        }),
      ),
    });
    await using screen = await render(panel());
    await screen.getByRole("button", { name: "Move docs up" }).click();
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Could not move the project",
        description: "The context-agent app no longer has this project.",
      }),
    );
  });

  it("says when the app does not answer, and when the connection may not manage providers", async () => {
    setup();
    state.appSettings = { _tag: "Unreachable" };
    {
      await using screen = await render(panel());
      await expect
        .element(
          screen.getByText(/The context-agent app did not answer\. Check that it is running/),
        )
        .toBeVisible();
    }
    state.scopes = new Set();
    await using hidden = await render(panel());
    await expect.element(hidden.getByText(/lacks permission to manage providers/)).toBeVisible();
    await expect.element(hidden.getByText("Goals")).not.toBeInTheDocument();
  });
});
