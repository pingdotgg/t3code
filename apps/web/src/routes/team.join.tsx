import { isElectron } from "~/env";
import { parseTeamJoinLink } from "@t3tools/contracts";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect } from "react";

import { useClientSettings, useClientSettingsHydrated } from "../hooks/useSettings";
import { useWorkspaceTeams } from "../components/team/TeamWorkspaceBar";
import { TeamUsageModeGate } from "../components/team/TeamUsageModeGate";
import { closeTeamJoinDialog } from "../components/team/teamJoinDialogState";
import { TeamJoinForm } from "../components/team/TeamJoinForm";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { toastManager } from "../components/ui/toast";

interface TeamJoinRouteParams {
  readonly serverUrl: string;
  readonly token: string;
  readonly pseudo: string | null;
}

let lastParsedTeamJoinParams: TeamJoinRouteParams | null = null;

function consumeTeamJoinParamsFromLocation(): TeamJoinRouteParams {
  if (typeof window === "undefined") {
    return { serverUrl: "", token: "", pseudo: null };
  }
  const parsed = parseTeamJoinLink(window.location.href);
  if (parsed !== null) {
    const resolved: TeamJoinRouteParams = {
      serverUrl: parsed.serverUrl,
      token: parsed.token,
      pseudo: parsed.prefilledPseudo,
    };
    lastParsedTeamJoinParams = resolved;
    // Strip the invite secret from the URL bar once captured in route context, preserving router state.
    const cleaned = new URL(window.location.href);
    cleaned.searchParams.delete("token");
    cleaned.searchParams.delete("reconnect");
    cleaned.hash = "";
    window.history.replaceState(
      window.history.state,
      document.title,
      `${cleaned.pathname}${cleaned.search}`,
    );
    return resolved;
  }
  const url = new URL(window.location.href);
  const serverFromQuery = url.searchParams.get("server")?.trim() ?? "";
  if (
    lastParsedTeamJoinParams !== null &&
    (serverFromQuery.length === 0 || lastParsedTeamJoinParams.serverUrl === serverFromQuery)
  ) {
    return lastParsedTeamJoinParams;
  }
  return {
    serverUrl: serverFromQuery,
    token: "",
    pseudo: url.searchParams.get("pseudo")?.trim() || null,
  };
}

function TeamJoinRouteView() {
  const gt = useGT();
  const navigate = useNavigate();
  const { teamJoinParams } = Route.useRouteContext();
  const usage = useClientSettings();
  const hydrated = useClientSettingsHydrated();
  const teams = useWorkspaceTeams();
  const directJoin =
    !isElectron &&
    (!teamJoinParams.serverUrl ||
      (URL.canParse(teamJoinParams.serverUrl) &&
        new URL(teamJoinParams.serverUrl).origin === window.location.origin));
  const canJoin =
    directJoin ||
    (hydrated &&
      usage.usageModeConfiguredAt !== null &&
      (usage.personalWorkspaceEnabled || teams.length > 0));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the cached invite secret when leaving /team/join via browser navigation
  useEffect(
    () => () => {
      if (typeof window !== "undefined" && window.location.pathname !== "/team/join") {
        lastParsedTeamJoinParams = null;
      }
    },
    [],
  );

  return (
    <StandalonePage>
      {!directJoin ? (
        <TeamUsageModeGate
          inviteRequest={{
            serverUrl: teamJoinParams.serverUrl,
            token: teamJoinParams.token,
            prefilledPseudo: teamJoinParams.pseudo,
          }}
        />
      ) : null}
      <StandalonePageHeader
        context={gt("Team invite")}
        title={gt("Join a team server")}
        description={gt(
          "Confirm your pseudo to redeem this invite and link the shared team server to your app.",
        )}
      />
      {canJoin ? (
        <div className="mt-6">
          <TeamJoinForm
            initialServerUrl={teamJoinParams.serverUrl}
            initialToken={teamJoinParams.token}
            initialPseudo={teamJoinParams.pseudo}
            onCancel={() => {
              lastParsedTeamJoinParams = null;
              closeTeamJoinDialog();
              void navigate({ to: "/", replace: true });
            }}
            onJoined={(result) => {
              lastParsedTeamJoinParams = null;
              closeTeamJoinDialog();
              toastManager.add({
                type: "success",
                title: gt("Joined {teamName}", { teamName: result.team.name }),
                description: gt("Connected as {pseudo}.", { pseudo: result.member.pseudo }),
              });
              void navigate({ to: "/", replace: true });
            }}
          />
        </div>
      ) : null}
    </StandalonePage>
  );
}

export const Route = createFileRoute("/team/join")({
  beforeLoad: () => ({
    teamJoinParams: consumeTeamJoinParamsFromLocation(),
  }),
  component: TeamJoinRouteView,
});
