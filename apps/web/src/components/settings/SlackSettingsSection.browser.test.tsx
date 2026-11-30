import { RegistryContext } from "@effect/atom-react";
import type { SlackActivityState, SlackConnectionStatus } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const { state, updateSettings, refreshStatus, refreshStatusCommand } = vi.hoisted(() => ({
  state: {
    command: "mcp-gateway",
    commandListeners: new Set<() => void>(),
    activity: null as unknown,
    canWrite: true,
  },
  updateSettings: vi.fn(async (_request: unknown) => ({
    _tag: "Success" as const,
    value: undefined,
  })),
  refreshStatus: vi.fn(async (_request: unknown): Promise<unknown> => ({ _tag: "Failure" })),
  refreshStatusCommand: { permissionAtom: () => null },
}));

vi.mock(import("../../state/slack"), () => ({
  slackEnvironment: {
    activity: () => state.activity,
    refreshStatus: refreshStatusCommand,
  } as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === refreshStatusCommand ? refreshStatus : vi.fn()) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => state.canWrite) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  usePrimarySettingsAvailable: (() => true) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "environment" },
    environments: [],
    connectedEnvironments: [],
    targets: [],
    target: null,
  })) as never,
  useOptionalSettingsScope: (() => null) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: ((select: (settings: unknown) => unknown) =>
    select({
      slack: {
        command: useSyncExternalStore(
          (listener) => {
            state.commandListeners.add(listener);
            return () => state.commandListeners.delete(listener);
          },
          () => state.command,
        ),
      },
    })) as never,
  useUpdateScopedSettings: (() => updateSettings) as never,
}));

import { SlackSettingsSection } from "./SlackSettingsSection";

const environmentId = "env" as never;

type ActivityResult = AsyncResult.AsyncResult<SlackActivityState, never>;

const activityOf = (status: SlackConnectionStatus): ActivityResult =>
  AsyncResult.success({ status, rows: [], listsVersion: { dms: 0, threads: 0, channels: 0 } });

const NOT_CONNECTED: SlackConnectionStatus = {
  _tag: "not-connected",
  reason: "unavailable",
  command: "mcp-gateway",
};

let registry = AtomRegistry.make();
let source = Atom.make<ActivityResult>(AsyncResult.initial(true));
let failing = false;

function setup(status: SlackConnectionStatus | null, command = "mcp-gateway") {
  updateSettings.mockReset();
  updateSettings.mockResolvedValue({ _tag: "Success", value: undefined });
  refreshStatus.mockReset();
  refreshStatus.mockResolvedValue(AsyncResult.failure(Cause.fail("refresh failed")));
  state.command = command;
  state.canWrite = true;
  registry = AtomRegistry.make();
  failing = false;
  source = Atom.make<ActivityResult>(
    status === null ? AsyncResult.initial<SlackActivityState, never>(true) : activityOf(status),
  );
  state.activity = Atom.make((get) =>
    failing
      ? AsyncResult.failure<SlackActivityState, never>(Cause.die(new Error("subscription lost")))
      : get(source),
  );
}

const storeCommand = (command: string) => {
  state.command = command;
  for (const listener of state.commandListeners) listener();
};

const publish = (result: ActivityResult) => registry.set(source, result);

const section = () => (
  <RegistryContext.Provider value={registry}>
    <SlackSettingsSection environmentId={environmentId} />
  </RegistryContext.Provider>
);

describe("SlackSettingsSection", () => {
  it("names the configured command followed by auth login when unauthenticated", async () => {
    setup({ _tag: "not-connected", reason: "unauthenticated", command: "my-gateway" });
    await using screen = await render(section());

    await expect.element(screen.getByText("Not connected")).toBeInTheDocument();
    await expect.element(screen.getByText("my-gateway auth login")).toBeInTheDocument();
  });

  it.each([
    ["missing-tool", "Install the MCP gateway CLI on the server's machine"],
    ["no-slack", "The gateway account has no Slack access."],
    ["unavailable", "Slack can't be reached right now."],
  ] as const)("shows its own sentence for %s", async (reason, sentence) => {
    setup({ _tag: "not-connected", reason, command: "mcp-gateway" });
    await using screen = await render(section());

    await expect.element(screen.getByText(sentence, { exact: false })).toBeInTheDocument();
  });

  it("shows Checking… until the first snapshot, then the settled status and later updates", async () => {
    setup(null);
    await using screen = await render(section());
    await expect.element(screen.getByText("Checking…")).toBeInTheDocument();

    publish(activityOf({ _tag: "connected", userId: "U123" as never }));
    await expect.element(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("Checking…").query()).toBeNull();

    publish(activityOf({ _tag: "not-connected", reason: "no-slack", command: "mcp-gateway" }));
    await expect.element(screen.getByText("Not connected")).toBeInTheDocument();
  });

  it.each([
    ["with a user id", { _tag: "reconnecting", userId: "U123" }, "Reconnecting"],
    ["without a user id", { _tag: "reconnecting" }, "Checking…"],
  ] as const)("shows %s while reconnecting as %s", async (_name, status, label) => {
    setup(status as SlackConnectionStatus);
    await using screen = await render(section());

    await expect.element(screen.getByText(label)).toBeInTheDocument();
  });

  it("presents a failed subscription with Retry, which shows the settled status once it recovers", async () => {
    setup({ _tag: "connected", userId: "U123" as never });
    failing = true;
    await using screen = await render(section());

    await expect
      .element(screen.getByText("Couldn't check the Slack connection"))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check again" }).query()).toBeNull();

    failing = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    await expect.element(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("Couldn't check the Slack connection").query()).toBeNull();
    await expect.element(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
  });

  it("writes the trimmed command on commit and the default on reset", async () => {
    setup({ _tag: "connected", userId: "U123" as never }, "old-gateway");
    await using screen = await render(section());

    const input = screen.getByRole("textbox", { name: "CLI command" });
    await userEvent.fill(input, " my-gateway ");
    await userEvent.keyboard("{Enter}");
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ slack: { command: "my-gateway" } });

    updateSettings.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Reset CLI command to default" }));
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ slack: { command: "mcp-gateway" } });
  });

  it("writes an empty command and then shows the default as the placeholder", async () => {
    setup({ _tag: "connected", userId: "U123" as never }, "old-gateway");
    await using screen = await render(section());

    updateSettings.mockImplementationOnce(async (request) => {
      const { command } = (request as { slack: { command: string } }).slack;
      storeCommand(command || "mcp-gateway");
      return { _tag: "Success" as const, value: undefined };
    });
    const input = screen.getByRole("textbox", { name: "CLI command" });
    await expect.element(input).toHaveValue("old-gateway");
    await userEvent.fill(input, "");
    await userEvent.keyboard("{Enter}");
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ slack: { command: "" } });

    await expect.element(input).toHaveValue("");
    await expect.element(input).toHaveAttribute("placeholder", "mcp-gateway");
    expect(screen.getByRole("button", { name: "Reset CLI command to default" }).query()).toBeNull();
  });

  it("writes nothing for a blank commit while the command is already the default", async () => {
    setup({ _tag: "connected", userId: "U123" as never });
    await using screen = await render(section());

    await userEvent.fill(screen.getByRole("textbox", { name: "CLI command" }), "   ");
    await userEvent.keyboard("{Enter}");

    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("turns the command row off when scoped writes are not allowed", async () => {
    setup({ _tag: "connected", userId: "U123" as never }, "old-gateway");
    state.canWrite = false;
    await using screen = await render(section());

    const input = screen.getByRole("textbox", { name: "CLI command" });
    expect(input.element().closest("[inert]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Reset CLI command to default" }).query()).toBeNull();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("shows the status that Check again returned", async () => {
    setup(NOT_CONNECTED);
    refreshStatus.mockResolvedValue(
      AsyncResult.success({ _tag: "connected", userId: "U123" } as SlackConnectionStatus),
    );
    await using screen = await render(section());

    await userEvent.click(screen.getByRole("button", { name: "Check again" }));

    await expect.element(screen.getByText("Connected")).toBeInTheDocument();
    expect(refreshStatus).toHaveBeenCalledExactlyOnceWith({ environmentId, input: {} });
    await expect.element(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
  });

  it("returns to the subscription's status when it reports after a manual check", async () => {
    setup(NOT_CONNECTED);
    refreshStatus.mockResolvedValue(
      AsyncResult.success({ _tag: "connected", userId: "U123" } as SlackConnectionStatus),
    );
    await using screen = await render(section());
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await expect.element(screen.getByText("Connected")).toBeInTheDocument();

    publish(activityOf({ _tag: "not-connected", reason: "missing-tool", command: "mcp-gateway" }));

    await expect.element(screen.getByText("Not connected")).toBeInTheDocument();
    expect(screen.getByText("Connected", { exact: true }).query()).toBeNull();
  });

  it.each([
    ["fails", AsyncResult.failure(Cause.fail("refresh failed"))],
    ["ends unknown", AsyncResult.failure(Cause.die(new Error("connection dropped")))],
  ] as const)(
    "keeps the last streamed status and re-enables Check again when it %s",
    async (_name, outcome) => {
      setup(NOT_CONNECTED);
      refreshStatus.mockResolvedValue(outcome);
      await using screen = await render(section());

      await userEvent.click(screen.getByRole("button", { name: "Check again" }));

      expect(refreshStatus).toHaveBeenCalledTimes(1);
      await expect.element(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
      await expect.element(screen.getByText("Not connected")).toBeInTheDocument();
      await expect.element(screen.getByText("Slack can't be reached right now.")).toBeVisible();
    },
  );

  it("disables Check again, keeping its label, while the check runs", async () => {
    setup(NOT_CONNECTED);
    let settle!: (result: unknown) => void;
    refreshStatus.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    await using screen = await render(section());

    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await expect.element(screen.getByRole("button", { name: "Check again" })).toBeDisabled();
    expect(refreshStatus).toHaveBeenCalledTimes(1);

    settle(AsyncResult.success({ _tag: "connected", userId: "U123" }));
    await expect.element(screen.getByText("Connected")).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
  });
});
