import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  linearAgentMachineBlockedText,
  linearAgentMachineOptions,
  linearAgentMachinesOffered,
  linearAgentMachineStatusText,
  linearAgentRemoteSessions,
  linearAgentToggleMachine,
} from "@t3tools/client-runtime/linear-agent/machines";
import { linearAgentIndicatorShortLabel } from "@t3tools/client-runtime/linear-agent/presentation";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, LinearAgentStatus } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { linearAgentEnvironment, useLinearAgentRemoteSessions } from "../../../state/linearAgent";
import { offersLinkedEnvironmentsAtom, peerLinkEnvironment } from "../../../state/peerLinks";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useOpenThreadLink } from "../../threads/useOpenThreadLink";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/**
 * "Machines that take Linear work": which linked environments may run new Linear chats besides
 * this host, and the chats already running elsewhere. Absent without links.
 */
export function LinearAgentMachines(props: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
  readonly locked: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, status } = props;
  const offered = useAtomValue(offersLinkedEnvironmentsAtom(environmentId));
  const links = useEnvironmentQuery(
    offered ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  const remoteSessions = linearAgentRemoteSessions(useLinearAgentRemoteSessions(environmentId));
  const saveWorkers = useAtomCommand(linearAgentEnvironment.saveWorkers, { reportFailure: false });
  const openThreadLink = useOpenThreadLink(environmentId);
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const linkList = links.data?.links ?? [];
  if (!linearAgentMachinesOffered({ offered, links: linkList })) return null;

  const options = linearAgentMachineOptions(linkList, status.workerEnvironmentIds);
  const labelOf = (id: EnvironmentId) =>
    linkList.find((link) => link.environmentId === id)?.label ?? id;

  const toggle = async (id: EnvironmentId, on: boolean) => {
    setFailure(null);
    setSaving(true);
    const result = await saveWorkers({
      environmentId,
      input: { environmentIds: linearAgentToggleMachine(status.workerEnvironmentIds, id, on) },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      const fallback = gt`Could not save the machines.`;
      setFailure(
        typeof error === "object" && error !== null && "message" in error
          ? String(error.message) || fallback
          : fallback,
      );
    }
  };

  return (
    <SettingsSection
      title={gt`Machines that take Linear work`}
      footer={[
        gt`New chats go to the machine with the fewest active Linear sessions. Pipelines and chats already running stay where they are.`,
        failure,
      ]
        .filter((line): line is string => line !== null)
        .join("\n\n")}
    >
      <SettingsSwitchRow
        icon="desktopcomputer"
        label={gt`This machine`}
        value
        disabled
        onValueChange={() => undefined}
      />
      {options.map((option) => (
        <SettingsSwitchRow
          key={option.environmentId}
          icon="globe"
          label={option.label}
          subtitle={
            (option.blocked === null
              ? linearAgentMachineStatusText(option.status, messages)
              : linearAgentMachineBlockedText(option.blocked, messages)) ?? undefined
          }
          value={option.selected && option.blocked === null}
          disabled={props.locked || saving || option.blocked !== null}
          onValueChange={(value) => void toggle(option.environmentId, value)}
        />
      ))}
      {remoteSessions.slice(0, 5).map((session) => (
        <SettingsRow
          key={session.sessionId}
          icon="arrow.up.right"
          label={session.issueIdentifier}
          value={`${labelOf(session.environmentId)} · ${linearAgentIndicatorShortLabel(session.state, messages)}`}
          valuePosition="below"
          onPress={() => openThreadLink(scopeThreadRef(session.environmentId, session.threadId))}
        />
      ))}
    </SettingsSection>
  );
}
