import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import {
  mintPairingCodeOn,
  peerLinkEnvironment,
  threadHandoffEnvironment,
  useCanMoveThreads,
  useLinkableMachines,
} from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { threadOutboxAtom } from "../../state/threadOutbox.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import { LINK_ACCESS_CHOICES } from "./LinkRequestCard.tsx";
import { RequestError, RequestNote } from "./RequestCards.tsx";
import { useHandoffProject } from "./useHandoffProject.tsx";

const NOT_ASKED = Atom.make(AsyncResult.initial<never, never>(false));

// A thread cannot be moved over a read-only link.
const accessChoices = LINK_ACCESS_CHOICES.filter((choice) => choice.access !== "read-only");

function ChoiceRow(props: {
  readonly label: string;
  readonly description?: string;
  readonly selected?: boolean;
  /** Opens a list of choices on tap. */
  readonly opensList?: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 16,
        paddingRight: 16,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={15}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {props.label}
        </Text>
        {props.description ? (
          <Text fontSize={12} color={theme.muted}>
            {props.description}
          </Text>
        ) : null}
      </View>
      {props.opensList ? <Icon name="chevron.down" size={12} color={theme.muted} /> : null}
      {props.selected ? <Icon name="checkmark" size={16} color={theme.primaryText} /> : null}
    </Pressable>
  );
}

/** apps/mobile's ThreadHandoffForm: picks the machine, links it first when needed, and moves. */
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
  const m = useMessages();
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(props.threadRef));
  const canMove = useCanMoveThreads(environmentId);
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const locked = busy || props.declining === true;
  const isQueued = (entries: ReadonlyArray<ScopedThreadRef>) =>
    entries.some((entry) => entry.environmentId === environmentId && entry.threadId === threadId);
  const outboxWaiting = useAtomValue(threadOutboxAtom, isQueued);

  const linkedAtom = threadHandoffEnvironment.linked({ environmentId, input: {} });
  const linked = useAtomValue(linkedAtom);
  const links = AsyncResult.getOrElse(linked, () => null)?.links;
  const machines = handoffMachines(
    links,
    useLinkableMachines(environmentId, true, false),
    () => mayLinkHere,
  );
  const failedOn = shell?.handoff?.state === "failed" ? shell.handoff.environmentId : undefined;
  const chosen = handoffMachine(
    machines,
    picked ?? props.target ?? request?.environmentId ?? failedOn,
  );
  const mayMint = useEnvironmentScope(chosen?.environmentId ?? null, AuthAccessWriteScope);
  const checkedResult = useAtomValue(
    chosen === undefined
      ? NOT_ASKED
      : threadHandoffEnvironment.options({
          environmentId,
          input: { threadId, environmentId: chosen.environmentId },
        }),
  );
  const checked = AsyncResult.getOrElse(checkedResult, () => null);
  const failed = links === undefined ? linked : checkedResult;
  const queryError =
    failed._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(failed.cause), m) ??
        m(msg("Could not load linked machines.")))
      : null;
  // A machine this device cannot link needs no project yet.
  const mayMove = chosen?.toLink == null || mayMint;
  const check = handoffCheck({ chosen, answer: checked, request });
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
      failed: checkedResult._tag === "Failure",
      project: {
        projectId: project.projectId,
        canClone: project.clone !== undefined,
        canPick: project.picker !== null,
      },
      waits: request === undefined && shell !== null && threadMoveWaits(shell),
    },
    m,
  );

  const chooseAccess = async () => {
    const index = await chooseOption(
      m(msg("What agents here may do there")),
      accessChoices.map((choice) => ({
        title: `${m(choice.label)} · ${m(choice.description)}`,
        selected: choice.access === access,
      })),
    );
    const choice = accessChoices[index];
    if (choice !== undefined) setAccess(choice.access);
  };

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
      const messaged = watchForMessages(() =>
        appAtomRegistry.get(environmentThreadShells.threadShellAtom(props.threadRef)),
      );
      const failure = await linkForHandoff(
        {
          machine: chosen.toLink,
          access,
          mint: mintPairingCodeOn,
          link: (input) =>
            runAtomCommand(
              appAtomRegistry,
              peerLinkEnvironment.link,
              { environmentId, input },
              { reportFailure: false, reportDefect: false },
            ),
        },
        mNow,
      );
      if (failure === null) appAtomRegistry.refresh(linkedAtom);
      const stays = failure ?? messaged(mNow);
      if (stays !== null) {
        stop(stays);
        return;
      }
      // Linking took a while: the sheet may be closed, and a message queued here meanwhile would
      // be stranded by the move.
      if ((sheet && !sheet.isOpen()) || isQueued(appAtomRegistry.get(threadOutboxAtom))) {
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
    const result = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      {
        environmentId,
        input: {
          threadId,
          environmentId: chosen.environmentId,
          projectId: action.projectId,
          turnItemId: request?.id,
        },
      },
      { reportFailure: false },
    );
    stop(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    const message =
      failure instanceof Error ? failure.message : mNow(msg("The thread could not be moved."));
    if (sheet) {
      void showAlert(mNow(msg`Could not move to ${{ machine: chosen.label }}`), message);
    } else setError(message);
  };

  const note = outboxWaiting
    ? m(msg("A message is still waiting to send from this device. Send or discard it first."))
    : links === undefined
      ? queryError === null
        ? m(msg("Loading machines…"))
        : null
      : machines.length === 0
        ? m(msg("This machine has no linked machines. Link one in Settings on desktop or web."))
        : chosen !== undefined && !mayMove
          ? m(
              msg`This device may not create a link on ${{ machine: chosen.label }}. Link it from Settings on a device that can.`,
            )
          : action.note;

  return (
    <View layout={{ gap: 12 }}>
      {machines.length > 0 ? (
        <GroupedSection title={m(msg("Machine"))}>
          {machines.map((machine) => (
            <ChoiceRow
              key={machine.environmentId}
              label={machine.label}
              {...(machine.toLink === null ? {} : { description: m(msg("Not linked yet")) })}
              selected={chosen?.environmentId === machine.environmentId}
              disabled={locked || !canMove}
              onPress={() => {
                setPicked(machine.environmentId);
                setError(null);
              }}
            />
          ))}
        </GroupedSection>
      ) : null}
      {chosen?.toLink && mayMint ? (
        <GroupedSection>
          <ChoiceRow
            label={m(msg("What agents here may do there"))}
            description={accessChoices
              .filter((choice) => choice.access === access)
              .map((choice) => m(choice.label))
              .join()}
            opensList
            disabled={locked}
            onPress={() => void chooseAccess()}
          />
        </GroupedSection>
      ) : null}
      {project.picker}
      {note === null ? null : <RequestNote>{note}</RequestNote>}
      {(error ?? queryError) !== null ? (
        <RequestError message={(error ?? queryError)!} />
      ) : !canMove ? (
        <RequestNote>
          {m(msg("Only someone who can run agents on this machine can move it or decline."))}
        </RequestNote>
      ) : null}
      <Button
        label={busy ? (chosen?.toLink ? m(msg("Linking…")) : m(msg("Moving…"))) : action.label}
        tone="primary"
        fullWidth
        disabled={locked || outboxWaiting || !canMove || !mayMove || !action.ready}
        onPress={() => void move()}
      />
      {props.children?.(busy)}
    </View>
  );
}
