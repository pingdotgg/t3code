import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ProviderInstallState,
  type ServerProvider,
} from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";

const setup = vi.hoisted(() => ({
  auth: null as ProviderAuthState | null,
  installation: null as ProviderInstallState | null,
  authState: vi.fn(() => "auth"),
  installState: vi.fn(() => "installation"),
  startAuth: vi.fn(),
  completeAuth: vi.fn(),
  respondAuth: vi.fn(),
  cancelAuth: vi.fn(),
  logoutAuth: vi.fn(),
  startInstall: vi.fn(),
  cancelInstall: vi.fn(),
  removeInstall: vi.fn(),
  confirm: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: setup.authState as never,
      providerInstallState: setup.installState as never,
      startProviderAuth: setup.startAuth as never,
      completeProviderAuth: setup.completeAuth as never,
      respondProviderAuth: setup.respondAuth as never,
      cancelProviderAuth: setup.cancelAuth as never,
      logoutProviderAuth: setup.logoutAuth as never,
      startProviderInstall: setup.startInstall as never,
      cancelProviderInstall: setup.cancelInstall as never,
      removeProviderInstallation: setup.removeInstall as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
const queryListeners = vi.hoisted(() => new Set<() => void>());
vi.mock(import("../../state/query"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    queryListeners.add(listener);
    return () => queryListeners.delete(listener);
  };
  return {
    ...(await original()),
    useEnvironmentQuery: ((atom: string) => ({
      data: useSyncExternalStore(subscribe, () =>
        atom === "auth" ? setup.auth : setup.installation,
      ),
      error: null,
      isPending: false,
      refresh: vi.fn(),
    })) as never,
  };
});
const publish = () =>
  act(async () => {
    for (const listener of queryListeners) listener();
  });
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () =>
    ({
      dialogs: { confirm: setup.confirm },
      shell: { openExternal: setup.openExternal },
    }) as never,
}));

import { ProviderSetupSection } from "./ProviderSetupSection";

const environmentId = EnvironmentId.make("remote-google");
const instanceId = ProviderInstanceId.make("antigravity_work");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("antigravity"),
  installed: true,
  enabled: true,
  version: "test-version",
  status: "error",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-09-02T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: true, canInstall: true },
};

function authState(patch: Partial<ProviderAuthState> = {}): ProviderAuthState {
  return {
    instanceId,
    phase: "waiting",
    flowId: "flow-1",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-only",
    expiresAt: "2026-09-02T00:05:00.000Z",
    message: null,
    ...patch,
  };
}

interface SectionOptions {
  readOnly?: boolean;
  provider?: ServerProvider;
  enabled?: boolean;
  binaryPath?: string;
}

function section(options: SectionOptions = {}) {
  return (
    <ProviderSetupSection
      environmentId={environmentId}
      environmentLabel="Remote Google device"
      instanceId={instanceId}
      provider={options.provider ?? provider}
      binaryPath={options.binaryPath}
      enabled={options.enabled ?? true}
      readOnly={options.readOnly ?? false}
      onEnable={vi.fn()}
      displayName="Antigravity"
      managedRuntime
    />
  );
}

async function renderSetup(options: SectionOptions = {}) {
  const screen = await render(section(options));
  const { container } = screen;
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find(
      (element) =>
        element.textContent?.trim() === label || element.getAttribute("aria-label") === label,
    ) ?? null;
  return Object.assign(screen, {
    button,
    async click(label: string) {
      const target = button(label);
      expect(target, `button ${label}`).not.toBeNull();
      expect(target!.disabled, `${label} disabled`).toBe(false);
      await act(async () => target!.click());
    },
    occurrences: (text: string) => (container.textContent ?? "").split(text).length - 1,
    callbackInput: () =>
      document.querySelector<HTMLInputElement>(`[id="provider-callback-${instanceId}"]`)!,
  });
}

function resetSetup() {
  vi.clearAllMocks();
  setup.auth = authState();
  setup.installation = {
    driver: ProviderDriverKind.make("antigravity"),
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
  };
  for (const command of [
    setup.startAuth,
    setup.completeAuth,
    setup.respondAuth,
    setup.cancelAuth,
    setup.logoutAuth,
    setup.startInstall,
    setup.cancelInstall,
    setup.removeInstall,
  ]) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  setup.confirm.mockReset().mockResolvedValue(false);
  setup.openExternal.mockReset().mockResolvedValue(undefined);
}

describe("Antigravity setup", () => {
  it("opens the sign-in dialog and waits for verified auth after submitting a callback", async () => {
    resetSetup();
    const callbackUrl = "http://127.0.0.1:5555/?state=test-only&code=test-only";
    await using screen = await renderSetup();

    expect(screen.callbackInput()).toBeNull();
    await screen.click("Continue sign-in");
    await expect.element(page.getByRole("dialog")).toBeVisible();

    await userEvent.fill(screen.callbackInput(), callbackUrl);
    await screen.click("Continue");

    expect(setup.completeAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, flowId: "flow-1", callbackUrl },
    });
    expect(screen.occurrences("Signed in.")).toBe(0);
    expect(screen.callbackInput().value).toBe("");

    setup.auth = authState({ phase: "verifying", authorizationUrl: null });
    await publish();
    expect(screen.occurrences("Signed in.")).toBe(0);
    setup.auth = authState({ phase: "succeeded", authorizationUrl: null });
    await screen.rerender(
      section({
        provider: { ...provider, status: "ready", auth: { status: "authenticated" } },
      }),
    );
    expect(screen.occurrences("Signed in.")).toBe(1);
    await expect.element(page.getByRole("button", { name: "Done" })).toBeVisible();
  });

  it("shows Open browser and Copy link alongside the code field for Antigravity code sign-in", async () => {
    resetSetup();
    const authorizationUrl = "https://accounts.google.com/o/oauth2/v2/auth?state=code-login";
    setup.auth = authState({
      authorizationUrl,
      message: "Open the Google sign-in link, then paste the code from the Antigravity page here.",
      interaction: {
        type: "credentials",
        id: "flow-1",
        fields: [{ name: "code", label: "Code from the Antigravity page", secret: false }],
      },
    });
    await using screen = await renderSetup();

    await screen.click("Continue sign-in");
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await expect.element(page.getByText(setup.auth.message!)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Open browser" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy sign-in link" })).toBeVisible();

    await screen.click("Open browser");
    expect(setup.openExternal).toHaveBeenCalledWith(authorizationUrl);

    const codeInput = page.getByLabelText("Code from the Antigravity page");
    await userEvent.fill(codeInput, "4/test-auth-code");
    await screen.click("Connect");

    expect(setup.respondAuth).toHaveBeenCalledWith({
      environmentId,
      input: {
        instanceId,
        flowId: "flow-1",
        interactionId: "flow-1",
        response: { type: "credentials", values: { code: "4/test-auth-code" } },
      },
    });
  });

  it("renders structured full-width installation progress across download, extract, and verify phases", async () => {
    resetSetup();
    setup.auth = authState({ phase: "idle", flowId: null, authorizationUrl: null });
    setup.installation = {
      driver: ProviderDriverKind.make("antigravity"),
      operationId: "install-1",
      phase: "downloading",
      downloadedBytes: 50_000_000,
      totalBytes: 100_000_000,
      version: "2026-12-01",
      installedVersion: null,
      canRemove: false,
      message: null,
    };
    await using screen = await renderSetup({
      provider: { ...provider, installed: false },
    });

    await expect.element(page.getByText("Downloading Antigravity")).toBeVisible();
    await expect.element(page.getByText("50.0 / 100.0 MB")).toBeVisible();
    await expect.element(page.getByText("50%")).toBeVisible();
    const meter = page.getByRole("progressbar", { name: "Antigravity download" });
    await expect.element(meter).toHaveAttribute("aria-valuenow", "50000000");
    await expect.element(meter).toHaveAttribute("aria-valuemax", "100000000");

    setup.installation = { ...setup.installation, phase: "extracting" };
    await publish();
    await expect.element(page.getByText("Extracting Antigravity")).toBeVisible();
    await expect.element(page.getByText("Step 2 of 3")).toBeVisible();
    await expect.element(meter).toBeVisible();

    setup.installation = { ...setup.installation, phase: "verifying" };
    await publish();
    await expect.element(page.getByText("Verifying runtime")).toBeVisible();
    await expect.element(page.getByText("Step 3 of 3")).toBeVisible();

    await screen.click("Cancel installation");
    expect(setup.cancelInstall).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, operationId: "install-1" },
    });
  });
});
