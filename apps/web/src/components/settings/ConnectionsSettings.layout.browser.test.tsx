import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type DesktopBridge,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../state/environments";

const primaryId = EnvironmentId.make("gmac");

const mockEnvironment = {
  environmentId: primaryId,
  label: "Gmac",
  displayUrl: null,
  entry: {
    enabled: true,
    target: { _tag: "PrimaryConnectionTarget" },
  },
  connection: { phase: "connected" },
  serverConfig: {
    environment: {
      platform: { machine: "laptop" },
      capabilities: { peerLinks: true },
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
    },
  },
} as unknown as EnvironmentPresentation;

vi.mock(import("./SettingsScopeContext"), () => ({
  useSettingsScope: () =>
    ({
      search: {},
      selectScope: () => undefined,
      groups: [],
      singleEnvironment: true,
      scope: { kind: "environment", environmentIds: [primaryId] },
      connectedEnvironments: [mockEnvironment],
      environments: [mockEnvironment],
      targets: [],
    }) as never,
  useOptionalSettingsScope: () => null,
  SettingsScopeProvider: (() => null) as never,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: [mockEnvironment] })) as never,
  usePrimaryEnvironmentId: () => primaryId,
  usePrimaryEnvironment: () => mockEnvironment,
  useEnvironment: () => mockEnvironment,
}));

vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  usePeerLinkHosts: () => [],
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

vi.mock(import("../clerk/RemoveT3ConnectEnvironmentDialog"), () => ({
  RemoveT3ConnectEnvironmentDialog: (() => null) as never,
}));

import { ConnectionsSettings } from "./ConnectionsSettings";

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
