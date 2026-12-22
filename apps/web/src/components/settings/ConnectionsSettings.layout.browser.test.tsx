import { createContext, useContext, useState, type ReactNode } from "react";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type DesktopBridge,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import type { EnvironmentPresentation } from "../../state/environments";
import type { SettingsScopeSearch } from "./settingsScope";

const primaryId = EnvironmentId.make("gmac");
const remoteId = EnvironmentId.make("remote");
const disabledId = EnvironmentId.make("offline");

function makeMockEnvironment(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly primary?: boolean;
  readonly enabled?: boolean;
  readonly connected?: boolean;
  readonly sshBridge?: boolean;
}): EnvironmentPresentation {
  return {
    environmentId: input.environmentId,
    label: input.label,
    displayUrl: null,
    pinned: false,
    entry: {
      enabled: input.enabled ?? true,
      target: input.primary
        ? { _tag: "PrimaryConnectionTarget" }
        : { _tag: "DirectConnectionTarget", httpBaseUrl: `https://${input.environmentId}.test` },
    },
    connection: { phase: input.connected === false ? "disconnected" : "connected" },
    serverConfig:
      input.connected === false
        ? null
        : {
            environment: {
              platform: { machine: "laptop" },
              capabilities: { peerLinks: true, sshBridge: input.sshBridge ?? false },
            },
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
            },
          },
  } as unknown as EnvironmentPresentation;
}

const mockEnvironment = makeMockEnvironment({
  environmentId: primaryId,
  label: "Gmac",
  primary: true,
});

interface TestConnectionsContextValue {
  readonly environments: readonly EnvironmentPresentation[];
  readonly peerLinkHosts: readonly EnvironmentPresentation[];
  readonly search: SettingsScopeSearch;
  readonly selectScope: (next: SettingsScopeSearch) => void;
}

const defaultTestContext: TestConnectionsContextValue = {
  environments: [mockEnvironment],
  peerLinkHosts: [],
  search: {},
  selectScope: () => undefined,
};

const TestConnectionsContext = createContext<TestConnectionsContextValue>(defaultTestContext);

function useTestScopeValue() {
  const { environments, search, selectScope } = useContext(TestConnectionsContext);
  return {
    search,
    selectScope,
    groups: [],
    singleEnvironment: true,
    scope: search.machine
      ? { kind: "environment", environmentId: search.machine, environmentIds: [search.machine] }
      : { kind: "environment", environmentId: primaryId, environmentIds: [primaryId] },
    connectedEnvironments: environments,
    environments,
    targets: [],
  } as never;
}

vi.mock(import("./SettingsScopeContext"), () => ({
  useSettingsScope: () => useTestScopeValue(),
  useOptionalSettingsScope: () => useTestScopeValue(),
  SettingsScopeProvider: (() => null) as never,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: useContext(TestConnectionsContext).environments,
  })) as never,
  usePrimaryEnvironmentId: () => primaryId,
  usePrimaryEnvironment: () =>
    useContext(TestConnectionsContext).environments.find(
      (environment) => environment.environmentId === primaryId,
    ) ?? null,
  useEnvironment: (environmentId: EnvironmentId | null) =>
    useContext(TestConnectionsContext).environments.find(
      (environment) => environment.environmentId === environmentId,
    ) ?? null,
}));

vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  usePeerLinkHosts: () => [...useContext(TestConnectionsContext).peerLinkHosts],
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (environmentId: EnvironmentId | null) => environmentId !== null,
}));

vi.mock(import("./EnvironmentsMap"), () => ({
  EnvironmentsMap: () => <div data-testid="environments-map" />,
}));

vi.mock(import("./AddEnvironmentDialog"), () => ({
  AddEnvironmentDialog: (() => null) as never,
}));

vi.mock(import("./LoadBalancingSettings"), () => ({
  LoadBalancingSettings: () => null,
}));

vi.mock(import("./PullRequestRoutingSettings"), () => ({
  PullRequestRoutingSettings: () => null,
}));

vi.mock(import("./SavedEnvironmentRows"), () => ({
  CloudLinkRow: () => null,
  CloudRemoteEnvironmentRows: () => null,
  LocalEnvironmentMcpUrlRow: () => null,
  SavedBackendListRow: (() => null) as never,
}));

import { ConnectionsSettings } from "./ConnectionsSettings";
import { SettingsScopeSentence } from "./SettingsScopeSentence";

function ConnectionsHarness({
  environments,
  peerLinkHosts,
  children,
}: {
  readonly environments: readonly EnvironmentPresentation[];
  readonly peerLinkHosts: readonly EnvironmentPresentation[];
  readonly children: ReactNode;
}) {
  const [search, selectScope] = useState<SettingsScopeSearch>({});
  return (
    <TestConnectionsContext value={{ environments, peerLinkHosts, search, selectScope }}>
      {children}
    </TestConnectionsContext>
  );
}

function withDesktopBridge(bridge: DesktopBridge | undefined): Disposable {
  const previous = window.desktopBridge;
  if (bridge === undefined) {
    delete window.desktopBridge;
  } else {
    window.desktopBridge = bridge;
  }
  return {
    [Symbol.dispose]() {
      if (previous === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previous;
      }
    },
  };
}

it("renders Local environment under This app above Environments on desktop without a linked-environments toggle", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  using _bridge = withDesktopBridge({
    getLocalEnvironmentEnabled: () => true,
    setLocalEnvironmentEnabled: async () => undefined,
  } as unknown as DesktopBridge);

  await using screen = await render(<ConnectionsSettings view="environments" />, {
    router: "/settings/connections",
  });

  const thisAppSection = document.getElementById("this-app");
  const environmentsSection = document.getElementById("remote-environments");
  const localRow = document.getElementById("local-environment");

  expect(thisAppSection).not.toBeNull();
  expect(environmentsSection).not.toBeNull();
  expect(localRow).not.toBeNull();
  expect(document.getElementById("linked-environments-beta")).toBeNull();
  expect(document.getElementById("linked-environment-settings")).toBeNull();

  const group = thisAppSection!.querySelector('[data-slot="settings-group"]');
  expect(group).not.toBeNull();
  expect(localRow!.parentElement).toBe(group);
  expect(
    thisAppSection!.compareDocumentPosition(environmentsSection!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);

  await expect.element(screen.getByRole("heading", { name: "This app" })).toBeVisible();
  await expect.element(screen.getByRole("switch", { name: "Local environment" })).toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Enable linked environments" }))
    .not.toBeInTheDocument();
});

it("omits This app and any empty linking section when desktop local toggle is unavailable", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  using _bridge = withDesktopBridge(undefined);

  await using screen = await render(<ConnectionsSettings view="environments" />, {
    router: "/settings/connections",
  });

  const environmentsSection = document.getElementById("remote-environments");

  expect(document.getElementById("this-app")).toBeNull();
  expect(document.getElementById("local-environment")).toBeNull();
  expect(document.getElementById("linked-environment-settings")).toBeNull();
  expect(document.getElementById("linked-environments-beta")).toBeNull();
  expect(environmentsSection).not.toBeNull();

  await expect.element(screen.getByRole("heading", { name: "Environments" })).toBeVisible();
});

it("filters linked environments and hosted SSH sections to the environment selected in the header", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  using _bridge = withDesktopBridge(undefined);
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  const gmac = makeMockEnvironment({
    environmentId: primaryId,
    label: "Gmac",
    primary: true,
    sshBridge: true,
  });
  const remote = makeMockEnvironment({
    environmentId: remoteId,
    label: "Remote",
    sshBridge: true,
  });
  const disabled = makeMockEnvironment({
    environmentId: disabledId,
    label: "Offline",
    enabled: false,
    connected: false,
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <ConnectionsHarness environments={[gmac, remote, disabled]} peerLinkHosts={[gmac, remote]}>
        <SettingsScopeSentence pathname="/settings/connections" />
        <ConnectionsSettings view="environments" />
      </ConnectionsHarness>
    </AppAtomRegistryProvider>,
    { router: "/settings/connections" },
  );

  // In map view, hosted SSH is already scoped to the selected environment.
  await expect.element(screen.getByTestId("environments-map")).toBeInTheDocument();
  await expect
    .element(screen.getByRole("heading", { name: "Hosted SSH environments on Gmac" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Hosted SSH environments on Remote" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "List", exact: true }).click();

  await expect
    .element(screen.getByRole("button", { name: "Environment scope: Gmac" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Linked environments · Gmac" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Hosted SSH environments on Gmac" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Linked environments · Remote" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("heading", { name: "Hosted SSH environments on Remote" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Environment scope: Gmac" }).click();
  await expect
    .element(page.getByRole("menuitemradio", { name: /Offline/ }))
    .not.toBeInTheDocument();
  await page.getByRole("menuitemradio", { name: /Remote/ }).click();

  await expect
    .element(screen.getByRole("button", { name: "Environment scope: Remote" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Linked environments · Remote" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Hosted SSH environments on Remote" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Linked environments · Gmac" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("heading", { name: "Hosted SSH environments on Gmac" }))
    .not.toBeInTheDocument();
});
