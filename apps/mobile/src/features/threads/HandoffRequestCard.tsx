import { useAtomValue } from "@effect/atom-react";
import {
  HANDOFF_LINK_DEFAULT_ACCESS,
  handoffLinkCandidates,
  handoffRequestDisplay,
  type HandoffRequestItem,
  handoffRequestTarget,
} from "@t3tools/client-runtime/handoff-request";
import {
  linkRequestFailureMessage,
  type LinkableMachine,
} from "@t3tools/client-runtime/link-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ProjectId,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { T, msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { SettingsSection } from "../settings/components/SettingsSection";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { sshEnvironments } from "../../state/sshEnvironments";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadHasQueuedMessages, useQueuedThreadKeys } from "../../state/use-thread-outbox";
import {
  composerDraftsAtom,
  handoffLocalWorkLoadedAtom,
  threadDraftEntries,
  threadHasUnsentDraft,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useHandoffProject } from "./useHandoffProject";
import { LINK_ACCESS_CHOICES } from "./LinkRequestCard";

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
    return <PendingHandoffRequest environmentId={props.environmentId} item={item} />;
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

function PendingHandoffRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const t = useUiTranslation();
  const { item } = props;
  const canMove = useCanMoveThreads(props.environmentId);
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: props.environmentId,
      input: { threadId: item.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const link = useAtomCommand(peerLinkEnvironment.link, {
    // The failure cause holds the request, and with it the code; keep it out of the logs.
    reportFailure: false,
    reportDefect: false,
  });
  const mintBridgePeer = useAtomCommand(sshEnvironments.mintBridgePeerPairing, {
    label: "mint ssh bridge peer pairing",
    reportFailure: false,
    reportDefect: false,
  });
  const revokeBridgeToken = useAtomCommand(sshEnvironments.revokeBridgePeerToken, {
    label: "revoke ssh bridge peer token",
    reportFailure: false,
    reportDefect: false,
  });
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [busy, setBusy] = useState<"move" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  // A message in the outbox exists only on this device, and a moved thread refuses it.
  const outboxWaiting = useQueuedThreadKeys().has(
    scopedThreadKey(props.environmentId, item.threadId),
  );
  const draftKey = scopedThreadKey(props.environmentId, item.threadId);
  useComposerDraft(draftKey);
  const hasDraft = threadDraftEntries(useAtomValue(composerDraftsAtom), draftKey).length > 0;
  const localWorkLoaded = useAtomValue(handoffLocalWorkLoadedAtom);
  const options = targets.data?.options ?? [];
  const blockedReason = targets.data?.blockedReason ?? null;
  // Machines this client is connected to that the thread's environment has no link to yet.
  // Linking is changed on this thread's machine too, which this session may not be allowed to.
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(props.environmentId));
  const linkable = handoffLinkCandidates(useLinkableMachines(props.environmentId, true)).filter(
    (machine) =>
      targets.data !== null &&
      mayLinkHere &&
      !options.some((option) => option.environmentId === machine.environmentId),
  );
  const wanted = picked ?? item.environmentId;
  const pickedLinkable = linkable.find((machine) => machine.environmentId === wanted);
  // This device creates the link's code there, which its session must be allowed to.
  const mayLink = useEnvironmentScope(
    pickedLinkable
      ? (pickedLinkable.bridge?.viaEnvironmentId ?? pickedLinkable.environmentId)
      : null,
    AuthAccessWriteScope,
  );
  const toLink = mayLink ? pickedLinkable : undefined;
  const chosen = pickedLinkable === undefined ? handoffRequestTarget(options, wanted) : undefined;
  const target = toLink ?? chosen;
  const suggestedProject =
    target?.environmentId === item.environmentId ? item.projectId : undefined;
  const needsProject =
    suggestedProject === undefined &&
    ((toLink !== undefined && toLink.connected) || chosen?.projectSelectionRequired === true);
  const project = useHandoffProject(
    { environmentId: props.environmentId, threadId: item.threadId },
    target?.environmentId,
    needsProject,
    busy !== null || !canMove,
    chosen?.projectChoices,
    item.id,
  );
  const move = (environmentId: EnvironmentId, projectId?: ProjectId) =>
    start({
      environmentId: props.environmentId,
      input: {
        threadId: item.threadId,
        environmentId,
        turnItemId: item.id,
        ...(projectId === undefined ? {} : { projectId }),
      },
    });

  const answer = async (
    key: "move" | "decline",
    send: () => ReturnType<typeof start> | ReturnType<typeof cancel>,
  ) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(key);
    setError(null);
    const result = await send().finally(() => {
      inFlight.current = false;
      setBusy(null);
    });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`The thread could not be moved.`);
  };

  /** Links the thread's environment to `machine`; resolves to what went wrong, or null. */
  const linkTo = async (machine: LinkableMachine): Promise<unknown> => {
    const [url, ...alternateUrls] = machine.urls;
    if (url === undefined) return "interrupted";
    let pairingCode: string;
    let bridgeToken: string | undefined;
    let mintedBridgeTokenId:
      | NonNullable<
          Extract<
            Awaited<ReturnType<typeof mintBridgePeer>>,
            { _tag: "Success" }
          >["value"]["bridgeTokenId"]
        >
      | undefined;
    if (machine.bridge !== undefined) {
      const minted = await mintBridgePeer({
        environmentId: machine.bridge.viaEnvironmentId,
        input: {
          bridgeId: machine.bridge.bridgeId,
          access,
          includeBridgeToken: !machine.bridge.directFromHost,
        },
      });
      if (minted._tag === "Failure") {
        return isAtomCommandInterrupted(minted) ? "interrupted" : squashAtomCommandFailure(minted);
      }
      pairingCode = minted.value.credential;
      if (minted.value.bridgeToken !== null) bridgeToken = minted.value.bridgeToken;
      if (minted.value.bridgeTokenId !== null) mintedBridgeTokenId = minted.value.bridgeTokenId;
    } else {
      const code = await mintPairingCodeOn(machine.environmentId, access, props.environmentId);
      if (Result.isFailure(code)) return code.failure;
      pairingCode = code.success;
    }
    const linked = await link({
      environmentId: props.environmentId,
      input: {
        url,
        ...(alternateUrls.length === 0 ? {} : { alternateUrls }),
        pairingCode,
        ...(bridgeToken !== undefined ? { bridgeToken } : {}),
        access,
        expectedEnvironmentId: machine.environmentId,
        expectedLabel: machine.label,
      },
    });
    if (linked._tag !== "Failure") return null;
    if (machine.bridge !== undefined && mintedBridgeTokenId !== undefined) {
      void revokeBridgeToken({
        environmentId: machine.bridge.viaEnvironmentId,
        input: { tokenId: mintedBridgeTokenId },
      });
    }
    return isAtomCommandInterrupted(linked) ? "interrupted" : squashAtomCommandFailure(linked);
  };

  /** Links to a machine this client is connected to, then moves the thread there. */
  const linkAndMove = async (machine: LinkableMachine) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy("move");
    setError(null);
    const failure = await linkTo(machine);
    inFlight.current = false;
    setBusy(null);
    if (failure !== null) {
      if (failure !== "interrupted") setError(linkRequestFailureMessage(failure, m));
      return;
    }
    // Linking took a while; a message queued here meanwhile would be stranded by the move.
    if (!localWorkLoaded || threadHasQueuedMessages(draftKey) || threadHasUnsentDraft(draftKey))
      return;
    targets.refresh();
    if (project.clone) project.clone();
    else
      await answer("move", () =>
        move(machine.environmentId, project.projectId ?? suggestedProject),
      );
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground">
          <T>Move this thread to another machine?</T>
        </Text>
        <Text className="font-sans text-xs text-foreground-muted">
          {outboxWaiting
            ? gt`A message is still waiting to send from this device. Send or discard it first.`
            : hasDraft
              ? gt`Send or discard the unsent draft before moving.`
              : targets.data === null
                ? (targets.error ?? gt`Asking linked machines…`)
                : options.length === 0 && linkable.length === 0 && blockedReason === null
                  ? gt`This machine has no linked machines.`
                  : gt`It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.`}
        </Text>
      </View>
      {blockedReason !== null ? (
        <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
          {blockedReason}
        </Text>
      ) : (
        <>
          {error !== null ? (
            <Text accessibilityRole="alert" className="font-sans text-sm text-danger-foreground">
              {error}
            </Text>
          ) : !canMove ? (
            <Text className="font-sans text-xs text-foreground-muted">
              <T>Only someone who can run agents on this machine can move it or decline.</T>
            </Text>
          ) : null}
          {options.length > 0 || linkable.length > 0 ? (
            <SettingsSection title={gt`Machine`}>
              {options.map((option, index) => (
                <ListChoiceRow
                  key={option.environmentId}
                  label={option.label}
                  {...(option.reason === null ? {} : { description: t(option.reason) })}
                  selected={chosen?.environmentId === option.environmentId}
                  separated={index > 0}
                  disabled={
                    busy !== null ||
                    (option.reason !== null && !option.projectSelectionRequired) ||
                    !canMove
                  }
                  onPress={() => setPicked(option.environmentId)}
                />
              ))}
              {linkable.map((machine, index) => (
                <ListChoiceRow
                  key={machine.environmentId}
                  label={machine.label}
                  description={gt`Not linked yet`}
                  selected={pickedLinkable?.environmentId === machine.environmentId}
                  separated={options.length + index > 0}
                  disabled={busy !== null || !canMove}
                  onPress={() => setPicked(machine.environmentId)}
                />
              ))}
            </SettingsSection>
          ) : null}
          {pickedLinkable !== undefined && !mayLink ? (
            <Text className="font-sans text-xs text-foreground-muted">
              {gt`This device may not create a link on ${{ machine: pickedLinkable.label }}. Link it from Settings on a device that can.`}
            </Text>
          ) : null}
          {toLink !== undefined ? (
            <>
              <Text className="font-sans text-xs text-foreground-muted">
                {gt`This machine is not linked to ${{ machine: toLink.label }} yet. Moving the thread links them first, with a code this device creates there. Choose what agents here may do there.`}
              </Text>
              <SettingsSection title={gt`What agents here may do there`}>
                {/* A thread cannot be moved over a read-only link. */}
                {LINK_ACCESS_CHOICES.filter((choice) => choice.access !== "read-only").map(
                  (choice, index) => (
                    <ListChoiceRow
                      key={choice.access}
                      label={m(choice.label)}
                      description={m(choice.description)}
                      selected={choice.access === access}
                      separated={index > 0}
                      disabled={busy !== null}
                      onPress={() => setAccess(choice.access)}
                    />
                  ),
                )}
              </SettingsSection>
            </>
          ) : null}
          {project.picker}
          {needsProject && project.picker === null && project.clone === undefined ? (
            <Text className="font-sans text-xs text-foreground-muted">
              {chosen?.reason != null
                ? t(chosen.reason)
                : gt`No project is available on this machine.`}
            </Text>
          ) : null}
        </>
      )}
      <Button
        label={
          project.clone
            ? gt`Add project and move`
            : toLink === undefined
              ? gt`Move`
              : gt`Link and move`
        }
        tone="primary"
        fullWidth
        loading={busy === "move"}
        disabled={
          busy !== null ||
          outboxWaiting ||
          hasDraft ||
          !localWorkLoaded ||
          !canMove ||
          blockedReason !== null ||
          target === undefined ||
          (needsProject && !project.projectId && !project.clone)
        }
        onPress={() => {
          if (
            !localWorkLoaded ||
            threadHasQueuedMessages(draftKey) ||
            threadHasUnsentDraft(draftKey)
          ) {
            setError(gt`Send or discard the unsent draft before moving.`);
            return;
          }
          if (toLink !== undefined) void linkAndMove(toLink);
          else if (project.clone) project.clone();
          else if (chosen !== undefined)
            void answer("move", () =>
              move(chosen.environmentId, project.projectId ?? suggestedProject),
            );
        }}
      />
      <Button
        label={gt`Not now`}
        tone="text"
        loading={busy === "decline"}
        disabled={busy !== null || !canMove}
        onPress={() =>
          void answer("decline", () =>
            cancel({
              environmentId: props.environmentId,
              input: { threadId: item.threadId, turnItemId: item.id },
            }),
          )
        }
      />
    </View>
  );
}
