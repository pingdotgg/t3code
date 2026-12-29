import type { WorkspaceProfile } from "@t3tools/contracts/workspaceProfile";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { persistClientSettingsUpdate, useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import {
  WORKSPACE_PROFILE_LABELS,
  WORKSPACE_PROFILE_ORDER,
  workspaceProfileAvailability,
} from "../onboarding/workspaceProfile.logic";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The first-run focus, changed in place; it only picks where The Hub opens. */
export function WorkspaceFocusRow() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const navigate = useNavigate();
  const profile = useClientSettings((settings) => settings.workspaceProfile);
  const relayEnvironmentId = useTeamRelayChatEnvironmentId();
  const status =
    useEnvironmentQuery(
      relayEnvironmentId === null
        ? null
        : teamRelayEnvironment.status({ environmentId: relayEnvironmentId, input: {} }),
    ).data ?? null;
  const save = (workspaceProfile: WorkspaceProfile | null) =>
    persistClientSettingsUpdate((current) => ({ ...current, workspaceProfile }));

  return (
    <SettingsRow
      {...setting("workspace-focus")}
      description={
        <T>
          Picks where The Hub opens and what first run suggests. Threads, Ping and Bots stay in the
          main navigation whatever you pick.
        </T>
      }
      control={
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={profile ?? ""}
            onValueChange={(value) => {
              const next = WORKSPACE_PROFILE_ORDER.find((candidate) => candidate === value);
              if (next !== undefined) void save(next);
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-44" aria-label={gt`Workspace focus`}>
              <SelectValue>
                {profile === null ? gt`Not chosen` : messages(WORKSPACE_PROFILE_LABELS[profile])}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {WORKSPACE_PROFILE_ORDER.map((option) => (
                <SelectItem
                  hideIndicator
                  key={option}
                  value={option}
                  disabled={!workspaceProfileAvailability(option, status).available}
                >
                  {messages(WORKSPACE_PROFILE_LABELS[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            size="xs"
            variant="outline"
            onClick={async () => {
              await persistClientSettingsUpdate((current) => ({
                ...current,
                workspaceProfile: null,
              }));
              await navigate({ to: "/welcome" });
            }}
          >
            <T>Run first-run setup again</T>
          </Button>
        </div>
      }
    />
  );
}
