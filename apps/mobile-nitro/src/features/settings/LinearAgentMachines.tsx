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
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, LinearAgentStatus } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { linearAgentEnvironment, useLinearAgentRemoteSessions } from "../../state/linearAgent.ts";
import { peerLinkEnvironment, useOffersLinkedEnvironments } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Note, ToggleRow } from "./controls.tsx";

const NO_LINKS = Atom.make(AsyncResult.initial<{ readonly links: ReadonlyArray<never> }>());

/**
 * apps/mobile's LinearAgentMachines: "Machines that take Linear work", the linked environments
 * that may run new Linear chats besides this host, and the chats already running elsewhere.
 */
export function LinearAgentMachines(props: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
  readonly locked: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, status } = props;
  const offered = useOffersLinkedEnvironments(environmentId);
  const links = useAtomValue(
    offered ? peerLinkEnvironment.list({ environmentId, input: {} }) : NO_LINKS,
  );
  const remoteSessions = linearAgentRemoteSessions(useLinearAgentRemoteSessions(environmentId));
  const [failure, setFailure] = useState<string | null>(null);
  const linkList = AsyncResult.getOrElse(links, () => null)?.links ?? [];
  if (!linearAgentMachinesOffered({ offered, links: linkList })) return null;

  const options = linearAgentMachineOptions(linkList, status.workerEnvironmentIds);
  const labelOf = (id: EnvironmentId) =>
    linkList.find((link) => link.environmentId === id)?.label ?? id;

  const toggle = async (id: EnvironmentId, on: boolean) => {
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      linearAgentEnvironment.saveWorkers,
      {
        environmentId,
        input: { environmentIds: linearAgentToggleMachine(status.workerEnvironmentIds, id, on) },
      },
      { reportFailure: false },
    );
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      setFailure(
        typeof error === "object" && error !== null && "message" in error
          ? String((error as { message: unknown }).message)
          : m(msg("Could not save the machines.")),
      );
    }
  };

  return (
    <>
      <GroupedSection
        title={m(msg("Machines that take Linear work"))}
        footer={m(
          msg(
            "New chats go to the machine with the fewest active Linear sessions. Pipelines and chats already running stay where they are.",
          ),
        )}
      >
        <ToggleRow title={m(msg("This machine"))} value disabled onChange={() => undefined} />
        {options.map((option) => (
          <ToggleRow
            key={option.environmentId}
            title={option.label}
            description={
              (option.blocked === null
                ? linearAgentMachineStatusText(option.status, m)
                : linearAgentMachineBlockedText(option.blocked, m)) ?? undefined
            }
            value={option.selected && option.blocked === null}
            disabled={props.locked || option.blocked !== null}
            onChange={(on) => void toggle(option.environmentId, on)}
          />
        ))}
        {remoteSessions.slice(0, 5).map((session) => (
          <GroupedRow
            key={session.sessionId}
            icon="arrow.up.right"
            title={session.issueIdentifier}
            subtitle={`${labelOf(session.environmentId)} · ${linearAgentIndicatorShortLabel(session.state, m)}`}
            chevron
            onPress={() =>
              navigation.push("LinkedThread", {
                viaEnvironmentId: environmentId,
                environmentId: scopeThreadRef(session.environmentId, session.threadId)
                  .environmentId,
                threadId: session.threadId,
                label: labelOf(session.environmentId),
                title: session.issueIdentifier,
              })
            }
          />
        ))}
      </GroupedSection>
      {failure === null ? null : <Note tone="danger">{failure}</Note>}
    </>
  );
}
