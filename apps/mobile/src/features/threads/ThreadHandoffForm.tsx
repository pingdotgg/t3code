import { useAtomValue } from "@effect/atom-react";
import {
  HANDOFF_LINK_DEFAULT_ACCESS,
  handoffAction,
  handoffCheck,
  handoffMachine,
  handoffMachines,
  type HandoffRequestItem,
  linkForHandoff,
  watchForMessages,
} from "@t3tools/client-runtime/handoff-request";
import { threadMoveWaits } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { readThreadShell, useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadHasQueuedMessages, useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { LINK_ACCESS_CHOICES } from "./LinkRequestCard";
import { useHandoffProject } from "./useHandoffProject";

// A thread cannot be moved over a read-only link.
const accessChoices = LINK_ACCESS_CHOICES.filter((choice) => choice.access !== "read-only");

/** Picks the machine a thread moves to, linking it first when needed, and starts the move. */
export function ThreadHandoffForm(props: {
  readonly threadRef: ScopedThreadRef;
  /** The agent's ask this answers. */
  readonly request?: HandoffRequestItem;
  /** The machine a menu already named. */
  readonly target?: EnvironmentId | undefined;
  /** Set by a sheet, which closes as the move starts: the thread's own notice shows the rest. */
  readonly sheet?: { readonly isOpen: () => boolean; readonly close: () => void };
  /** The agent's ask is being declined, so nothing may start meanwhile. */
  readonly declining?: boolean;
  /** What goes under the button, told whether a move is starting. */
  readonly children?: (busy: boolean) => ReactNode;
}) {
  const { request, sheet } = props;
  const { environmentId, threadId } = props.threadRef;
  const threadKey = scopedThreadKey(environmentId, threadId);
  const gt = useGT();
  const m = useMessages();
  const shell = useQuietThreadShell(props.threadRef);
  const canMove = useCanMoveThreads(environmentId);
  // Linking is changed on this thread's machine too, which this session may not be allowed to.
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the logs.
    reportFailure: false,
    reportDefect: false,
  });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const locked = busy || props.declining === true;
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const outboxWaiting = useQueuedThreadKeys().has(threadKey);

  const linked = useEnvironmentQuery(threadHandoffEnvironment.linked({ environmentId, input: {} }));
  const machines = handoffMachines(
    linked.data?.links,
    useLinkableMachines(environmentId, true, false),
    () => mayLinkHere,
  );
  const failedOn = shell?.handoff?.state === "failed" ? shell.handoff.environmentId : undefined;
  const chosen = handoffMachine(
    machines,
    picked ?? props.target ?? request?.environmentId ?? failedOn,
  );
  // This device creates the link's code there, which its session must be allowed to.
  const mayMint = useEnvironmentScope(chosen?.environmentId ?? null, AuthAccessWriteScope);
  const checked = useEnvironmentQuery(
    chosen === undefined
      ? null
      : threadHandoffEnvironment.options({
          environmentId,
          input: { threadId, environmentId: chosen.environmentId },
        }),
  );
  // A machine this device cannot link needs no project yet.
  const mayMove = chosen?.toLink == null || mayMint;
  const check = handoffCheck({ chosen, answer: checked.data, request });
  const project = useHandoffProject(
    props.threadRef,
    chosen?.environmentId,
    mayMove && check.needsProject,
    locked || !canMove,
    check.option?.projectChoices,
    request?.id,
  );
  const action = handoffAction(
    {
      chosen,
      check,
      failed: checked.error !== null,
      project: {
        projectId: project.projectId,
        canClone: project.clone !== undefined,
        canPick: project.picker !== null,
      },
      waits: request === undefined && shell !== null && threadMoveWaits(shell),
    },
    m,
  );

  const move = async () => {
    if (chosen === undefined || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const stop = (message: string | null) => {
      inFlight.current = false;
      setBusy(false);
      setError(message);
    };
    if (chosen.toLink !== null) {
      const messaged = watchForMessages(() => readThreadShell(props.threadRef));
      const failure = await linkForHandoff(
        {
          machine: chosen.toLink,
          access,
          mint: mintPairingCodeOn,
          link: (input) => link({ environmentId, input }),
        },
        m,
      );
      if (failure === null) linked.refresh();
      const stays = failure ?? messaged(m);
      if (stays !== null) {
        stop(stays);
        return;
      }
      // Linking took a while: the sheet may be closed, and a message queued here meanwhile would
      // be stranded by the move.
      if ((sheet && !sheet.isOpen()) || threadHasQueuedMessages(threadKey)) {
        stop(null);
        return;
      }
    }
    if (project.clone) {
      stop(null);
      project.clone();
      return;
    }
    sheet?.close();
    const result = await start({
      environmentId,
      input: {
        threadId,
        environmentId: chosen.environmentId,
        projectId: action.projectId,
        turnItemId: request?.id,
      },
    });
    stop(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    const message = failure instanceof Error ? failure.message : gt`The thread could not be moved.`;
    if (sheet) Dialog.alert(gt`Could not move to ${{ machine: chosen.label }}`, message);
    else setError(message);
  };

  const queryError = linked.data === null ? linked.error : checked.error;
  const note = outboxWaiting
    ? gt`A message is still waiting to send from this device. Send or discard it first.`
    : linked.data === null
      ? linked.error === null
        ? gt`Loading machines…`
        : null
      : machines.length === 0
        ? gt`This machine has no linked machines. Link one in Settings on desktop or web.`
        : chosen !== undefined && !mayMove
          ? gt`This device may not create a link on ${{ machine: chosen.label }}. Link it from Settings on a device that can.`
          : action.note;

  return (
    <>
      {machines.length > 0 ? (
        <SettingsSection title={gt`Machine`}>
          {machines.map((machine, index) => (
            <ListChoiceRow
              key={machine.environmentId}
              label={machine.label}
              {...(machine.toLink === null ? {} : { description: gt`Not linked yet` })}
              selected={chosen?.environmentId === machine.environmentId}
              separated={index > 0}
              disabled={locked || !canMove}
              onPress={() => {
                setPicked(machine.environmentId);
                setError(null);
              }}
            />
          ))}
        </SettingsSection>
      ) : null}
      {chosen?.toLink && mayMint ? (
        <SettingsSection>
          <SettingsRow
            icon="lock"
            label={gt`What agents here may do there`}
            value={accessChoices
              .filter((choice) => choice.access === access)
              .map((choice) => m(choice.label))
              .join()}
            valuePosition="below"
            disabled={locked}
            onPress={() =>
              Dialog.choose(
                gt`What agents here may do there`,
                accessChoices.map((choice) => ({
                  text: `${m(choice.label)} · ${m(choice.description)}`,
                  onPress: () => setAccess(choice.access),
                })),
              )
            }
          />
        </SettingsSection>
      ) : null}
      {project.picker}
      {note === null ? null : (
        <Text className="font-sans text-xs text-foreground-muted">{note}</Text>
      )}
      {(error ?? queryError) !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {error ?? queryError}
        </Text>
      ) : !canMove ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Only someone who can run agents on this machine can move it or decline.</T>
        </Text>
      ) : null}
      <Button
        label={action.label}
        tone="primary"
        fullWidth
        loading={busy}
        disabled={locked || outboxWaiting || !canMove || !mayMove || !action.ready}
        onPress={() => void move()}
      />
      {props.children?.(busy)}
    </>
  );
}
