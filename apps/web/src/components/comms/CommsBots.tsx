import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  teamRelayBotState,
  type TeamRelayBot,
  type TeamRelayStatus,
} from "@t3tools/contracts/teamRelay";
import { teamRelayConversationKey } from "@t3tools/contracts/teamRelayChat";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, msg } from "gt-react";
import { useState, type ReactNode } from "react";

import { useExtensionVisibility } from "~/extensions/ExtensionHostProvider";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { BotsSection } from "../settings/BotsSettings";
import { RoutineImportSection } from "./CommsRoutineImport";
import { BotRoutinesSection } from "./CommsBotRoutines";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { FailureNote, useTeamRelayAdmin } from "../settings/teamRelayCommon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { isRelayAdminRole, orgBotAccess } from "./comms.logic";

const STATE_LABELS = {
  live: msg({ context: "bot state" })`Live`,
  pending: msg({ context: "bot state: waiting for an Admin's approval" })`Pending`,
  disabled: msg({ context: "bot state" })`Disabled`,
} as const;

const KIND_LABELS = {
  personal: msg({ context: "bot kind" })`Personal`,
  team: msg({ context: "bot kind" })`Team`,
} as const;

/**
 * Bots → Org team bots: the org's bots as the relay lists them, this server's own bots, approvals for
 * relay Admins, and where tool access is managed.
 */
export function CommsBots({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: TeamRelayStatus | null;
}) {
  const messages = useMessages();
  const { approvals } = orgBotAccess(useExtensionVisibility(), status?.identity?.orgRole ?? null);
  const bots = useEnvironmentQuery(
    teamRelayEnvironment.bots({ environmentId, input: {} }),
    messages,
  );
  const identity = status?.state === "connected" ? status.identity : null;
  const admin = identity !== null && isRelayAdminRole(identity.orgRole);
  // Admins can name every owner; anyone else sees their own bots as theirs.
  const people = useEnvironmentQuery(
    admin ? teamRelayEnvironment.people({ environmentId, input: {} }) : null,
    messages,
  ).data;
  const ownerName = (ownerId: string) =>
    ownerId === identity?.personId
      ? null
      : (people?.find((person) => person.id === ownerId)?.displayName ?? null);
  return (
    <>
      <DirectorySection
        environmentId={environmentId}
        bots={bots}
        myPersonId={identity?.personId ?? null}
        ownerName={ownerName}
      />
      <BotsSection />
      <RoutineImportSection />
      <BotRoutinesSection />
      {approvals && bots.data ? (
        <ApprovalsSection environmentId={environmentId} bots={bots.data} ownerName={ownerName} />
      ) : null}
      <ToolAccessSection />
    </>
  );
}

function DirectorySection({
  environmentId,
  bots,
  myPersonId,
  ownerName,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: {
    readonly data: ReadonlyArray<TeamRelayBot> | null;
    readonly isPending: boolean;
    readonly error: string | null;
  };
  readonly myPersonId: string | null;
  readonly ownerName: (ownerId: string) => string | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const canMessage = useAtomValue(teamRelayEnvironment.chatAction.permissionAtom(environmentId));
  const chatAction = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "start a Team Relay DM with a bot",
  });
  const [failure, setFailure] = useState<string | null>(null);
  const message = async (bot: TeamRelayBot) => {
    setFailure(null);
    const result = await chatAction({
      environmentId,
      input: { _tag: "startDm", people: [bot.pubkey] },
    });
    if (result._tag !== "Success") {
      setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      return;
    }
    const groupId = result.value.groupId;
    if (groupId)
      void navigate({
        to: "/messaging/chat",
        search: { c: teamRelayConversationKey({ _tag: "group", groupId }) },
      });
  };
  return (
    <SettingsSection
      id="comms-bot-directory"
      title={gt`Directory`}
      description={gt`Bots on your org's relay. Message a live team bot to start a DM with it.`}
    >
      <FailureNote failure={failure} />
      {bots.data === null && bots.isPending ? (
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-8 w-full" />
        </div>
      ) : bots.data === null ? (
        <SettingsRow title={gt`Could not load bots`} description={bots.error} />
      ) : bots.data.length === 0 ? (
        <SettingsRow title={gt`No bots yet`} />
      ) : (
        bots.data.map((bot) => (
          <BotRow
            key={bot.pubkey}
            bot={bot}
            owner={bot.ownerId === myPersonId ? gt`You` : ownerName(bot.ownerId)}
            control={
              bot.kind === "team" && teamRelayBotState(bot) === "live" ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canMessage}
                  onClick={() => void message(bot)}
                >
                  <T>Message</T>
                </Button>
              ) : undefined
            }
          />
        ))
      )}
    </SettingsSection>
  );
}

function BotRow({
  bot,
  owner,
  control,
}: {
  readonly bot: TeamRelayBot;
  readonly owner: string | null;
  readonly control?: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const state = teamRelayBotState(bot);
  const host = bot.host.slice(0, 8);
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          {bot.name}
          <Badge variant="outline">{messages(KIND_LABELS[bot.kind])}</Badge>
          <Badge
            variant={state === "live" ? "success" : state === "pending" ? "warning" : "outline"}
          >
            {messages(STATE_LABELS[state])}
          </Badge>
        </span>
      }
      description={
        owner === null
          ? gt`Runs on host ${{ host }}`
          : gt`Owner: ${{ owner }} · runs on host ${{ host }}`
      }
      control={control}
    />
  );
}

/** Relay Admins: approve or reject pending team bots, and disable or enable any bot. */
function ApprovalsSection({
  environmentId,
  bots,
  ownerName,
}: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<TeamRelayBot>;
  readonly ownerName: (ownerId: string) => string | null;
}) {
  const gt = useGT();
  const { act, failure, disabled } = useTeamRelayAdmin(environmentId);
  const order = { pending: 0, live: 1, disabled: 2 } as const;
  const sorted = [...bots].sort(
    (a, b) => order[teamRelayBotState(a)] - order[teamRelayBotState(b)],
  );
  return (
    <SettingsSection
      id="comms-bot-approvals"
      title={gt`Approvals`}
      description={gt`Team bots wait for an Admin before they can act. Rejecting a pending bot disables it; enabling it again returns it to pending.`}
    >
      <FailureNote failure={failure} />
      {sorted.length === 0 ? (
        <SettingsRow title={gt`No bots yet`} />
      ) : (
        sorted.map((bot) => {
          const state = teamRelayBotState(bot);
          return (
            <BotRow
              key={bot.pubkey}
              bot={bot}
              owner={ownerName(bot.ownerId)}
              control={
                <div className="flex items-center gap-2">
                  {state === "pending" ? (
                    <>
                      <Button
                        size="xs"
                        disabled={disabled}
                        onClick={() => void act({ _tag: "approveBot", pubkey: bot.pubkey })}
                      >
                        <T>Approve</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={disabled}
                        onClick={() => void act({ _tag: "disableBot", pubkey: bot.pubkey })}
                      >
                        <T>Reject</T>
                      </Button>
                    </>
                  ) : state === "live" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={disabled}
                      onClick={() => void act({ _tag: "disableBot", pubkey: bot.pubkey })}
                    >
                      <T>Disable</T>
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={disabled}
                      onClick={() => void act({ _tag: "enableBot", pubkey: bot.pubkey })}
                    >
                      <T>Enable</T>
                    </Button>
                  )}
                </div>
              }
            />
          );
        })
      )}
    </SettingsSection>
  );
}

function ToolAccessSection() {
  const gt = useGT();
  return (
    <SettingsSection id="comms-bot-tool-access" title={gt`Tool access`}>
      <SettingsRow
        title={gt`Managed in TruSphere`}
        description={gt`Which tools each bot may call is set in TruSphere: Admin Center → Integrations → MCP → Bots. Every call is also limited to what the person who asked may do.`}
      />
    </SettingsSection>
  );
}
