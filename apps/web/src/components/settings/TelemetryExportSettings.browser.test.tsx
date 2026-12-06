import { render } from "../../../test/render";
import { DEFAULT_SERVER_SETTINGS, type ServerObservability } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const { state, updateSettings, checkOtlpEndpoint, checkOtlpEndpointCommand } = vi.hoisted(() => ({
  state: {
    scopeKind: "environment" as "environment" | "all",
    connectedCount: 1,
    observability: {
      otlpTracesUrl: "",
      otlpMetricsUrl: "",
      otlpLogsUrl: "",
    } as typeof DEFAULT_SERVER_SETTINGS.observability,
    serverConfig: { environment: { capabilities: {} } } as {
      environment: { capabilities: { otlpEndpointCheck?: boolean } };
      observability?: ServerObservability;
    },
  },
  updateSettings: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  checkOtlpEndpoint: vi.fn(async (_request: unknown) => ({
    _tag: "Success" as const,
    value: { _tag: "Accepted" as const, latencyMs: 12 },
  })),
  checkOtlpEndpointCommand: { permissionAtom: () => null },
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => true) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) =>
    command === "updateSettings"
      ? updateSettings
      : command === checkOtlpEndpointCommand
        ? checkOtlpEndpoint
        : vi.fn()) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: "updateSettings",
      checkOtlpEndpoint: checkOtlpEndpointCommand,
    } as unknown as typeof actual.serverEnvironment,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: [] })) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const primary = {
      environmentId: "env",
      label: "MAC1",
      serverConfig: state.serverConfig,
    };
    const connectedEnvironments =
      state.connectedCount > 1
        ? [primary, { environmentId: "env-2", label: "MAC2", serverConfig: state.serverConfig }]
        : state.connectedCount === 1
          ? [primary]
          : [];
    return {
      scope: { kind: state.scopeKind },
      environment: connectedEnvironments[0] ?? null,
      connectedEnvironments,
      environments: connectedEnvironments,
      groups: [],
      search: {},
      selectScope: vi.fn(),
    };
  }) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: ((select: (settings: typeof state) => unknown) => select(state)) as never,
}));

import { StatBlock } from "./DiagnosticsSettings";
import { TelemetryExportSettings } from "./TelemetryExportSettings";

function setup(scopeKind: "environment" | "all", connectedCount: number) {
  state.scopeKind = scopeKind;
  state.connectedCount = connectedCount;
}

it("names diagnostics stat details buttons in the selected language", async () => {
  setup("environment", 1);
  await using _screen = await render(
    <StatBlock label="Arbeitsspeicher" value="1 GB" tooltip="Gesamter Arbeitsspeicher" />,
    { locale: "de" },
  );

  await expect
    .element(page.getByRole("button", { name: /Arbeitsspeicher/ }))
    .toHaveAccessibleName("Details zu Arbeitsspeicher");
});

it("auto-resolves OpenTelemetry export when only one environment is connected", async () => {
  setup("all", 1);
  await using screen = await render(<TelemetryExportSettings />);

  await expect.element(screen.getByLabelText("Traces endpoint")).toBeVisible();
});

it("prompts to choose an environment when multiple environments are connected", async () => {
  setup("all", 2);
  await using screen = await render(<TelemetryExportSettings />);

  await expect
    .element(screen.getByText("Choose one environment to configure its telemetry exports."))
    .toBeVisible();
});
