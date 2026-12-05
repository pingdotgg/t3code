import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ProviderInstallState,
  type ServerProvider,
} from "@t3tools/contracts";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";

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
  openExternal: vi.fn(async () => undefined),
  connection: {
    target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
    httpBaseUrl: "https://remote.example",
  } as { target: { _tag: string; connectionId?: string }; httpBaseUrl: string } | null,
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
    ({ dialogs: { confirm: setup.confirm }, shell: { openExternal: setup.openExternal } }) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readPreparedConnection: (() => setup.connection) as never,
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
    />
  );
}

async function renderSetup(options: SectionOptions = {}) {
  const screen = await render(section(options));
  const { container } = screen;
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (element) => element.textContent === label || element.getAttribute("aria-label") === label,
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
      container.querySelector<HTMLInputElement>(`[id="provider-callback-${instanceId}"]`)!,
  });
}

function resetSetup() {
  vi.clearAllMocks();
  setup.openExternal.mockResolvedValue(undefined);
  setup.connection = {
    target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
    httpBaseUrl: "https://remote.example",
  };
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
    setup.cancelAuth,
    setup.logoutAuth,
    setup.startInstall,
    setup.cancelInstall,
    setup.removeInstall,
  ]) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  setup.confirm.mockReset().mockResolvedValue(false);
}

describe("Antigravity setup", () => {
  it("can start installation before the first install snapshot arrives", async () => {
    resetSetup();
    setup.auth = authState({ phase: "idle", flowId: null, authorizationUrl: null });
    const idleInstallation = setup.installation!;
    setup.installation = null;
    let resolveStart!: () => void;
    const command = new Promise<{ _tag: "Success"; value: undefined }>((resolve) => {
      resolveStart = () => resolve({ _tag: "Success", value: undefined });
    });
    setup.startInstall.mockReturnValueOnce(command);
    await using screen = await renderSetup({ provider: { ...provider, installed: false } });

    await screen.click("Install Antigravity");
    await expect
      .element(screen.getByRole("status").filter({ hasText: "Starting installation." }))
      .toBeVisible();

    setup.installation = {
      ...idleInstallation,
      operationId: "install-1",
      phase: "downloading",
      downloadedBytes: 1_000_000,
      totalBytes: 2_000_000,
    };
    await publish();
    await expect
      .element(screen.getByRole("button", { name: "Cancel installation" }))
      .toBeDisabled();
    await act(async () => resolveStart());
    await expect.element(screen.getByRole("button", { name: "Cancel installation" })).toBeEnabled();
    await expect
      .element(screen.getByRole("status").filter({ hasText: "Downloading 1.0 MB of 2.0 MB." }))
      .toBeVisible();
  });

  it("waits for verified auth after submitting a callback to the selected environment", async () => {
    resetSetup();
    const callbackUrl = "http://127.0.0.1:5555/?state=test-only&code=test-only";
    await using screen = await renderSetup();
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
  });

  it("does not send a callback left over from a replaced sign-in flow", async () => {
    resetSetup();
    const interaction = {
      type: "browser" as const,
      id: "same-interaction",
      url: "https://example.com/login",
      requiresConsent: false,
      acceptsCallback: true,
    };
    setup.auth = authState({ interaction });
    await using screen = await renderSetup();
    await userEvent.fill(
      screen.callbackInput(),
      "http://127.0.0.1:5555/?state=old-flow&code=test-only",
    );
    setup.auth = authState({ flowId: "flow-2", interaction });
    await publish();
    expect(screen.callbackInput().value).toBe("");
    await act(async () => screen.callbackInput().form!.requestSubmit());

    expect(setup.completeAuth).not.toHaveBeenCalled();
    expect(setup.authState).toHaveBeenLastCalledWith({ environmentId, input: { instanceId } });
  });

  it("automatically sends a desktop callback only to the flow that opened the browser", async () => {
    resetSetup();
    const authorizationUrl = setup.auth!.authorizationUrl!;
    const callbackUrl = "http://127.0.0.1:5555/?state=test-only&code=test-only";
    const oldCallback = Promise.withResolvers<string>();
    const receiveProviderAuthCallback = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(oldCallback.promise)
      .mockResolvedValueOnce(callbackUrl);
    const cancelProviderAuthCallback = vi.fn(async () => undefined);
    using _bridge = stubGlobal("desktopBridge", {
      receiveProviderAuthCallback,
      cancelProviderAuthCallback,
      getLocalEnvironmentBootstraps: () => [],
    });
    await using screen = await renderSetup();

    await screen.click("Open browser");
    setup.auth = authState({ flowId: "flow-2" });
    await publish();
    await act(async () => oldCallback.resolve(callbackUrl));
    expect(cancelProviderAuthCallback).toHaveBeenCalledWith(authorizationUrl);
    expect(setup.completeAuth).not.toHaveBeenCalled();

    await screen.click("Open browser");
    expect(setup.completeAuth).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { instanceId, flowId: "flow-2", callbackUrl },
    });
    expect(screen.occurrences("Signed in.")).toBe(0);
  });

  it("retains a desktop callback while an in-flight manual callback fails and skips it when manual succeeds", async () => {
    resetSetup();
    const desktopCallback = Promise.withResolvers<string>();
    const manualAttempt = Promise.withResolvers<void>();
    const manualUrl = "http://127.0.0.1:5555/?state=wrong&code=bad";
    const validUrl = "http://127.0.0.1:5555/?state=test-only&code=good";
    const receiveProviderAuthCallback = vi.fn(() => desktopCallback.promise);
    const cancelProviderAuthCallback = vi.fn(async () => undefined);
    setup.completeAuth.mockImplementationOnce(async () => {
      await manualAttempt.promise;
      throw new Error("invalid callback");
    });
    using _bridge = stubGlobal("desktopBridge", {
      receiveProviderAuthCallback,
      cancelProviderAuthCallback,
      getLocalEnvironmentBootstraps: () => [],
    });
    await using screen = await renderSetup();

    await screen.click("Open browser");
    await userEvent.fill(screen.callbackInput(), manualUrl);
    await screen.click("Continue");
    await act(async () => desktopCallback.resolve(validUrl));
    expect(setup.completeAuth).toHaveBeenCalledTimes(1);

    await act(async () => manualAttempt.resolve());
    await expect.poll(() => setup.completeAuth.mock.calls.length).toBe(2);
    expect(setup.completeAuth).toHaveBeenNthCalledWith(2, {
      environmentId,
      input: { instanceId, flowId: "flow-1", callbackUrl: validUrl },
    });

    // When a manual submission succeeds while the desktop listener is waiting, do not resubmit.
    const secondDesktopCallback = Promise.withResolvers<string>();
    const secondManualAttempt = Promise.withResolvers<void>();
    receiveProviderAuthCallback.mockReturnValueOnce(secondDesktopCallback.promise);
    setup.completeAuth.mockImplementationOnce(async () => {
      await secondManualAttempt.promise;
      return { _tag: "Success", value: undefined };
    });

    await screen.click("Open browser");
    await userEvent.fill(screen.callbackInput(), validUrl);
    await screen.click("Continue");
    await act(async () => secondDesktopCallback.resolve(validUrl));
    await act(async () => secondManualAttempt.resolve());
    expect(setup.completeAuth).toHaveBeenCalledTimes(3);
    expect(cancelProviderAuthCallback).toHaveBeenCalledWith(setup.auth!.authorizationUrl);
  });

  it("uses the desktop callback listener for SSH environments with a loopback tunnel URL", async () => {
    resetSetup();
    setup.connection = {
      target: { _tag: "SshConnectionTarget" },
      httpBaseUrl: "http://127.0.0.1:41234",
    };
    const callbackUrl = "http://127.0.0.1:5555/?state=test-only&code=test-only";
    const receiveProviderAuthCallback = vi.fn(async () => callbackUrl);
    using _bridge = stubGlobal("desktopBridge", {
      receiveProviderAuthCallback,
      cancelProviderAuthCallback: vi.fn(async () => undefined),
      getLocalEnvironmentBootstraps: () => [],
    });
    await using screen = await renderSetup();

    await screen.click("Open browser");
    expect(receiveProviderAuthCallback).toHaveBeenCalledExactlyOnceWith(
      setup.auth!.authorizationUrl,
    );
    expect(setup.openExternal).not.toHaveBeenCalled();
    expect(setup.completeAuth).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { instanceId, flowId: "flow-1", callbackUrl },
    });
  });

  it.each([
    [
      "local loopback environment",
      { target: { _tag: "PrimaryConnectionTarget" }, httpBaseUrl: "http://127.0.0.1:3773" },
    ],
    [
      "local 127.0.0.2 loopback environment",
      { target: { _tag: "PrimaryConnectionTarget" }, httpBaseUrl: "http://127.0.0.2:3773" },
    ],
    ["unknown environment connection", null],
  ] as const)(
    "opens the browser directly instead of binding a desktop listener for a %s",
    async (_label, connection) => {
      resetSetup();
      setup.connection = connection;
      const receiveProviderAuthCallback = vi.fn(async () => "http://127.0.0.1:5555/?code=unused");
      using _bridge = stubGlobal("desktopBridge", {
        receiveProviderAuthCallback,
        cancelProviderAuthCallback: vi.fn(async () => undefined),
        getLocalEnvironmentBootstraps: () => [],
      });
      await using screen = await renderSetup();

      await screen.click("Open browser");
      expect(receiveProviderAuthCallback).not.toHaveBeenCalled();
      expect(setup.openExternal).toHaveBeenCalledExactlyOnceWith(setup.auth!.authorizationUrl);
      expect(setup.completeAuth).not.toHaveBeenCalled();
    },
  );

  it("does not let a shared managed install hide an invalid custom binary path", async () => {
    resetSetup();
    setup.auth = authState({ phase: "idle", flowId: null, authorizationUrl: null });
    setup.installation = {
      ...setup.installation!,
      installedVersion: "test-version",
      canRemove: true,
    };
    await using screen = await renderSetup({
      provider: { ...provider, installed: false },
      binaryPath: "/missing/antigravity",
    });
    expect(screen.button("Sign in")?.disabled).toBe(true);
    expect(setup.startAuth).not.toHaveBeenCalled();
  });
});
