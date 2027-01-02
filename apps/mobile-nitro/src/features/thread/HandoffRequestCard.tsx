import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  dirtyTrackedRepositoriesKey,
  dirtyTrackedRepositoriesNotice,
  HANDOFF_LINK_DEFAULT_ACCESS,
  handoffLinkCandidates,
  handoffOptionUnanswered,
  handoffRequestDisplay,
  type HandoffRequestItem,
  handoffRequestTarget,
  LEAVE_DIRTY_TRACKED_REPOSITORIES_LABEL,
  RECHECK_DIRTY_TRACKED_REPOSITORIES_LABEL,
} from "@t3tools/client-runtime/handoff-request";
import {
  linkRequestFailureMessage,
  type LinkableMachine,
} from "@t3tools/client-runtime/link-request";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Result from "effect/Result";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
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
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { LINK_ACCESS_CHOICES } from "./LinkRequestCard.tsx";
import { Card, RequestError, RequestNote, RequestOutcome } from "./RequestCards.tsx";
import { useHandoffProject } from "./useHandoffProject.tsx";

const TITLE = msg("Move this thread");

function ChoiceRow(props: {
  readonly label: string;
  readonly description?: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  /** Drawn as disabled while it can still be pressed. */
  readonly dimmed?: boolean;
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
      style={{ opacity: props.disabled || props.dimmed ? 0.5 : 1 }}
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
    return <PendingHandoffRequest environmentId={props.environmentId} item={item} />;
  }
  const icon =
    display.kind === "pending-elsewhere" ? "lock" : display.accepted ? "checkmark" : "minus";
  return <RequestOutcome icon={icon} label={`${m(TITLE)} · ${display.label}`} />;
}

function PendingHandoffRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const canMove = useCanMoveThreads(props.environmentId);
  const optionsAtom = threadHandoffEnvironment.options({
    environmentId: props.environmentId,
    input: { threadId: item.threadId },
  });
  const targetsResult = useAtomValue(optionsAtom);
  const refreshTargets = useAtomRefresh(optionsAtom);
  const targetsData = AsyncResult.getOrElse(targetsResult, () => null);
  const targetsError =
    targetsResult._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(targetsResult.cause), m) ??
        m(msg("Could not load linked machines.")))
      : null;
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const [leaveDirtyBehindFor, setLeaveDirtyBehindFor] = useState<string | null>(null);
  const [access, setAccess] = useState<AuthMcpClientAccess>(HANDOFF_LINK_DEFAULT_ACCESS);
  const [busy, setBusy] = useState<"move" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const outboxWaiting = useAtomValue(threadOutboxAtom, (entries) =>
    entries.some(
      (entry) => entry.environmentId === props.environmentId && entry.threadId === item.threadId,
    ),
  );
  const options = targetsData?.options ?? [];
  const dirtyRepos = targetsData?.dirtyTrackedRepositories ?? [];
  const dirtyKey = dirtyTrackedRepositoriesKey(dirtyRepos);
  const leaveDirtyBehind = dirtyKey !== null && leaveDirtyBehindFor === dirtyKey;
  const dirtyBlocked = dirtyKey !== null && !leaveDirtyBehind;
  const mayLinkHere = useAtomValue(peerLinkEnvironment.link.permissionAtom(props.environmentId));
  const linkable = handoffLinkCandidates(useLinkableMachines(props.environmentId, true)).filter(
    (machine) =>
      targetsData !== null &&
      mayLinkHere &&
      !options.some((option) => option.environmentId === machine.environmentId),
  );
  const wanted = picked ?? item.environmentId;
  const pickedLinkable = linkable.find((machine) => machine.environmentId === wanted);
  const mayLink = useEnvironmentScope(pickedLinkable?.environmentId ?? null, AuthAccessWriteScope);
  const toLink = mayLink ? pickedLinkable : undefined;
  const chosen = pickedLinkable === undefined ? handoffRequestTarget(options, wanted) : undefined;
  const target = toLink ?? chosen;
  const suggestedProject =
    target?.environmentId === item.environmentId ? item.projectId : undefined;
  const needsProject =
    suggestedProject === undefined &&
    (toLink !== undefined
      ? targetsData?.scratch !== true
      : chosen?.projectSelectionRequired === true);
  const project = useHandoffProject(
    { environmentId: props.environmentId, threadId: item.threadId },
    target?.environmentId,
    needsProject,
    busy !== null || !canMove || dirtyBlocked,
    chosen?.projectChoices,
    item.id,
    leaveDirtyBehind,
  );

  const move = (environmentId: EnvironmentId, projectId?: ProjectId) =>
    runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      {
        environmentId: props.environmentId,
        input: {
          threadId: item.threadId,
          environmentId,
          turnItemId: item.id,
          ...(projectId === undefined ? {} : { projectId }),
          ...(leaveDirtyBehind ? { leaveDirtyTrackedRepositoriesBehind: true } : {}),
        },
      },
      { reportFailure: false },
    );

  const answer = async (
    key: "move" | "decline",
    send: () => Promise<AtomCommandResult<unknown, unknown>>,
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
    setError(
      failure instanceof Error ? failure.message : mNow(msg("The thread could not be moved.")),
    );
  };

  const linkTo = async (machine: LinkableMachine): Promise<unknown> => {
    const [url, ...alternateUrls] = machine.urls;
    if (url === undefined) return "interrupted";
    const code = await mintPairingCodeOn(machine.environmentId, access);
    if (Result.isFailure(code)) return code.failure;
    const linked = await runAtomCommand(
      appAtomRegistry,
      peerLinkEnvironment.link,
      {
        environmentId: props.environmentId,
        input: {
          url,
          ...(alternateUrls.length === 0 ? {} : { alternateUrls }),
          pairingCode: code.success,
          access,
          expectedEnvironmentId: machine.environmentId,
          expectedLabel: machine.label,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (linked._tag !== "Failure") return null;
    return isAtomCommandInterrupted(linked) ? "interrupted" : squashAtomCommandFailure(linked);
  };

  const linkAndMove = async (machine: LinkableMachine) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy("move");
    setError(null);
    const failure = await linkTo(machine);
    inFlight.current = false;
    setBusy(null);
    if (failure !== null) {
      if (failure !== "interrupted") setError(linkRequestFailureMessage(failure, mNow));
      return;
    }
    const stillQueued = appAtomRegistry
      .get(threadOutboxAtom)
      .some(
        (entry) => entry.environmentId === props.environmentId && entry.threadId === item.threadId,
      );
    if (stillQueued) return;
    refreshTargets();
    if (project.clone) project.clone();
    else {
      await answer("move", () =>
        move(machine.environmentId, project.projectId ?? suggestedProject),
      );
    }
  };

  return (
    <Card>
      <View layout={{ gap: 4 }}>
        <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
          {m(msg("Move this thread to another machine?"))}
        </Text>
        <RequestNote>
          {outboxWaiting
            ? m(
                msg(
                  "A message is still waiting to send from this device. Send or discard it first.",
                ),
              )
            : targetsData === null
              ? (targetsError ?? m(msg("Asking linked machines…")))
              : options.length === 0 && linkable.length === 0
                ? m(msg("This machine has no linked machines."))
                : m(
                    msg(
                      "It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.",
                    ),
                  )}
        </RequestNote>
      </View>
      {error !== null ? (
        <RequestError message={error} />
      ) : !canMove ? (
        <RequestNote>
          {m(msg("Only someone who can run agents on this machine can move it or decline."))}
        </RequestNote>
      ) : null}
      {options.length > 0 || linkable.length > 0 ? (
        <GroupedSection title={m(msg("Machine"))}>
          {[
            ...options.map((option) => (
              <ChoiceRow
                key={option.environmentId}
                label={option.label}
                {...(option.reason === null ? {} : { description: option.reason })}
                selected={chosen?.environmentId === option.environmentId}
                disabled={
                  busy !== null ||
                  !canMove ||
                  (handoffOptionUnanswered(option)
                    ? targetsResult.waiting
                    : option.reason !== null && !option.projectSelectionRequired)
                }
                dimmed={handoffOptionUnanswered(option)}
                onPress={() => {
                  // Asks again; once it answers, the row can be picked.
                  if (handoffOptionUnanswered(option)) refreshTargets();
                  else setPicked(option.environmentId);
                }}
              />
            )),
            ...linkable.map((machine) => (
              <ChoiceRow
                key={machine.environmentId}
                label={machine.label}
                description={m(msg("Not linked yet"))}
                selected={pickedLinkable?.environmentId === machine.environmentId}
                disabled={busy !== null || !canMove}
                onPress={() => setPicked(machine.environmentId)}
              />
            )),
          ]}
        </GroupedSection>
      ) : null}
      {pickedLinkable !== undefined && !mayLink ? (
        <RequestNote>
          {m(
            msg`This device may not create a link on ${{ machine: pickedLinkable.label }}. Link it from Settings on a device that can.`,
          )}
        </RequestNote>
      ) : null}
      {toLink !== undefined ? (
        <>
          <RequestNote>
            {m(
              msg`This machine is not linked to ${{ machine: toLink.label }} yet. Moving the thread links them first, with a code this device creates there. Choose what agents here may do there.`,
            )}
          </RequestNote>
          <GroupedSection title={m(msg("What agents here may do there"))}>
            {LINK_ACCESS_CHOICES.filter((choice) => choice.access !== "read-only").map((choice) => (
              <ChoiceRow
                key={choice.access}
                label={m(choice.label)}
                description={m(choice.description)}
                selected={choice.access === access}
                disabled={busy !== null}
                onPress={() => setAccess(choice.access)}
              />
            ))}
          </GroupedSection>
        </>
      ) : null}
      {project.picker}
      {dirtyRepos.length > 0 ? (
        <GroupedSection>
          <View layout={{ padding: 14, gap: 10 }}>
            <Text fontSize={13} lineHeight={18} color={theme.foreground}>
              {dirtyTrackedRepositoriesNotice(dirtyRepos, m)}
            </Text>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <View layout={{ flex: 1 }}>
                <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
                  {m(LEAVE_DIRTY_TRACKED_REPOSITORIES_LABEL)}
                </Text>
              </View>
              <Switch
                accessibilityTitle={m(LEAVE_DIRTY_TRACKED_REPOSITORIES_LABEL)}
                value={leaveDirtyBehind}
                disabled={busy !== null || !canMove}
                onChange={(checked) => setLeaveDirtyBehindFor(checked ? dirtyKey : null)}
              />
            </View>
            <Button
              label={m(RECHECK_DIRTY_TRACKED_REPOSITORIES_LABEL)}
              tone="secondary"
              compact
              disabled={busy !== null || !canMove || targetsResult.waiting}
              onPress={refreshTargets}
            />
          </View>
        </GroupedSection>
      ) : null}
      {needsProject && project.picker === null && project.clone === undefined ? (
        <RequestNote>
          {chosen?.reason ?? m(msg("No project is available on this machine."))}
        </RequestNote>
      ) : null}
      <Button
        label={
          busy === "move"
            ? m(msg("Moving…"))
            : project.clone
              ? m(msg("Add project and move"))
              : toLink === undefined
                ? m(msg("Move"))
                : m(msg("Link and move"))
        }
        tone="primary"
        fullWidth
        disabled={
          busy !== null ||
          outboxWaiting ||
          dirtyBlocked ||
          !canMove ||
          target === undefined ||
          (needsProject && !project.projectId && !project.clone)
        }
        onPress={() => {
          if (toLink !== undefined) void linkAndMove(toLink);
          else if (project.clone) project.clone();
          else if (chosen !== undefined) {
            void answer("move", () =>
              move(chosen.environmentId, project.projectId ?? suggestedProject),
            );
          }
        }}
      />
      <Button
        label={m(msg("Not now"))}
        tone="text"
        fullWidth
        disabled={busy !== null || !canMove}
        onPress={() =>
          void answer("decline", () =>
            runAtomCommand(
              appAtomRegistry,
              threadHandoffEnvironment.cancel,
              {
                environmentId: props.environmentId,
                input: { threadId: item.threadId, turnItemId: item.id },
              },
              { reportFailure: false },
            ),
          )
        }
      />
    </Card>
  );
}
