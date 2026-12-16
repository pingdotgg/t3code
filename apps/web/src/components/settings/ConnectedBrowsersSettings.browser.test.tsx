import {
  AuthBrowserBridgeConnectScope,
  EnvironmentId,
  type PreviewListBackendsResult,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

import { ConnectedBrowsersSettings } from "./ConnectedBrowsersSettings";

const environmentId = EnvironmentId.make("environment-1");

const state = vi.hoisted(() => ({
  backends: null as PreviewListBackendsResult | null,
  defaultBackendId: null as string | null,
  externalChromiumCdpEndpoint: null as string | null,
  permitted: true,
  probeAtom: {},
  updateSettings: vi.fn(),
  refresh: vi.fn(),
  createPairingCredential: vi.fn(),
  probeChromiumCdp: vi.fn(),
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    environment: { environmentId: "environment-1" },
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: (() => "environment-1") as never,
}));
vi.mock(import("~/state/preview"), async (original) => ({
  ...(await original()),
  previewEnvironment: {
    listBackends: () => null,
    probeChromiumCdp: state.probeAtom,
  } as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: state.backends,
    error: null,
    isPending: false,
    refresh: state.refresh,
  })) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: ((
    selector: (settings: {
      defaultBrowserBackendId: string | null;
      externalChromiumCdpEndpoint: string | null;
    }) => unknown,
  ) =>
    selector({
      defaultBrowserBackendId: state.defaultBackendId,
      externalChromiumCdpEndpoint: state.externalChromiumCdpEndpoint,
    })) as never,
  useUpdateScopedSettings: (() => state.updateSettings) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => state.permitted) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((atom: unknown) =>
    atom === state.probeAtom ? state.probeChromiumCdp : state.createPairingCredential) as never,
}));
vi.mock(import("~/state/auth"), async (original) => ({
  ...(await original()),
  authEnvironment: { createPairingCredential: {} } as never,
}));
vi.mock(import("./settingsLayout"), (() => ({
  SettingsRow: ({
    title,
    description,
    control,
    children,
  }: {
    readonly title: string;
    readonly description?: string;
    readonly control?: unknown;
    readonly children?: unknown;
  }) => (
    <section>
      <h3>{title}</h3>
      {description ? <p>{description}</p> : null}
      {control as never}
      {children as never}
    </section>
  ),
  SettingResetButton: ({ onClick }: { readonly onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      Reset
    </button>
  ),
})) as never);
vi.mock(import("./settingsSearch"), async (original) => ({
  ...(await original()),
  useSearchableSetting: (() => (id: string) => ({ id, title: id })) as never,
}));

const backends = (): PreviewListBackendsResult => ({
  backends: [
    {
      id: "headless-chromium",
      kind: "headless",
      label: "Server Chromium",
      available: true,
      supportedOperations: ["open"],
      profiles: [],
    },
    {
      id: "extension-zen",
      kind: "extension",
      label: "Zen Browser",
      available: false,
      supportedOperations: ["open"],
      profiles: [{ id: "container-work", name: "Work" }],
    },
    {
      id: "cdp:chrome",
      kind: "external-cdp",
      label: "Google Chrome",
      available: true,
      supportedOperations: ["open"],
      profiles: [{ id: "cdp:chrome/default", name: "Google Chrome" }],
      endpoint: "http://127.0.0.1:9222",
    },
  ],
  defaultBackendId: null,
});

function setup() {
  vi.clearAllMocks();
  state.backends = backends();
  state.defaultBackendId = null;
  state.permitted = true;
  state.refresh.mockReset();
  state.updateSettings
    .mockReset()
    .mockImplementation((_patch: unknown, options?: { readonly onSaved?: () => void }) => {
      options?.onSaved?.();
    });
  state.createPairingCredential.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { credential: "ABCD-1234" },
  });
  state.externalChromiumCdpEndpoint = null;
  state.probeChromiumCdp.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { ok: true, label: "Google Chrome", endpoint: "http://127.0.0.1:9222" },
  });
  return {
    [Symbol.dispose]() {
      vi.clearAllMocks();
    },
  };
}

describe("ConnectedBrowsersSettings", () => {
  it("lists connected browsers with availability and containers", async () => {
    using _setup = setup();
    await using screen = await render(<ConnectedBrowsersSettings />);

    await expect.element(screen.getByText("Server Chromium")).toBeVisible();
    await expect.element(screen.getByText("Zen Browser")).toBeVisible();
    await expect.element(screen.getByText("Google Chrome")).toBeVisible();
    await expect.element(screen.getByText(/Work/)).toBeVisible();
    await expect.element(screen.getByText("Online").first()).toBeVisible();
    await expect.element(screen.getByText("Offline")).toBeVisible();
  });

  it("tests and saves a loopback Chromium CDP endpoint", async () => {
    using _setup = setup();
    await using screen = await render(<ConnectedBrowsersSettings />);

    const input = screen.getByLabelText("CDP endpoint");
    await userEvent.fill(input, "http://127.0.0.1:9222");
    await userEvent.click(screen.getByRole("button", { name: "Test connection" }));

    expect(state.probeChromiumCdp).toHaveBeenCalledWith({
      environmentId,
      input: { endpoint: "http://127.0.0.1:9222" },
    });
    await expect.element(screen.getByText("Connected · Google Chrome")).toBeVisible();
    // A successful probe may have just enabled remote debugging; refresh the backend list.
    expect(state.refresh).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(state.updateSettings).toHaveBeenCalledWith(
      {
        externalChromiumCdpEndpoint: "http://127.0.0.1:9222",
      },
      { onSaved: state.refresh },
    );
    expect(state.refresh).toHaveBeenCalledTimes(2);
    expect(state.refresh.mock.invocationCallOrder[1]!).toBeGreaterThan(
      state.updateSettings.mock.invocationCallOrder[0]!,
    );
  });

  it("refreshes the backend list after resetting the CDP endpoint", async () => {
    using _setup = setup();
    state.externalChromiumCdpEndpoint = "http://127.0.0.1:9222";
    await using screen = await render(<ConnectedBrowsersSettings />);

    await userEvent.click(screen.getByRole("button", { name: "Reset" }));

    expect(state.updateSettings).toHaveBeenCalledWith(
      { externalChromiumCdpEndpoint: null },
      { onSaved: state.refresh },
    );
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  it("shows the probe error for a non-loopback endpoint", async () => {
    using _setup = setup();
    state.probeChromiumCdp.mockResolvedValue({
      _tag: "Success",
      value: { ok: false, error: "The endpoint must be a loopback address." },
    });
    await using screen = await render(<ConnectedBrowsersSettings />);

    await userEvent.fill(screen.getByLabelText("CDP endpoint"), "http://192.168.1.5:9222");
    await userEvent.click(screen.getByRole("button", { name: "Test connection" }));

    await expect
      .element(screen.getByText("The endpoint must be a loopback address."))
      .toBeVisible();
  });

  it("switches the default web browser", async () => {
    using _setup = setup();
    await using _screen = await render(<ConnectedBrowsersSettings />);

    await userEvent.click(page.getByRole("combobox", { name: "Default web browser" }));
    await userEvent.click(page.getByRole("option", { name: "Zen Browser" }));

    expect(state.updateSettings).toHaveBeenCalledWith({ defaultBrowserBackendId: "extension-zen" });
  });

  it("disables pairing without access and extension scopes", async () => {
    using _setup = setup();
    state.permitted = false;
    await using screen = await render(<ConnectedBrowsersSettings />);

    await expect
      .element(screen.getByRole("button", { name: "Pair browser extension" }))
      .toBeDisabled();
    expect(screen.getByText(/Pairing needs permission/).query()).not.toBeNull();
  });

  it("mints a pairing code with only the browser bridge scope", async () => {
    using _setup = setup();
    await using screen = await render(<ConnectedBrowsersSettings />);

    await userEvent.click(screen.getByRole("button", { name: "Pair browser extension" }));

    expect(state.createPairingCredential).toHaveBeenCalledWith({
      environmentId,
      input: { scopes: [AuthBrowserBridgeConnectScope] },
    });
    await expect.element(screen.getByText("ABCD-1234")).toBeVisible();
  });
});
