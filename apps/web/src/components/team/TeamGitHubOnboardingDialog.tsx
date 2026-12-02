import { useDirectTeamWeb } from "./useDirectTeamWeb";
import { useAtomValue } from "@effect/atom-react";
import { useEffect } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { useWorkspaceTeams } from "./TeamWorkspaceBar";
import { teamJoinDialogRequestAtom } from "./teamJoinDialogState";
import { useGT } from "gt-react";
import { useTeamEnvironmentState } from "~/state/team";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
} from "../ui/dialog";
import { TeamGitHubSettingsSection } from "./TeamGitHubSettingsSection";
import { closeTeamGitHubOnboarding, teamGitHubOnboardingAtom } from "./teamGitHubOnboardingState";

export function TeamGitHubOnboardingDialog() {
  const directTeamWeb = useDirectTeamWeb();
  const environmentId = useAtomValue(teamGitHubOnboardingAtom);
  const state = useTeamEnvironmentState(environmentId);
  const serverBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const gt = useGT();
  const usage = useClientSettings();
  const workspaces = useWorkspaceTeams();
  const pendingJoin = useAtomValue(teamJoinDialogRequestAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending join request when the live GitHub snapshot confirms successful authentication
  useEffect(() => {
    if (state.myGitHubIdentity !== null) closeTeamGitHubOnboarding();
  }, [state.myGitHubIdentity]);
  if (
    (!directTeamWeb && usage.usageModeConfiguredAt === null) ||
    (!usage.personalWorkspaceEnabled && workspaces.length === 0) ||
    pendingJoin !== null ||
    environmentId === null ||
    state.currentMember === null ||
    state.myGitHubIdentity !== null
  )
    return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeTeamGitHubOnboarding();
      }}
    >
      <DialogPopup className="max-w-xl" data-testid="team-github-onboarding">
        <DialogHeader>
          <DialogTitle>
            {gt("Connect your GitHub account", { $id: "team.github.onboarding.title" })}
          </DialogTitle>
          <DialogDescription>
            {gt(
              "Connect GitHub for this team to push code and work with pull requests, issues, and CI. You can also do this later in Settings.",
              { $id: "team.github.onboarding.description" },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <TeamGitHubSettingsSection
            memberOnly
            environmentId={environmentId}
            serverBaseUrl={serverBaseUrl ?? ""}
            currentMember={state.currentMember}
            memberById={state.memberById}
            myGitHubIdentity={state.myGitHubIdentity}
            automationGitHubIdentity={state.automationGitHubIdentity}
            githubAppConfig={state.githubAppConfig}
          />
          <div className="flex justify-end pt-4">
            <Button
              variant="outline"
              data-testid="team-github-skip"
              onClick={closeTeamGitHubOnboarding}
            >
              {gt("Skip for now", { $id: "team.github.onboarding.skip" })}
            </Button>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
