import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  HANDOFF_LINK_DEFAULT_ACCESS,
  handoffActionLabel,
  handoffDestinations,
  handoffRequestDisplay,
  handoffWorkState,
  type HandoffRequestItem,
} from "@t3tools/client-runtime/handoff-request";
import { linkBatchFailureLabel } from "@t3tools/client-runtime/link-batch";
import { linkHandoffMachine, threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import {
  mintPairingCodeOn,
  peerLinkEnvironment,
  threadHandoffEnvironment,
  useCanMoveThreads,
  useOtherMachines,
} from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { threadOutboxAtom } from "../../state/threadOutbox.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, impactHaptic } from "../../ui/uikit.ts";
import { accessLabel, LINK_ACCESS_CHOICES } from "./LinkRequestCard.tsx";
import { Card, RequestError, RequestNote, RequestOutcome } from "./RequestCards.tsx";
import { ThreadHandoffCard } from "./ThreadHandoffCard.tsx";
import { readHandoffBlockReason } from "./readHandoffBlockReason.ts";
import { useHandoffProject } from "./useHandoffProject.tsx";

const TITLE = msg("Move this thread");

function ChoiceRow(props: {
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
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
      {props.selected ? <Icon name="checkmark" size={16} color={theme.primaryText} /> : null}
    </Pressable>
  );
}

/** An agent's ask to move its thread: the user picks the machine and moves it, or declines. */
export function HandoffRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "handoff_request") return null;
  const display = handoffRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return (
      <Card>
        <HandoffForm
          threadRef={{ environmentId: props.environmentId, threadId: item.threadId }}
          item={item}
        />
      </Card>
    );
  }
  const icon =
    display.kind === "pending-elsewhere" ? "lock" : display.accepted ? "checkmark" : "minus";
  return <RequestOutcome icon={icon} label={`${m(TITLE)} · ${display.label}`} />;
}

export function HandoffForm(props: {
  readonly threadRef: ScopedThreadRef;
  readonly item?: HandoffRequestItem;
  readonly onClose?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const { threadRef, item, onClose } = props;
  const { environmentId, threadId } = threadRef;
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const thread = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const handoff = thread?.handoff;
  const focused = useIsFocused();
  const finished = handoff?.state === "departed";
  useEffect(() => {
    if (focused && finished) onClose?.();
  }, [focused, finished, onClose]);
  const { waiting, blockedReason } = handoffWorkState(
    thread,
    useAtomValue(threadHandoffEnvironment.canDeferAtom(environmentId)),
    item === undefined,
    m,
  );
  const wanted =
    picked ??
    item?.environmentId ??
    (handoff?.state === "failed" ? handoff.environmentId : undefined);
  const canMove = useCanMoveThreads(environmentId);
  const optionsAtom = threadHandoffEnvironment.options(
    { environmentId, input: { threadId } },
    wanted,
  );
  const targetsResult = useAtomValue(optionsAtom);
  const refreshTargets = useAtomRefresh(optionsAtom);
  const targetsData = AsyncResult.getOrElse(targetsResult, () => null);
  const targetsError =
    targetsResult._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(targetsResult.cause), m) ??
        m(msg("Could not load linked machines.")))
      : null;
  const [showAccess, setShowAccess] = useState(false);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [submitting, setSubmitting] = useState<"linking" | "moving" | "declining" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = (message: string) => {
    if (navigation.isFocused()) setError(message);
    else alert(mNow(TITLE), message);
  };
  const inFlight = useRef(false);
  const outboxWaiting = useAtomValue(threadOutboxAtom, (entries) =>
    entries.some((entry) => entry.environmentId === environmentId && entry.threadId === threadId),
  );
  const options = targetsData?.options ?? [];
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const machines = useOtherMachines(environmentId);
  const {
    unlinked,
    chosen,
    needsLink,
    blocked,
    projectId: suggestedProject,
  } = handoffDestinations(
    options,
    targetsData !== null && mayLinkHere ? machines : [],
    wanted,
    item,
  );
  const select = (machine: EnvironmentId) => {
    setError(null);
    setAccess(HANDOFF_LINK_DEFAULT_ACCESS);
    setShowAccess(false);
    setPicked(machine);
  };
  const disabled =
    submitting !== null || !canMove || !threadCanStartHandoff(handoff, thread?.linkOrigin);
  const mayLink = useEnvironmentScope(needsLink?.environmentId ?? null, AuthAccessWriteScope);
  const toLink = mayLink ? needsLink : undefined;
  const target = toLink ?? (blocked ? undefined : chosen);
  const needsProject =
    suggestedProject === undefined &&
    (toLink !== undefined || chosen?.projectSelectionRequired === true);
  const project = useHandoffProject(
    threadRef,
    target?.environmentId,
    needsProject,
    disabled,
    chosen?.projectChoices,
    item?.id,
  );
  const projectId = project.projectId ?? suggestedProject ?? chosen?.projectId ?? undefined;
  const move = (destination: EnvironmentId) => {
    const input = {
      threadId,
      environmentId: destination,
      ...(item === undefined ? {} : { turnItemId: item.id }),
      ...(projectId === undefined ? {} : { projectId }),
    };
    return runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      { environmentId, input },
      { reportFailure: false },
    );
  };

  const answer = async (
    key: "moving" | "declining",
    send: () => Promise<AtomCommandResult<object, unknown>>,
  ) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(key);
    setError(null);
    const result = await send().finally(() => {
      inFlight.current = false;
      setSubmitting(null);
    });
    if (result._tag === "Success") {
      if ("state" in result.value && result.value.state === "pending") onClose?.();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    fail(failure instanceof Error ? failure.message : mNow(msg("The thread could not be moved.")));
  };

  const submit = async () => {
    if (inFlight.current || disabled || !target || blockedReason !== null || outboxWaiting) return;
    impactHaptic();
    if (toLink) {
      inFlight.current = true;
      setSubmitting("linking");
      setError(null);
      const outcome = await linkHandoffMachine({
        environmentId,
        machine: toLink,
        expectedLinkedAt: chosen?.replaceLinkedAt ?? null,
        access,
        mint: mintPairingCodeOn,
        link: (input) =>
          runAtomCommand(appAtomRegistry, peerLinkEnvironment.link, input, {
            reportFailure: false,
            reportDefect: false,
          }),
      });
      inFlight.current = false;
      setSubmitting(null);
      if (outcome.kind === "interrupted") return;
      if (outcome.kind === "failed") {
        fail(outcome.detail ?? linkBatchFailureLabel(outcome.failure, mNow));
        return;
      }
    }
    const reason = readHandoffBlockReason(threadRef, item === undefined);
    if (reason) {
      fail(reason);
      return;
    }
    if (project.clone) {
      if (navigation.isFocused()) project.clone();
      else
        alert(
          toLink ? mNow(msg`Linked ${{ target: toLink.label }}`) : mNow(TITLE),
          mNow(msg("The thread could not be moved.")),
        );
    } else await answer("moving", () => move(target.environmentId));
  };

  if (onClose && finished) return null;
  if (onClose && (thread?.handoff?.state === "pending" || thread?.handoff?.state === "departing")) {
    return (
      <>
        <ThreadHandoffCard thread={thread} />
        <Button label={m(msg("Hide"))} tone="text" fullWidth onPress={onClose} />
      </>
    );
  }
  const choices = [...options, ...unlinked];
  const failure =
    error ??
    (handoff?.state === "failed" && (picked === null || picked === handoff.environmentId)
      ? handoff.lastError
      : null);
  return (
    <>
      <View layout={{ gap: 4 }}>
        {item ? (
          <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
            {m(msg("Move this thread to another machine?"))}
          </Text>
        ) : null}
        <RequestNote>
          {outboxWaiting
            ? m(
                msg(
                  "A message is still waiting to send from this device. Send or discard it first.",
                ),
              )
            : targetsData === null
              ? (targetsError ?? m(msg("Loading machines…")))
              : choices.length === 0
                ? m(msg("No destination available. Connect another machine in Settings."))
                : m(msg("Your chat and local changes move together. This copy becomes read-only."))}
        </RequestNote>
      </View>
      {failure !== null ? (
        <RequestError message={failure} />
      ) : !canMove ? (
        <RequestNote>
          {m(msg("Only someone who can run agents on this machine can move it or decline."))}
        </RequestNote>
      ) : blockedReason ? (
        <RequestNote>{blockedReason}</RequestNote>
      ) : waiting ? (
        <RequestNote>
          {m(msg("The move will start when this turn and its subagents finish."))}
        </RequestNote>
      ) : null}
      {targetsError !== null || (targetsData !== null && (choices.length === 0 || blocked)) ? (
        <Button
          label={m(msg("Refresh"))}
          tone="text"
          disabled={submitting !== null || targetsResult.waiting}
          onPress={refreshTargets}
        />
      ) : null}
      {choices.length > 0 ? (
        <GroupedSection title={m(msg("Machine"))}>
          {choices.map((machine) => {
            const selected = (chosen ?? needsLink)?.environmentId === machine.environmentId;
            const description =
              "urls" in machine
                ? m(msg("Not linked yet"))
                : selected && machine.checking
                  ? m(msg("Checking project…"))
                  : machine.reason;
            return (
              <ChoiceRow
                key={machine.environmentId}
                label={machine.label}
                {...(description === null ? {} : { description })}
                selected={selected}
                disabled={disabled}
                onPress={() => select(machine.environmentId)}
              />
            );
          })}
        </GroupedSection>
      ) : null}
      {needsLink !== undefined && !mayLink ? (
        <RequestNote>
          {m(
            msg`This device may not create a link on ${{ machine: needsLink.label }}. Link it from Settings on a device that can.`,
          )}
        </RequestNote>
      ) : null}
      {toLink !== undefined ? (
        <>
          <RequestNote>
            {chosen?.replaceLinkedAt
              ? m(
                  msg`Moving will replace the link to ${{ machine: toLink.label }} with the access you choose.`,
                )
              : m(
                  msg`Linking lets agents here work on ${{ machine: toLink.label }}. You can revoke the link in Sharing & access.`,
                )}
          </RequestNote>
          {showAccess ? (
            <GroupedSection title={m(msg("Link access"))}>
              {LINK_ACCESS_CHOICES.filter((choice) => choice.access !== "read-only").map(
                (choice) => (
                  <ChoiceRow
                    key={choice.access}
                    label={m(choice.label)}
                    description={m(choice.description)}
                    selected={choice.access === access}
                    disabled={disabled}
                    onPress={() => {
                      setAccess(choice.access);
                      setShowAccess(false);
                    }}
                  />
                ),
              )}
            </GroupedSection>
          ) : (
            <GroupedSection>
              <GroupedRow
                title={m(msg("Link access"))}
                detail={accessLabel(access, m)}
                disabled={disabled}
                chevron
                onPress={() => setShowAccess(true)}
              />
            </GroupedSection>
          )}
        </>
      ) : null}
      {project.picker}
      {needsProject && !projectId && project.picker === null && project.clone === undefined ? (
        <RequestNote>
          {chosen?.reason ?? m(msg("No project is available on this machine."))}
        </RequestNote>
      ) : null}
      <Button
        label={handoffActionLabel({ submitting, chosen, toLink, clone: Boolean(project.clone) }, m)}
        tone="primary"
        fullWidth
        disabled={
          disabled ||
          blockedReason !== null ||
          outboxWaiting ||
          target === undefined ||
          chosen?.checking === true ||
          (needsProject && !projectId && !project.clone)
        }
        onPress={() => void submit()}
      />
      {item ? (
        <Button
          label={m(msg("Not now"))}
          tone="text"
          fullWidth
          disabled={disabled}
          onPress={() =>
            void answer("declining", () =>
              runAtomCommand(
                appAtomRegistry,
                threadHandoffEnvironment.cancel,
                {
                  environmentId,
                  input: { threadId, turnItemId: item.id },
                },
                { reportFailure: false },
              ),
            )
          }
        />
      ) : null}
    </>
  );
}
