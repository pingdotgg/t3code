import { RegistryContext } from "@effect/atom-react";
import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { EnvironmentId, TeamId, TeamViewId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { TeamUsageModeGate } from "./TeamUsageModeGate";
import { closeTeamJoinDialog, openTeamJoinDialog } from "./teamJoinDialogState";
import "~/index.css";

let settings = { ...DEFAULT_CLIENT_SETTINGS };
let catalogReady = true;
let teamStates = new Map<EnvironmentId, TeamEnvironmentState>();
let environments: Array<{
  environmentId: EnvironmentId;
  connection: { phase: "connected" | "connecting" };
}> = [];
const save = vi.fn(async (patch) => {
  settings = { ...settings, ...patch };
});
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: () => settings,
  useClientSettingsHydrated: () => true,
  updateClientSettings: (patch: unknown) => save(patch),
}));
vi.mock("~/state/team", () => ({ useTeamStatesByEnvironment: () => teamStates }));
vi.mock("./TeamWorkspaceBar", () => ({
  useWorkspaceTeams: () =>
    [...teamStates.values()].flatMap((state) => (state.team ? [state.team] : [])),
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments, isReady: catalogReady }),
}));
vi.mock("./TeamsSettings", () => ({
  TeamsSettings: (props: {
    onInitializingChange?: (initializing: boolean) => void;
    onInitialized?: () => void;
  }) => (
    <div>
      <span>Create form</span>
      <button data-testid="begin-create" onClick={() => props.onInitializingChange?.(true)}>
        Begin create
      </button>
      <button
        data-testid="finish-create"
        onClick={() => {
          props.onInitializingChange?.(false);
          props.onInitialized?.();
        }}
      >
        Finish create
      </button>
    </div>
  ),
}));
vi.mock("../settings/AddEnvironmentDialog", () => ({ AddEnvironmentDialog: () => null }));
vi.mock("./TeamJoinForm", () => ({
  TeamJoinForm: (props: {
    initialServerUrl: string;
    initialToken: string;
    initialPseudo: string | null;
    onSubmittingChange?: (submitting: boolean) => void;
    onJoined: () => void;
  }) => (
    <div>
      <span data-testid="invite">
        {props.initialServerUrl} {props.initialToken} {props.initialPseudo}
      </span>
      <button data-testid="begin-join" onClick={() => props.onSubmittingChange?.(true)}>
        Begin join
      </button>
      <button
        data-testid="finish-join"
        onClick={() => {
          props.onSubmittingChange?.(false);
          props.onJoined();
        }}
      >
        Finish join
      </button>
    </div>
  ),
}));
const fixture = (requireConnectedEnvironment = false) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <TeamUsageModeGate requireConnectedEnvironment={requireConnectedEnvironment} />
  </RegistryContext.Provider>
);
function resetSettings() {
  settings = { ...DEFAULT_CLIENT_SETTINGS };
  save.mockClear();
  teamStates = new Map();
  environments = [];
  catalogReady = true;
  closeTeamJoinDialog();
  return { [Symbol.dispose]: () => closeTeamJoinDialog() };
}
describe("TeamUsageModeGate", () => {
  it("waits for authentication on a hosted static app, then requires the usage choice", async () => {
    using _settings = resetSettings();
    await using screen = await render(fixture(true));
    expect(page.getByTestId("team-usage-mode-gate").query()).toBeNull();
    environments = [
      { environmentId: EnvironmentId.make("remote"), connection: { phase: "connected" } },
    ];
    await screen.rerender(fixture(true));
    await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();
  });

  it("waits for saved company connections and their initial team snapshot on cold reload", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    const env = EnvironmentId.make("saved-team");
    catalogReady = false;
    await using screen = await render(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    catalogReady = true;
    environments = [{ environmentId: env, connection: { phase: "connecting" } }];
    await screen.rerender(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    environments = [{ environmentId: env, connection: { phase: "connected" } }];
    await screen.rerender(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    teamStates = new Map([[env, EMPTY_TEAM_ENVIRONMENT_STATE]]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
  });

  it("requires an explicit fork choice even after upstream onboarding", async () => {
    using _settings = resetSettings();
    settings.onboardingCompletedAt = "2026-01-01T00:00:00.000Z";
    await using screen = await render(fixture());
    await expect.element(page.getByTestId("team-usage-mode-gate")).toBeVisible();
    await page.getByTestId("team-usage-personal").click();
    expect(save).toHaveBeenCalledWith({
      personalWorkspaceEnabled: true,
      usageModeConfiguredAt: expect.any(String),
    });
    await screen.rerender(fixture());
    expect(page.getByTestId("team-usage-mode-gate").query()).toBeNull();
  });
  it("forces company Join/Create with the pending invite and a reversible escape", async () => {
    using _settings = resetSettings();
    openTeamJoinDialog({
      serverUrl: "https://company.example",
      token: "invite",
      prefilledPseudo: "alice",
    });
    await using screen = await render(fixture());
    await page.getByTestId("team-usage-company").click();
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await expect
      .element(page.getByTestId("invite"))
      .toHaveTextContent("https://company.example invite alice");
    await page.getByRole("tab", { name: "Create a new team" }).click();
    await expect.element(page.getByText("Create form")).toBeVisible();
    await page.getByTestId("team-enable-personal").click();
    expect(settings.personalWorkspaceEnabled).toBe(true);
  });
  it("waits through a team reconnect but gates again after the team is removed", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    const env = EnvironmentId.make("hub");
    environments = [{ environmentId: env, connection: { phase: "connected" } }];
    teamStates = new Map([
      [
        env,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: {
            id: TeamId.make("acme"),
            name: "Acme",
            defaultViewId: TeamViewId.make("default"),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      ],
    ]);
    await using screen = await render(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    environments = [{ environmentId: env, connection: { phase: "connecting" } }];
    teamStates = new Map();
    await screen.rerender(fixture());
    expect(page.getByTestId("team-company-gate").query()).toBeNull();
    environments = [{ environmentId: env, connection: { phase: "connected" } }];
    teamStates = new Map([[env, EMPTY_TEAM_ENVIRONMENT_STATE]]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    environments = [{ environmentId: env, connection: { phase: "connecting" } }];
    teamStates = new Map();
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
  });
  it("retains the submitting join form until its completion callback runs after team hydration", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    await using screen = await render(fixture());
    await page.getByTestId("begin-join").click();
    const env = EnvironmentId.make("hub");
    teamStates = new Map([
      [
        env,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: {
            id: TeamId.make("acme"),
            name: "Acme",
            defaultViewId: TeamViewId.make("default"),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      ],
    ]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await page.getByTestId("finish-join").click();
    await expect.element(page.getByTestId("team-company-gate")).not.toBeInTheDocument();
  });
  it("retains company creation until initialization completes and leaves the hosted gate", async () => {
    using _settings = resetSettings();
    settings = {
      ...settings,
      personalWorkspaceEnabled: false,
      usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    };
    await using screen = await render(fixture());
    await page.getByRole("tab", { name: "Create a new team" }).click();
    await page.getByTestId("begin-create").click();
    const env = EnvironmentId.make("hub");
    teamStates = new Map([
      [
        env,
        {
          ...EMPTY_TEAM_ENVIRONMENT_STATE,
          team: {
            id: TeamId.make("acme"),
            name: "Acme",
            defaultViewId: TeamViewId.make("default"),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      ],
    ]);
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-company-gate")).toBeVisible();
    await page.getByTestId("finish-create").click();
    await expect.element(page.getByTestId("team-company-gate")).not.toBeInTheDocument();
  });
});

vi.mock("./useDirectTeamWeb", () => ({ useDirectTeamWeb: () => false }));
