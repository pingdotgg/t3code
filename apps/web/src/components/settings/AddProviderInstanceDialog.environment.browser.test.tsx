import type { AcpRegistrySearchAgent } from "@t3tools/contracts/acpRegistry";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const actions = vi.hoisted(() => ({
  toast: vi.fn(),
  onOpenChange: vi.fn(),
  onCreated: vi.fn(),
  canManageProviders: true,
}));
const settingsHooks = vi.hoisted(() => ({
  read: vi.fn(() => ({ providerInstances: {} })),
  mutate: vi.fn(),
  useMutation: vi.fn(),
}));
const preparedAgent = vi.hoisted((): AcpRegistrySearchAgent => ({
  id: "kilo",
  name: "Kilo Code",
  version: "4.2.0",
  description: "Kilo ACP agent",
  authors: ["Kilo"],
  license: "Apache-2.0",
  website: null,
  repository: null,
  icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/kilo.svg",
  distribution: "binary",
  integrity: "sha256",
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  squashAtomCommandFailure: () => new Error("The settings update failed."),
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: settingsHooks.read as never,
  usePersistEnvironmentProviderInstanceMutation: settingsHooks.useMutation as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const hasScope = (environmentId: EnvironmentId, scope: string) =>
    environmentId === "remote-device" && scope === "providers:manage" && actions.canManageProviders;
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: actions.toast } };
});
vi.mock(import("./AcpRegistrySearchStep"), async (original) => ({
  ...(await original()),
  AcpRegistrySearchStep: ((props: {
    onPrepared: (agent: AcpRegistrySearchAgent) => void;
    onManualConfiguration: () => void;
    onLocalConfiguration: () => void;
  }) => (
    <div>
      <button type="button" onClick={() => props.onPrepared(preparedAgent)}>
        Use Kilo Code
      </button>
      <button type="button" onClick={props.onManualConfiguration}>
        Enter registry agent
      </button>
      <button type="button" onClick={props.onLocalConfiguration}>
        Use local command
      </button>
    </div>
  )) as never,
}));
vi.mock(import("./ProviderWizardAuthenticationStep"), async (original) => ({
  ...(await original()),
  ProviderWizardAuthenticationStep: (props: {
    environmentId: string;
    instanceId: string;
    onFinish: () => void;
  }) => (
    <section aria-label="Sign-in step">
      {props.environmentId}/{props.instanceId}
      <button type="button" onClick={props.onFinish}>
        Finish sign-in
      </button>
    </section>
  ),
}));

import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";

const remoteEnvironmentId = EnvironmentId.make("remote-device");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const dialog = () => (
  <AddProviderInstanceDialog
    open
    environmentId={remoteEnvironmentId}
    environmentLabel="Remote device"
    onOpenChange={actions.onOpenChange}
    onCreated={actions.onCreated}
  />
);
function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}
const click = (label: string) => act(async () => button(label).click());
const input = (selector: string) => {
  const found = document.querySelector<HTMLInputElement>(selector);
  expect(found, selector).not.toBeNull();
  return found!;
};
async function type(selector: string, value: string) {
  await userEvent.fill(input(selector), value);
  await act(async () => input(selector).blur());
}
const choose = (provider: string) =>
  act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="radio"]')]
      .find((tile) => tile.textContent?.startsWith(provider))!
      .click(),
  );
const signInStep = () => document.querySelector('[aria-label="Sign-in step"]');

function setup() {
  actions.canManageProviders = true;
  actions.toast.mockReset();
  actions.onOpenChange.mockReset();
  actions.onCreated.mockReset();
  settingsHooks.read.mockReset().mockReturnValue({ providerInstances: {} });
  settingsHooks.mutate.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  settingsHooks.useMutation.mockReset().mockReturnValue(settingsHooks.mutate);
}

describe("AddProviderInstanceDialog environment routing", () => {
  it("chooses an unused identity for another account without replacing configured instances", async () => {
    setup();
    settingsHooks.read.mockReturnValue({
      providerInstances: { codex_2: { driver: "codex", enabled: false } },
    });
    await using _screen = await render(dialog());
    await choose("Codex");
    await click("Next");
    await click("Add provider");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "codex_3",
      instance: {
        driver: "codex",
        enabled: true,
        displayName: "Codex 3",
        config: { setupMode: "existing" },
      },
    });
  });

  it("recognizes a Claude folder saved before the connection dropped, even after edits", async () => {
    setup();
    settingsHooks.mutate.mockResolvedValueOnce({ _tag: "Failure" });
    await using screen = await render(dialog());
    await choose("Claude");
    await click("Next");
    await click("Add provider");
    expect(actions.onOpenChange).not.toHaveBeenCalled();

    const { instanceId, instance } = settingsHooks.mutate.mock.calls[0]![0];
    await type("#add-provider-label", "Updated");
    const other = { ...instance, config: { homePath: "~/.other" } };
    settingsHooks.read.mockReturnValue({ providerInstances: { [instanceId]: other } });
    await screen.rerender(dialog());
    expect(actions.onCreated).not.toHaveBeenCalled();
    settingsHooks.read.mockReturnValue({
      providerInstances: { [instanceId]: { ...instance, enabled: false } },
    });
    await screen.rerender(dialog());
    expect(settingsHooks.mutate).toHaveBeenCalledTimes(1);
    expect(actions.onCreated).toHaveBeenCalledWith(instanceId, "claudeAgent");
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps a generated Claude folder on the same ID when retrying before settings arrive", async () => {
    setup();
    settingsHooks.mutate.mockResolvedValue({ _tag: "Failure" });
    await using screen = await render(dialog());
    await choose("Claude");
    await click("Next");
    await click("Add provider");
    const { instanceId, instance } = settingsHooks.mutate.mock.calls[0]![0];
    await type("#add-provider-label", "Work");
    await click("Add provider");
    expect(settingsHooks.mutate).toHaveBeenLastCalledWith({
      operation: "create",
      instanceId,
      instance: { ...instance, displayName: "Work" },
    });
    settingsHooks.read.mockReturnValue({ providerInstances: { [instanceId]: instance } });
    await screen.rerender(dialog());
    expect(actions.onCreated).toHaveBeenCalledExactlyOnceWith(instanceId, "claudeAgent");
  });

  it.each([undefined, "~/.work", ""])(
    "keeps an explicitly changed ID separate after a lost reply (folder %s)",
    async (folder) => {
      setup();
      settingsHooks.mutate.mockResolvedValueOnce({ _tag: "Failure" });
      await using _screen = await render(dialog());
      await choose("Claude");
      await click("Next");
      await click("Advanced");
      await type("#add-provider-claudeAgent-binaryPath", "/opt/claude");
      await click("Add provider");
      const original = settingsHooks.mutate.mock.calls[0]![0].instance.config.homePath;
      if (folder !== undefined) await type("#add-provider-claudeAgent-homePath", folder);
      await type("#add-provider-instance-id", "claude_work");
      await click("Add provider");
      const { instanceId, instance } = settingsHooks.mutate.mock.calls[1]![0];
      expect(instanceId).toBe("claude_work");
      expect(instance.config.binaryPath).toBe("/opt/claude");
      expect(instance.config.homePath).not.toBe(original);
      if (folder === undefined) expect(instance.config.homePath).toMatch(/^~\/\.claude-t3\/[^/]+$/);
      else expect(instance.config.homePath).toBe(folder || undefined);
    },
  );

  // regression: #2813 the wizard advanced past an invalid instance id
  it("opens Advanced on an invalid ID, then keeps a failed save open with its reason", async () => {
    setup();
    settingsHooks.mutate.mockResolvedValueOnce({ _tag: "Failure" });
    await using _screen = await render(dialog());
    await choose("Claude");
    await click("Next");
    await click("Advanced");
    const homePath = input("#add-provider-claudeAgent-homePath").value;
    expect(homePath).toMatch(/^~\/\.claude-t3\/[^/]+$/);
    await type("#add-provider-instance-id", "1 bad id");
    await click("Advanced");
    await click("Add provider");
    expect(settingsHooks.mutate).not.toHaveBeenCalled();
    expect(button("Advanced").getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(input("#add-provider-instance-id"));

    await type("#add-provider-instance-id", "claude_work");
    await userEvent.fill(input("#add-provider-claudeAgent-binaryPath"), "/opt/claude");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("The settings update failed."),
    );
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "claude_work",
      instance: {
        driver: "claudeAgent",
        enabled: true,
        displayName: "Claude 2",
        config: { homePath, binaryPath: "/opt/claude" },
      },
    });
    expect(actions.onOpenChange).not.toHaveBeenCalled();
    expect(actions.toast).not.toHaveBeenCalled();

    await click("Back");
    await click("Next");
    expect(input("#add-provider-instance-id").value).toBe("claude_work");
    expect(input("#add-provider-claudeAgent-homePath").value).toBe(homePath);
  });

  it("awaits an atomic create before closing and retains prepared ACP metadata", async () => {
    setup();
    const mutation = deferred<{ readonly _tag: "Success"; readonly value: unknown }>();
    settingsHooks.mutate.mockReturnValueOnce(mutation.promise);
    await using _screen = await render(dialog());
    await click("Use Kilo Code");

    expect(document.body.textContent).toContain("Version 4.2.0");
    await click("Add provider");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "acpRegistry_kilo_code",
      instance: {
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        displayName: "Kilo Code",
        config: {
          agentId: "kilo",
          distribution: "auto",
          registryIconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/kilo.svg",
        },
      },
    });
    expect(signInStep()).toBeNull();

    await act(async () => mutation.resolve({ _tag: "Success", value: {} }));
    expect(actions.onOpenChange).not.toHaveBeenCalled();
    expect(signInStep()?.textContent).toContain("remote-device/acpRegistry_kilo_code");
    expect(settingsHooks.mutate).toHaveBeenCalledTimes(1);
    await click("Finish sign-in");
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("creates a local command in the selected environment without a sign-in step", async () => {
    setup();
    await using _screen = await render(dialog());
    await click("Use local command");
    await type("#add-provider-label", "Deepseek Harness");
    await click("Add provider");
    expect(document.body.textContent).toContain("Enter the command that starts the agent.");
    expect(settingsHooks.mutate).not.toHaveBeenCalled();

    await type("#add-provider-command-commandPath", "dsh");
    const commandArgs = ["--profile", "acp", " literal $(value) ; ", ""];
    for (const [index, argument] of commandArgs.entries()) {
      await click("Add argument");
      if (argument) await type(`input[aria-label="Argument ${index + 1}"]`, argument);
    }
    await click("Advanced");
    await click("Add variable");
    await type('input[aria-label="Environment variable name 1"]', "DSH_PROFILE");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Mark environment variable DSH_PROFILE as sensitive"]',
        )!
        .click(),
    );
    await type('input[aria-label="Environment variable value 1"]', "work");
    await click("Add provider");

    expect(settingsHooks.useMutation).toHaveBeenCalledWith(remoteEnvironmentId);
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "acpRegistry_deepseek_harness",
      instance: {
        driver: "acpRegistry",
        enabled: true,
        displayName: "Deepseek Harness",
        config: { source: "local", commandPath: "dsh", commandArgs },
        environment: [
          expect.objectContaining({ name: "DSH_PROFILE", value: "work", sensitive: false }),
        ],
      },
    });
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
    expect(actions.toast).toHaveBeenCalledWith({
      type: "success",
      title: "Deepseek Harness added",
    });
    expect(signInStep()).toBeNull();
  });
});
