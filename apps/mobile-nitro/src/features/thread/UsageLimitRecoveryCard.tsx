import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  limitRecoveryOwnsSnooze,
  threadLimitNoticeResetAt,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_USAGE_URL,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, t3Platform } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useDeadlinePassed, useNowAfter } from "../../state/threadList.ts";
import { continueSubagentOnNextProvider } from "../../state/threadRun.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { continuableT3SubagentRunId } from "../settings/providerFallback.logic.ts";

const formatResetDate = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

/**
 * apps/mobile's UsageLimitRecoveryCard above the composer: a failed run's usage limit, with
 * auto-resume and snooze at the reported reset, and ChatGPT's own notice and action.
 */
export function UsageLimitRecoveryCard(props: {
  readonly thread: EnvironmentThreadShell;
  readonly environmentId: EnvironmentId;
  readonly canOperate?: boolean;
}) {
  if (props.thread.runtime?.status !== "failed" || !props.thread.latestRun?.runId) return null;
  return <UsageLimitRecoveryCardContent {...props} />;
}

function UsageLimitRecoveryCardContent(props: {
  readonly thread: EnvironmentThreadShell;
  readonly environmentId: EnvironmentId;
  readonly canOperate?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { thread, environmentId, canOperate = false } = props;
  const [pending, setPending] = useState(false);
  const [fallbackPending, setFallbackPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const runId = thread.latestRun?.runId;
  const recovery = thread.limitRecovery;
  const nowMs = useNowAfter(thread.snoozedUntil ? Date.parse(thread.snoozedUntil) : null);
  const resetAt = threadLimitNoticeResetAt(thread, nowMs);
  const canSchedule =
    thread.settledOverride !== "settled" &&
    resetAt !== null &&
    Date.parse(resetAt) >
      Date.parse(
        thread.latestRun?.completedAt ?? thread.latestRun?.requestedAt ?? thread.updatedAt,
      );
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const scheduled =
    recovery?.runId === runId && recovery?.resetAt === resetAt && recovery?.autoResume;
  const displayAt =
    canSchedule &&
    scheduled &&
    resetAt &&
    thread.snoozedUntil &&
    Date.parse(thread.snoozedUntil) > Date.parse(resetAt)
      ? thread.snoozedUntil
      : resetAt;
  const displayPassed = useDeadlinePassed(displayAt === null ? null : Date.parse(displayAt));
  const code = thread.runtime?.lastErrorCode;
  // OpenAI's partner guidelines specify the ChatGPT notice and its action.
  const workspaceLimit = code === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || code === CHATGPT_USAGE_LIMIT_CODE;
  const fallbackRunId = canOperate ? continuableT3SubagentRunId(thread.source) : null;
  if (
    thread.runtime?.status !== "failed" ||
    // Older servers report ChatGPT sharing limits as provider errors.
    (thread.runtime.lastErrorClass !== "usage_limit" && !chatGptLimit) ||
    !runId
  )
    return null;
  const resumes = canSchedule && scheduled;
  const resumesUpcoming = resumes && !displayPassed;
  const isRetry = resetAt !== (thread.runtime.usageLimitResetAt ?? null);
  const retryPending = displayPassed && isRetry;
  const shownAt = resumesUpcoming ? displayAt : resetAt;
  const resetDate = shownAt ? formatResetDate(shownAt) : null;
  const resetText = retryPending
    ? m(msg("Waiting to retry."))
    : resetDate === null
      ? null
      : resumesUpcoming
        ? m(msg`Resumes ${{ date: resetDate }}.`)
        : resetPassed
          ? m(msg`Reset ${{ date: resetDate }}.`)
          : m(msg`Resets ${{ date: resetDate }}.`);
  const snoozed =
    limitRecoveryOwnsSnooze({ runId, resetAt, recovery, snoozedUntil: thread.snoozedUntil }) &&
    !resetPassed;

  async function toggle(action: "resume" | "snooze") {
    if (!resetAt || !runId || !canSchedule) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      setError(mNow(msg("The reset time has passed. Retry the thread manually.")));
      return;
    }
    setPending(true);
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, threadEnvironment.updateMetadata, {
      environmentId,
      input: {
        threadId: thread.id,
        limitRecovery: {
          runId,
          resetAt,
          ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
        },
      },
    });
    setPending(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Could not change limit recovery.")),
      );
    }
  }

  async function handleContinueOnNextProvider() {
    if (!fallbackRunId || fallbackPending) return;
    setFallbackPending(true);
    setError(null);
    const result = await continueSubagentOnNextProvider({
      environmentId,
      threadId: thread.id,
      runId: fallbackRunId,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
    });
    setFallbackPending(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Could not continue subagent on the next provider.")),
      );
    }
  }

  const action = workspaceLimit
    ? {
        label: m(msg("Copy request for admin")),
        run: () => {
          setError(null);
          copyText(CHATGPT_WORKSPACE_ADMIN_REQUEST);
          setCopied(true);
        },
      }
    : {
        label: m(msg("Manage usage")),
        run: () => {
          setError(null);
          setActionPending(true);
          void t3Platform()
            .openURL(CHATGPT_USAGE_URL)
            .then((opened) => {
              if (!opened)
                setError(
                  mNow(msg("Could not open ChatGPT. Go to chatgpt.com → Settings → Usage.")),
                );
            })
            .finally(() => setActionPending(false));
        },
      };
  const message = workspaceLimit
    ? copied
      ? m(msg("Request copied. Send it to your workspace admin."))
      : m(
          msg(
            "You've reached your workspace's limit for using your ChatGPT plan in other apps. Copy a request to ask your workspace admin for increased usage limits.",
          ),
        )
    : chatGptLimit
      ? (resetText ?? m(msg("Review your usage settings in ChatGPT.")))
      : retryPending
        ? m(msg("Usage limit reached. Waiting to retry."))
        : resetDate !== null
          ? resumesUpcoming
            ? m(msg`Usage limit reached. Resumes ${{ date: resetDate }}.`)
            : resetPassed
              ? m(msg`Usage limit reached. Reset ${{ date: resetDate }}.`)
              : m(msg`Usage limit reached. Resets ${{ date: resetDate }}.`)
          : m(
              msg(
                "Usage limit reached. The provider did not report a reset time. Retry manually when your limit is available.",
              ),
            );

  return (
    <View
      layout={{ flexDirection: "row", gap: 8, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: colorWithAlpha(theme.warningForeground, 0x40 / 255),
        cornerRadius: 12,
      }}
    >
      {chatGptLimit ? (
        <View layout={{ paddingTop: 2 }}>
          <ProviderIcon driver="codex" size={16} />
        </View>
      ) : null}
      <View layout={{ flex: 1, gap: 4 }}>
        {chatGptLimit ? (
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg("ChatGPT usage limit reached"))}
          </Text>
        ) : null}
        <Text fontSize={14} color={chatGptLimit ? theme.muted : theme.warningForeground}>
          {message}
        </Text>
        {workspaceLimit && isRetry && resumes && resetText !== null ? (
          <Text fontSize={14} color={theme.muted}>
            {resetText}
          </Text>
        ) : null}
        {chatGptLimit || canSchedule || fallbackRunId !== null ? (
          // The margins cancel the 44 pt touch height so the links sit 8 pt under the text.
          <View
            layout={{
              flexDirection: "row",
              flexWrap: "wrap",
              columnGap: 16,
              marginTop: -8,
              marginBottom: -12,
            }}
          >
            {fallbackRunId !== null ? (
              <RecoveryAction
                label={
                  fallbackPending ? m(msg("Continuing…")) : m(msg("Continue on next provider"))
                }
                disabled={pending || fallbackPending}
                onPress={() => void handleContinueOnNextProvider()}
              />
            ) : null}
            {chatGptLimit ? (
              <RecoveryAction label={action.label} disabled={actionPending} onPress={action.run} />
            ) : null}
            {canSchedule ? (
              <>
                <RecoveryAction
                  label={
                    scheduled
                      ? m(msg("Cancel auto-resume"))
                      : resetPassed
                        ? m(msg("Resume now"))
                        : m(msg("Resume at reset"))
                  }
                  disabled={pending || fallbackPending}
                  onPress={() => void toggle("resume")}
                />
                <RecoveryAction
                  label={snoozed ? m(msg("Wake now")) : m(msg("Snooze until reset"))}
                  disabled={pending || fallbackPending || (!snoozed && resetPassed)}
                  onPress={() => void toggle("snooze")}
                />
              </>
            ) : null}
          </View>
        ) : null}
        {error ? (
          <Text fontSize={14} color={theme.danger}>
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function RecoveryAction(props: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      layout={{ minHeight: 44, justifyContent: "center" }}
    >
      <Text
        fontSize={14}
        fontWeight="medium"
        color={props.disabled ? theme.muted : theme.primaryText}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
