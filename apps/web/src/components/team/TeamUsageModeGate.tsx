import { useDirectTeamWeb } from "./useDirectTeamWeb";
import { useAtomValue } from "@effect/atom-react";
import { parseTeamJoinLink } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState } from "react";
import {
  useClientSettings,
  useClientSettingsHydrated,
  updateClientSettings,
} from "~/hooks/useSettings";
import { useTeamStatesByEnvironment } from "~/state/team";
import { useEnvironments } from "~/state/environments";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
} from "../ui/dialog";
import { AddEnvironmentDialog } from "../settings/AddEnvironmentDialog";
import { TeamJoinForm } from "./TeamJoinForm";
import { TeamsSettings } from "./TeamsSettings";
import { useWorkspaceTeams } from "./TeamWorkspaceBar";
import {
  closeTeamJoinDialog,
  teamJoinDialogRequestAtom,
  type TeamJoinDialogRequest,
} from "./teamJoinDialogState";

export function TeamUsageModeGate({
  inviteRequest,
  requireConnectedEnvironment = false,
}: {
  readonly inviteRequest?: TeamJoinDialogRequest;
  readonly requireConnectedEnvironment?: boolean;
}) {
  const directTeamWeb = useDirectTeamWeb();
  const gt = useGT();
  const navigate = useNavigate();
  const hydrated = useClientSettingsHydrated();
  const settings = useClientSettings();
  const teams = useWorkspaceTeams();
  const teamStates = useTeamStatesByEnvironment();
  const teamSnapshotKey = JSON.stringify(
    [...teamStates].map(([id, state]) => [id, state.team !== null]).sort(),
  );
  const [knownTeams, setKnownTeams] = useState({
    snapshotKey: teamSnapshotKey,
    environmentIds: new Set([...teamStates].flatMap(([id, state]) => (state.team ? [id] : []))),
    resolvedEnvironmentIds: new Set(teamStates.keys()),
  });
  if (knownTeams.snapshotKey !== teamSnapshotKey) {
    const environmentIds = new Set(knownTeams.environmentIds);
    for (const [id, state] of teamStates) {
      if (state.team) environmentIds.add(id);
      else environmentIds.delete(id);
    }
    setKnownTeams({
      snapshotKey: teamSnapshotKey,
      environmentIds,
      resolvedEnvironmentIds: new Set([...knownTeams.resolvedEnvironmentIds, ...teamStates.keys()]),
    });
  }
  const pendingInvite = useAtomValue(teamJoinDialogRequestAtom);
  const { environments, isReady = true } = useEnvironments();
  const [mode, setMode] = useState<"join" | "create">("join");
  const [inviteLink, setInviteLink] = useState("");
  const [addingServer, setAddingServer] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [joining, setJoining] = useState(false);
  const choose = async (personalWorkspaceEnabled: boolean) => {
    setError(null);
    setSaving(true);
    try {
      await updateClientSettings({
        personalWorkspaceEnabled,
        usageModeConfiguredAt: new Date().toISOString(),
      });
    } catch {
      setError(
        gt("Could not save your choice. Please try again.", { $id: "team.usage.saveError" }),
      );
    }
    setSaving(false);
  };
  if (
    directTeamWeb ||
    !hydrated ||
    (requireConnectedEnvironment &&
      !environments.some((environment) => environment.connection.phase === "connected"))
  )
    return null;
  const unconfigured = settings.usageModeConfiguredAt === null;
  const loadingTeamConnections =
    !isReady ||
    environments.some(
      (environment) =>
        !knownTeams.resolvedEnvironmentIds.has(environment.environmentId) &&
        (environment.connection.phase === "connecting" ||
          (environment.connection.phase === "reconnecting" &&
            (environment.connection.error === null ||
              environment.connection.awaitingApproval === true)) ||
          (environment.connection.phase === "connected" &&
            !teamStates.has(environment.environmentId))),
    );
  const reconnectingTeam = environments.some(
    (environment) =>
      knownTeams.environmentIds.has(environment.environmentId) &&
      (environment.connection.phase !== "connected" || !teamStates.has(environment.environmentId)),
  );
  if (
    !unconfigured &&
    !joining &&
    (settings.personalWorkspaceEnabled ||
      teams.length > 0 ||
      reconnectingTeam ||
      loadingTeamConnections)
  )
    return null;
  const parsed = parseTeamJoinLink(inviteLink);
  const invite = inviteRequest ?? pendingInvite ?? parsed;
  return (
    <Dialog open disablePointerDismissal onOpenChange={() => {}}>
      <DialogPopup
        showCloseButton={false}
        className={unconfigured ? "max-w-md" : "max-w-2xl"}
        data-testid={unconfigured ? "team-usage-mode-gate" : "team-company-gate"}
      >
        <DialogHeader>
          <DialogTitle>
            {unconfigured
              ? gt("How will you use T3 Code?", { $id: "team.usage.title" })
              : gt("Connect your company workspace", { $id: "team.usage.companyTitle" })}
          </DialogTitle>
          <DialogDescription>
            {unconfigured
              ? gt(
                  "Will you use T3 Code for personal projects as well, or exclusively for your company or organization?",
                  { $id: "team.usage.description" },
                )
              : gt("Join an existing team or create a new team to continue.", {
                  $id: "team.usage.companyDescription",
                })}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {unconfigured ? (
            <div className="grid gap-3">
              <Button
                disabled={saving}
                data-testid="team-usage-personal"
                onClick={() => void choose(true)}
              >
                {gt("Personal + company / Personal use", { $id: "team.usage.personal" })}
              </Button>
              <Button
                disabled={saving}
                variant="outline"
                data-testid="team-usage-company"
                onClick={() => void choose(false)}
              >
                {gt("Company / Organization only", { $id: "team.usage.company" })}
              </Button>
            </div>
          ) : (
            <div className="space-y-4">
              <div
                className="flex gap-2"
                role="tablist"
                aria-label={gt("Team setup", { $id: "team.usage.tabs" })}
              >
                <Button
                  role="tab"
                  aria-selected={mode === "join"}
                  variant={mode === "join" ? "default" : "outline"}
                  onClick={() => setMode("join")}
                >
                  {gt("Join a team", { $id: "team.usage.join" })}
                </Button>
                <Button
                  role="tab"
                  aria-selected={mode === "create"}
                  variant={mode === "create" ? "default" : "outline"}
                  onClick={() => setMode("create")}
                >
                  {gt("Create a new team", { $id: "team.usage.create" })}
                </Button>
              </div>
              {mode === "join" ? (
                <div className="space-y-4">
                  <label htmlFor="team-usage-invite" className="block text-xs font-medium">
                    {gt("Team invite link", { $id: "team.usage.inviteLink" })}
                  </label>
                  <Input
                    id="team-usage-invite"
                    aria-label={gt("Team invite link", { $id: "team.usage.inviteLink" })}
                    placeholder="t3code-team://team/join?..."
                    value={inviteLink}
                    onChange={(event) => setInviteLink(event.currentTarget.value)}
                  />
                  <TeamJoinForm
                    key={`${invite?.serverUrl ?? ""}:${invite?.token ?? ""}`}
                    initialServerUrl={invite?.serverUrl ?? ""}
                    initialToken={invite?.token ?? ""}
                    initialPseudo={invite?.prefilledPseudo ?? null}
                    onSubmittingChange={setJoining}
                    onJoined={() => {
                      closeTeamJoinDialog();
                      void navigate({ to: "/" });
                    }}
                  />
                </div>
              ) : (
                <>
                  <Button variant="outline" onClick={() => setAddingServer(true)}>
                    {gt("Connect to a Team Server", { $id: "team.usage.connectServer" })}
                  </Button>
                  <TeamsSettings
                    onboarding
                    onInitializingChange={setJoining}
                    onInitialized={() => {
                      closeTeamJoinDialog();
                      void navigate({ to: "/" });
                    }}
                  />
                  <AddEnvironmentDialog
                    open={addingServer}
                    onOpenChange={setAddingServer}
                    routeTarget={null}
                    error={error}
                    onErrorChange={setError}
                    savedEnvironments={environments}
                  />
                </>
              )}
              <Button
                variant="link"
                disabled={saving}
                data-testid="team-enable-personal"
                onClick={() => void choose(true)}
              >
                {gt("Enable personal workspace instead", { $id: "team.usage.enablePersonal" })}
              </Button>
            </div>
          )}
          {error ? (
            <p className="mt-3 text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
