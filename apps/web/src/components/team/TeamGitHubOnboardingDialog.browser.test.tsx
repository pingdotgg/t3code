import { RegistryContext } from "@effect/atom-react";
import {
  EMPTY_TEAM_ENVIRONMENT_STATE,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import {
  ALL_TEAM_ROLES,
  EnvironmentId,
  TeamId,
  TeamMemberId,
  TeamEnvironmentRecordId,
  TeamViewId,
  ThreadId,
  type TeamPseudo,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { m } from "~/i18n/messages";
import { ComposerBannerStack } from "../chat/ComposerBannerStack";
import { TeamGitHubOnboardingDialog } from "./TeamGitHubOnboardingDialog";
import {
  closeTeamGitHubOnboarding,
  openTeamGitHubOnboarding,
  teamGitHubOnboardingAtom,
} from "./teamGitHubOnboardingState";
import { openTeamJoinDialog, closeTeamJoinDialog } from "./teamJoinDialogState";
import { resolveThreadTeamContext } from "./threadTeamContext";
import { teamMissingGitHubComposerBannerItem } from "./teamComposerBanner";
import "~/index.css";

const environmentId = EnvironmentId.make("hub");
const member = {
  id: TeamMemberId.make("alice"),
  teamId: TeamId.make("acme"),
  pseudo: "alice" as TeamPseudo,
  role: "regular" as const,
  status: "active" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
let state: TeamEnvironmentState = { ...EMPTY_TEAM_ENVIRONMENT_STATE };
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: () => ({
    usageModeConfiguredAt: "2026-01-01T00:00:00.000Z",
    personalWorkspaceEnabled: true,
  }),
}));
vi.mock("./TeamWorkspaceBar", () => ({ useWorkspaceTeams: () => [] }));
vi.mock("~/state/team", () => ({ useTeamEnvironmentState: () => state }));
vi.mock("~/state/environments", () => ({
  useEnvironmentHttpBaseUrl: () => "https://company.example",
}));
vi.mock("./TeamGitHubSettingsSection", () => ({
  TeamGitHubSettingsSection: () => <div>Shared GitHub authentication form</div>,
}));

const fixture = () => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <TeamGitHubOnboardingDialog />
  </RegistryContext.Provider>
);
function reset() {
  state = { ...EMPTY_TEAM_ENVIRONMENT_STATE };
  closeTeamGitHubOnboarding();
  closeTeamJoinDialog();
  return { [Symbol.dispose]: closeTeamGitHubOnboarding };
}
describe("Team GitHub onboarding", () => {
  it("waits for member hydration after joining, then offers a non-blocking skip", async () => {
    using _reset = reset();
    openTeamGitHubOnboarding(environmentId);
    await using screen = await render(fixture());
    expect(page.getByTestId("team-github-onboarding").query()).toBeNull();
    state = { ...state, currentMember: member };
    await screen.rerender(fixture());
    await expect.element(page.getByTestId("team-github-onboarding")).toBeVisible();
    await page.getByTestId("team-github-skip").click();
    await expect.element(page.getByTestId("team-github-onboarding")).not.toBeInTheDocument();
    expect(appAtomRegistry.get(teamGitHubOnboardingAtom)).toBeNull();
  });

  it("waits until the join dialog has closed before opening GitHub setup", async () => {
    using _reset = reset();
    state = { ...state, currentMember: member };
    openTeamJoinDialog({
      serverUrl: "https://company.example",
      token: "invite",
      prefilledPseudo: "alice",
    });
    openTeamGitHubOnboarding(environmentId);
    await using _screen = await render(fixture());
    expect(page.getByTestId("team-github-onboarding").query()).toBeNull();
    closeTeamJoinDialog();
    await expect.element(page.getByTestId("team-github-onboarding")).toBeVisible();
    await page.getByTestId("team-github-skip").click();
    expect(appAtomRegistry.get(teamGitHubOnboardingAtom)).toBeNull();
  });

  it("shows the missing GitHub warning for an attached runner without a project assignment", async () => {
    using _reset = reset();
    const runner = EnvironmentId.make("runner");
    const now = "2026-01-01T00:00:00.000Z";
    state = {
      ...state,
      currentMember: member,
      team: {
        id: member.teamId,
        name: "Acme",
        defaultViewId: TeamViewId.make("default"),
        createdAt: now,
        updatedAt: now,
      },
      environmentById: new Map([
        [
          runner,
          {
            id: TeamEnvironmentRecordId.make("runner-record"),
            teamId: member.teamId,
            environmentId: runner,
            name: "Runner",
            isDefault: false,
            peerLinkId: runner,
            accessRule: { roles: ALL_TEAM_ROLES, memberIds: [] },
            createdAt: now,
            updatedAt: now,
          },
        ],
      ]),
    };
    const context = resolveThreadTeamContext({
      environmentId: runner,
      threadId: ThreadId.make("runner-thread"),
      project: null,
      teamStates: new Map([
        [environmentId, state],
        [runner, EMPTY_TEAM_ENVIRONMENT_STATE],
      ]),
    });
    expect(context.teamEnvironmentId).toBe(environmentId);
    expect(context.isViewingOnLocalExecutionEnvironment).toBe(false);
    const banner = teamMissingGitHubComposerBannerItem(context, m)!;
    await using screen = await render(<ComposerBannerStack items={[banner]} detached />);
    await expect.element(screen.getByTestId("team-github-missing-banner")).toBeVisible();
    await screen.getByTestId("team-github-setup").click();
    expect(appAtomRegistry.get(teamGitHubOnboardingAtom)).toBe(environmentId);
  });

  it("renders a warning and opens GitHub setup for team drafts and threads", async () => {
    using _reset = reset();
    state = { ...state, currentMember: member };
    const banner = teamMissingGitHubComposerBannerItem(
      { teamEnvironmentId: environmentId, teamState: state },
      m,
    )!;
    expect(banner.variant).toBe("warning");
    await using screen = await render(<ComposerBannerStack items={[banner]} detached />);
    await expect
      .element(screen.getByTestId("team-github-missing-banner"))
      .toHaveTextContent("This thread cannot interact with GitHub");
    await screen.getByTestId("team-github-setup").click();
    expect(appAtomRegistry.get(teamGitHubOnboardingAtom)).toBe(environmentId);
    expect(
      teamMissingGitHubComposerBannerItem({ teamEnvironmentId: null, teamState: state }, m),
    ).toBeNull();
    expect(
      teamMissingGitHubComposerBannerItem(
        { teamEnvironmentId: environmentId, teamState: EMPTY_TEAM_ENVIRONMENT_STATE },
        m,
      ),
    ).toBeNull();
  });
});

vi.mock("./useDirectTeamWeb", () => ({ useDirectTeamWeb: () => false }));
