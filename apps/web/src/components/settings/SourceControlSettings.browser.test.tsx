import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const scope = vi.hoisted(() => ({ environmentId: null as string | null }));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "environment", environmentIds: ["env-1"] },
    environment:
      scope.environmentId === null
        ? null
        : {
            environmentId: scope.environmentId,
            label: "Local",
            connection: { phase: "connected" },
            serverConfig: undefined,
          },
    connectedEnvironments: [],
    targets: [],
    target: null,
  })) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => vi.fn()) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  )) as never,
  SettingsSection: (({ children }: { children: ReactNode }) => <div>{children}</div>) as never,
}));
vi.mock(import("../../hooks/useLiveRefresh"), () => ({ useLiveRefresh: () => undefined }));
vi.mock(import("./ProjectDefaultsSettings"), () => ({ ProjectDefaultsSettings: () => <></> }));
vi.mock(import("./IssueTrackerSettings"), () => ({ IssueTrackerSettings: () => <></> }));
vi.mock(import("./SourceControlWritingSettings"), () => ({
  SourceControlWritingSettingsSection: () => <></>,
}));
vi.mock(import("./SlackSettingsSection"), () => ({
  SlackSettingsSection: ({ environmentId }: { environmentId: string }) => (
    <section aria-label="Slack">{environmentId}</section>
  ),
}));

import { SourceControlSettingsPanel } from "./SourceControlSettings";

describe("SourceControlSettingsPanel", () => {
  it("shows the Slack section for the connected environment", async () => {
    scope.environmentId = "env-1";
    await using screen = await render(<SourceControlSettingsPanel />);

    await expect.element(screen.getByRole("region", { name: "Slack" })).toHaveTextContent("env-1");
  });

  it("shows no Slack section without a connected environment", async () => {
    scope.environmentId = null;
    await using screen = await render(<SourceControlSettingsPanel />);

    await expect
      .element(screen.getByText("Connect an environment to inspect", { exact: false }))
      .toBeVisible();
    expect(screen.getByRole("region", { name: "Slack" }).query()).toBeNull();
  });
});
