import { mSource, useMessages, T, msg, useGT } from "gt-react";
import { describeAccountSwitch } from "@t3tools/client-runtime/cloud";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { MessageResolver } from "~/i18n/messages";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type EnvironmentProvisionSwitchAccountInput,
  type OrchestrationV2LimitRecovery,
  type OrchestrationV2LimitRecoveryUpdate,
  type RunId,
} from "@t3tools/contracts";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { limitRecoveryOwnsSnooze } from "@t3tools/client-runtime/state/thread-execution";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import { GaugeIcon } from "lucide-react";
import { useState } from "react";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { OpenAI } from "../Icons";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { Button, InlineButton } from "../ui/button";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { copyAdminRequest } from "./ThreadErrorBanner";

type RecoveryProps = {
  runId: RunId;
  errorCode: string | null;
  resetAt: string | null;
  isRetry: boolean;
  stoppedAt: string;
  settled: boolean;
  requestPending: boolean;
  snoozedUntil: string | null;
  recovery: OrchestrationV2LimitRecovery | null;
  timestampFormat: TimestampFormat;
  resetPassed?: boolean;
  displayPassed?: boolean;
  onChange: (recovery: OrchestrationV2LimitRecoveryUpdate) => Promise<void>;
  /** The host request that moves this chat onto another account; null off a cloud box. */
  accountSwitch: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentProvisionSwitchAccountInput;
  } | null;
  /** Whether the chat may move to a fallback model; null while there is none to move to. */
  modelFallback: {
    readonly allowed: boolean;
    readonly onChange: (allowed: boolean) => Promise<void>;
  } | null;
};

function parseEpochMs(isoDate: string | null): number | null {
  if (isoDate === null) return null;
  const parsed = Date.parse(isoDate);
  return Number.isFinite(parsed) ? parsed : null;
}

function limitRecoveryScheduleState(
  props: Pick<
    RecoveryProps,
    "runId" | "resetAt" | "stoppedAt" | "settled" | "requestPending" | "recovery" | "snoozedUntil"
  >,
) {
  // The server refuses recovery changes while a request is pending.
  const canSchedule =
    !props.settled &&
    !props.requestPending &&
    props.resetAt !== null &&
    Date.parse(props.resetAt) > Date.parse(props.stoppedAt);
  const resumes =
    canSchedule &&
    props.recovery?.runId === props.runId &&
    props.recovery.resetAt === props.resetAt &&
    props.recovery.autoResume;
  const displayAt =
    resumes &&
    props.resetAt &&
    props.snoozedUntil &&
    Date.parse(props.snoozedUntil) > Date.parse(props.resetAt)
      ? props.snoozedUntil
      : props.resetAt;
  return { canSchedule, resumes, displayAt };
}

export function useUsageLimitRecoveryBannerItem(
  props: RecoveryProps | null,
  providedResolve?: MessageResolver,
): ComposerBannerStackItem | null {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const displayAt = props === null ? null : limitRecoveryScheduleState(props).displayAt;
  const resetPassed = useDeadlinePassed(props === null ? null : parseEpochMs(props.resetAt));
  const displayPassed = useDeadlinePassed(parseEpochMs(displayAt));
  if (props === null) return null;
  return usageLimitRecoveryBannerItem({ ...props, resetPassed, displayPassed }, resolve);
}

function usageLimitRecoveryBannerItem(
  props: RecoveryProps,
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { runId, errorCode, resetAt, timestampFormat } = props;
  const { canSchedule, resumes, displayAt } = limitRecoveryScheduleState(props);
  const resetAtMs = parseEpochMs(resetAt);
  const displayAtMs = parseEpochMs(displayAt);
  const resetPassed = props.resetPassed ?? (resetAtMs !== null && resetAtMs <= Date.now());
  const displayPassed = props.displayPassed ?? (displayAtMs !== null && displayAtMs <= Date.now());
  const workspaceLimit = errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || errorCode === CHATGPT_USAGE_LIMIT_CODE;
  const recoveryActions =
    canSchedule || props.accountSwitch !== null || props.modelFallback !== null ? (
      <RecoveryActions key={`${runId}:${resetAt}`} canSchedule={canSchedule} {...props} />
    ) : null;
  const resumesUpcoming = resumes && !displayPassed;
  const shownAt = resumesUpcoming ? displayAt : resetAt;
  const formattedTime = shownAt
    ? formatUpcomingTimestamp(shownAt, timestampFormat, undefined, undefined, resolve)
    : null;
  const resetDescription =
    props.isRetry && displayPassed
      ? resolve(msg("Waiting to retry"))
      : formattedTime !== null
        ? resumesUpcoming
          ? resolve(msg`Resumes ${{ time: formattedTime }}`)
          : resetPassed
            ? resolve(msg`Reset ${{ time: formattedTime }}`)
            : resolve(msg`Resets ${{ time: formattedTime }}`)
        : resolve(msg("Reset time unavailable; retry manually"));
  if (!chatGptLimit) {
    return {
      id: `usage-limit-recovery:${runId}`,
      variant: "warning",
      group: "environment",
      icon: <GaugeIcon />,
      title: resolve(msg("Usage limit reached")),
      description: resetDescription,
      actions: recoveryActions,
    };
  }
  // OpenAI's partner guidelines specify this ChatGPT notice and its actions.
  return {
    id: `usage-limit-recovery:${runId}`,
    variant: "warning",
    group: "environment",
    icon: <OpenAI aria-hidden="true" />,
    title: resolve(msg("ChatGPT usage limit reached")),
    description: workspaceLimit
      ? resolve(
          msg("You've reached your workspace's limit for using your ChatGPT plan in other apps."),
        )
      : resetDescription,
    actions: (
      <>
        {workspaceLimit && props.isRetry && resumes ? (
          <span className="text-muted-foreground">{resetDescription}</span>
        ) : null}
        {recoveryActions}
        {workspaceLimit ? (
          <Button size="xs" variant="ghost" onClick={copyAdminRequest}>
            <T>Copy request for admin</T>
          </Button>
        ) : (
          <ChatGptUsageButton size="xs" variant="ghost" />
        )}
      </>
    ),
  };
}

function RecoveryActions({
  runId,
  resetAt,
  recovery,
  snoozedUntil,
  onChange,
  accountSwitch,
  modelFallback,
  canSchedule,
}: RecoveryProps & { canSchedule: boolean }) {
  const switchAccount = useAtomCommand(serverEnvironment.switchProvisionedAccount, {
    reportFailure: false,
  });
  const m = useMessages();
  const gt = useGT();
  const [pendingAction, setPendingAction] = useState<"resume" | "snooze" | "fallback" | null>(null);
  const pending = pendingAction !== null;
  const [switching, setSwitching] = useState(false);

  const scheduled =
    recovery?.runId === runId && recovery.resetAt === resetAt && recovery.autoResume;
  // The server leaves snoozedUntil in place after the timer wakes the thread,
  // so a snooze whose reset has passed is no longer active.
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const snoozed =
    limitRecoveryOwnsSnooze({ runId, resetAt, recovery, snoozedUntil }) && !resetPassed;
  async function toggle(action: "resume" | "snooze") {
    if (resetAt === null) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not snooze thread")),
        description: m(msg("The reset time has passed. Retry the thread manually.")),
      });
      // The deadline timer can lag after a throttled tab or sleep; disable now.
      deadlineStore(Date.parse(resetAt)).refresh();
      return;
    }
    setPendingAction(action);
    try {
      await onChange({
        runId,
        resetAt,
        ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title:
          action === "resume"
            ? m(msg("Could not change auto-resume"))
            : m(msg("Could not snooze thread")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    }
    setPendingAction(null);
  }
  async function setModelFallback(allowed: boolean) {
    if (modelFallback === null) return;
    setPendingAction("fallback");
    try {
      await modelFallback.onChange(allowed);
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: m(msg("Could not update fallback models")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
    }
    setPendingAction(null);
  }
  // Failures go to a toast: inline errors would widen the actions column and crush the title.
  async function moveToAnotherAccount() {
    if (accountSwitch === null) return;
    setSwitching(true);
    const result = await switchAccount(accountSwitch);
    setSwitching(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const cause = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Could not switch accounts")),
        description: thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")),
      });
      return;
    }
    const { switched, title, description } = describeAccountSwitch(result.value, m);
    toastManager.add({ type: switched ? "success" : "error", title, description });
  }
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
      {canSchedule ? (
        <InlineButton
          touchTarget="padded"
          disabled={pending || switching}
          onClick={() => void toggle("resume")}
        >
          {pendingAction === "resume"
            ? gt`Saving...`
            : scheduled
              ? gt`Cancel auto-resume`
              : resetPassed
                ? gt`Resume now`
                : gt`Resume at reset`}
        </InlineButton>
      ) : null}
      {canSchedule ? (
        <InlineButton
          touchTarget="padded"
          disabled={pending || switching || (!snoozed && resetPassed)}
          onClick={() => void toggle("snooze")}
        >
          {pendingAction === "snooze"
            ? gt`Saving...`
            : snoozed
              ? gt`Wake now`
              : gt`Snooze until reset`}
        </InlineButton>
      ) : null}
      {accountSwitch !== null ? (
        <InlineButton
          touchTarget="padded"
          disabled={pending || switching}
          onClick={() => void moveToAnotherAccount()}
        >
          {switching ? gt`Switching...` : gt`Switch account`}
        </InlineButton>
      ) : null}
      {modelFallback !== null ? (
        <InlineButton
          touchTarget="padded"
          disabled={pending || switching}
          onClick={() => void setModelFallback(!modelFallback.allowed)}
        >
          {modelFallback.allowed ? gt`Keep on this model` : gt`Allow fallback models`}
        </InlineButton>
      ) : null}
    </span>
  );
}
