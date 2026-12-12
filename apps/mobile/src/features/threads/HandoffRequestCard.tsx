import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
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
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { T, msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { SettingsSection } from "../settings/components/SettingsSection";
import { useQuietThreadShell } from "../../state/entities";
import { peerLinkEnvironment, useOtherMachines } from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { ThreadHandoffCard } from "./ThreadHandoffCard";
import { readHandoffBlockReason } from "./readHandoffBlockReason";
import { useHandoffProject } from "./useHandoffProject";
import { accessLabel, LINK_ACCESS_CHOICES } from "./LinkRequestCard";

const TITLE = msg("Move this thread");
const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };

/** An agent's ask to move its thread: the user picks the machine and moves it, or declines. */
export function HandoffRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "handoff_request") return null;
  const display = handoffRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return (
      <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
        <HandoffForm
          threadRef={{ environmentId: props.environmentId, threadId: item.threadId }}
          item={item}
        />
      </View>
    );
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere" ? LOCK_SYMBOL : display.accepted ? "checkmark" : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {m(TITLE)} · {display.label}
      </Text>
    </View>
  );
}

export function HandoffForm(props: {
  readonly threadRef: ScopedThreadRef;
  readonly item?: HandoffRequestItem;
  readonly onClose?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { threadRef, item, onClose } = props;
  const { environmentId, threadId } = threadRef;
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const thread = useQuietThreadShell(threadRef);
  const handoff = thread?.handoff;
  const focused = useIsFocused();
  const finished = handoff?.state === "departed";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the host can confirm a move after the start command has returned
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
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({ environmentId, input: { threadId } }, wanted),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the logs.
    reportFailure: false,
    reportDefect: false,
  });
  const [showAccess, setShowAccess] = useState(false);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [submitting, setSubmitting] = useState<"linking" | "moving" | "declining" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = (message: string) => {
    if (navigation.isFocused()) setError(message);
    else Dialog.alert(m(TITLE), message);
  };
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const outboxWaiting = useQueuedThreadKeys().has(scopedThreadKey(environmentId, threadId));
  const options = targets.data?.options ?? [];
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
    targets.data !== null && mayLinkHere ? machines : [],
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
    return start({ environmentId, input });
  };

  const answer = async (
    key: "moving" | "declining",
    send: () => ReturnType<typeof start> | ReturnType<typeof cancel>,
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
    fail(failure instanceof Error ? failure.message : gt`The thread could not be moved.`);
  };

  const submit = async () => {
    if (inFlight.current || disabled || !target || blockedReason !== null || outboxWaiting) return;
    void Haptics.selectionAsync();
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
        link,
      });
      inFlight.current = false;
      setSubmitting(null);
      if (outcome.kind === "interrupted") return;
      if (outcome.kind === "failed") {
        fail(outcome.detail ?? linkBatchFailureLabel(outcome.failure, m));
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
        Dialog.alert(
          toLink ? m(msg`Linked ${{ target: toLink.label }}`) : m(TITLE),
          m(msg("The thread could not be moved.")),
        );
    } else await answer("moving", () => move(target.environmentId));
  };

  if (onClose && finished) return null;
  if (onClose && (thread?.handoff?.state === "pending" || thread?.handoff?.state === "departing")) {
    return (
      <>
        <ThreadHandoffCard thread={thread} />
        <Button label={gt`Hide`} tone="text" fullWidth onPress={onClose} />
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
      <View className="gap-1">
        {item ? (
          <Text className="font-t3-bold text-base text-foreground">
            <T>Move this thread to another machine?</T>
          </Text>
        ) : null}
        <Text className="font-sans text-xs text-foreground-muted">
          {outboxWaiting
            ? gt`A message is still waiting to send from this device. Send or discard it first.`
            : targets.data === null
              ? (targets.error ?? gt`Loading machines…`)
              : choices.length === 0
                ? gt`No destination available. Connect another machine in Settings.`
                : gt`Your chat and local changes move together. This copy becomes read-only.`}
        </Text>
      </View>
      {failure !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {failure}
        </Text>
      ) : !canMove ? (
        <Text className="font-sans text-xs text-foreground-muted">
          <T>Only someone who can run agents on this machine can move it or decline.</T>
        </Text>
      ) : blockedReason ? (
        <Text className="font-sans text-sm text-foreground-secondary">{blockedReason}</Text>
      ) : waiting ? (
        <Text className="font-sans text-sm text-foreground-secondary">
          <T>The move will start when this turn and its subagents finish.</T>
        </Text>
      ) : null}
      {targets.error !== null || (targets.data !== null && (choices.length === 0 || blocked)) ? (
        <Button
          label={gt`Refresh`}
          tone="text"
          disabled={submitting !== null || targets.isPending}
          onPress={targets.refresh}
        />
      ) : null}
      {choices.length > 0 ? (
        <SettingsSection title={gt`Machine`}>
          {choices.map((machine, index) => {
            const selected = (chosen ?? needsLink)?.environmentId === machine.environmentId;
            const description =
              "urls" in machine
                ? gt`Not linked yet`
                : selected && machine.checking
                  ? gt`Checking project…`
                  : machine.reason;
            return (
              <ListChoiceRow
                key={machine.environmentId}
                label={machine.label}
                {...(description === null ? {} : { description })}
                selected={selected}
                separated={index > 0}
                disabled={disabled}
                onPress={() => select(machine.environmentId)}
              />
            );
          })}
        </SettingsSection>
      ) : null}
      {needsLink !== undefined && !mayLink ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {gt`This device may not create a link on ${{ machine: needsLink.label }}. Link it from Settings on a device that can.`}
        </Text>
      ) : null}
      {toLink !== undefined ? (
        <>
          <Text className="font-sans text-xs text-foreground-muted">
            {chosen?.replaceLinkedAt
              ? gt`Moving will replace the link to ${{ machine: toLink.label }} with the access you choose.`
              : gt`Linking lets agents here work on ${{ machine: toLink.label }}. You can revoke the link in Sharing & access.`}
          </Text>
          {showAccess ? (
            <SettingsSection title={gt`Link access`}>
              {/* A thread cannot be moved over a read-only link. */}
              {LINK_ACCESS_CHOICES.filter((choice) => choice.access !== "read-only").map(
                (choice, index) => (
                  <ListChoiceRow
                    key={choice.access}
                    label={m(choice.label)}
                    description={m(choice.description)}
                    selected={choice.access === access}
                    separated={index > 0}
                    disabled={disabled}
                    onPress={() => {
                      setAccess(choice.access);
                      setShowAccess(false);
                    }}
                  />
                ),
              )}
            </SettingsSection>
          ) : (
            <SettingsSection>
              <ListRow
                label={gt`Link access`}
                detail={accessLabel(access, m)}
                disabled={disabled}
                onPress={() => setShowAccess(true)}
              />
            </SettingsSection>
          )}
        </>
      ) : null}
      {project.picker}
      {needsProject && !projectId && project.picker === null && project.clone === undefined ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {chosen?.reason ?? gt`No project is available on this machine.`}
        </Text>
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
          label={gt`Not now`}
          tone="text"
          loading={submitting === "declining"}
          disabled={disabled}
          onPress={() =>
            void answer("declining", () =>
              cancel({
                environmentId,
                input: { threadId, turnItemId: item.id },
              }),
            )
          }
        />
      ) : null}
    </>
  );
}
