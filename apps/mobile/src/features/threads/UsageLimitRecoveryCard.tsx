import { useAtomValue } from "@effect/atom-react";
import { describeAccountSwitch } from "@t3tools/client-runtime/cloud";
import { connectionBox } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  limitRecoveryOwnsSnooze,
  threadLimitNoticeResetAt,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_USAGE_URL,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import * as Clipboard from "expo-clipboard";
import { useMessages, T, useGT } from "gt-react-native";
import { useCallback, useState } from "react";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { environmentCatalog } from "../../connection/catalog";
import { useDeadlinePassed, useNowAfter } from "../../lib/clock";
import { notifyClipboardWriteStart } from "../../lib/clipboardWriteObserver";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export function UsageLimitRecoveryCard({
  thread,
  environmentId,
}: {
  thread: EnvironmentThreadShell;
  environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const gt = useGT();
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata);
  const switchAccount = useAtomCommand(serverEnvironment.switchProvisionedAccount, {
    reportFailure: false,
  });
  // Only a cloud box's host can move its chat onto another account.
  const boxManagerId = useAtomValue(
    environmentCatalog.catalogValueAtom,
    useCallback(
      (catalog: EnvironmentCatalogState) => {
        const target = catalog.entries.get(environmentId)?.target;
        return target === undefined ? null : (connectionBox(target)?.managerId ?? null);
      },
      [environmentId],
    ),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [switchedNotice, setSwitchedNotice] = useState<string | null>(null);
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
  const [copied, setCopied] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const code = thread.runtime?.lastErrorCode;
  // OpenAI's partner guidelines specify the ChatGPT notice and its action.
  const workspaceLimit = code === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || code === CHATGPT_USAGE_LIMIT_CODE;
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
  const resetDate = shownAt
    ? new Date(shownAt).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : null;
  const resetText = retryPending
    ? gt`Waiting to retry.`
    : resetDate === null
      ? null
      : resumesUpcoming
        ? gt`Resumes ${{ date: resetDate }}.`
        : resetPassed
          ? gt`Reset ${{ date: resetDate }}.`
          : gt`Resets ${{ date: resetDate }}.`;
  const snoozed =
    limitRecoveryOwnsSnooze({
      runId,
      resetAt,
      recovery,
      snoozedUntil: thread.snoozedUntil,
    }) && !resetPassed;
  async function toggle(action: "resume" | "snooze") {
    if (!resetAt || !runId || !canSchedule) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      setError(gt`The reset time has passed. Retry the thread manually.`);
      return;
    }
    setPending(true);
    setError(null);
    const result = await updateMetadata({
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
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(errorDisplayMessage(cause, m) ?? gt`Could not change limit recovery.`);
    }
  }
  async function moveToAnotherAccount() {
    if (boxManagerId === null) return;
    setSwitching(true);
    setError(null);
    setSwitchedNotice(null);
    const result = await switchAccount({
      environmentId: boxManagerId,
      input: { environmentId, threadId: thread.id },
    });
    setSwitching(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const cause = squashAtomCommandFailure(result);
      setError(errorDisplayMessage(cause, m) ?? gt`Could not switch accounts.`);
      return;
    }
    const { switched, title, description } = describeAccountSwitch(result.value, m);
    if (switched) setSwitchedNotice(`${title}. ${description}`);
    else setError(description);
  }
  const action = workspaceLimit
    ? {
        label: gt`Copy request for admin`,
        role: "button" as const,
        run: () => {
          setError(null);
          setCopied(false);
          setActionPending(true);
          notifyClipboardWriteStart();
          void Clipboard.setStringAsync(CHATGPT_WORKSPACE_ADMIN_REQUEST)
            .then(
              () => setCopied(true),
              () => setError(gt`Could not copy the request. Try again.`),
            )
            .finally(() => setActionPending(false));
        },
      }
    : {
        label: gt`Manage usage`,
        role: "link" as const,
        run: () => {
          setError(null);
          setActionPending(true);
          void tryOpenExternalUrl(CHATGPT_USAGE_URL)
            .then((opened) => {
              if (!opened)
                setError(gt`Could not open ChatGPT. Go to chatgpt.com → Settings → Usage.`);
            })
            .finally(() => setActionPending(false));
        },
      };
  return (
    <View
      accessibilityRole={chatGptLimit ? "alert" : undefined}
      className="mx-3 mb-2 flex-row gap-2 rounded-xl border border-warning-foreground/25 bg-screen p-3"
    >
      {chatGptLimit ? (
        <View className="pt-0.5">
          <ProviderIcon provider="codex" size={16} />
        </View>
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        {chatGptLimit ? (
          <Text className="text-sm font-t3-medium text-foreground">
            <T>ChatGPT usage limit reached</T>
          </Text>
        ) : null}
        <Text
          className={
            chatGptLimit ? "text-sm text-foreground-muted" : "text-sm text-warning-foreground"
          }
        >
          {workspaceLimit
            ? copied
              ? gt`Request copied. Send it to your workspace admin.`
              : gt`You've reached your workspace's limit for using your ChatGPT plan in other apps. Copy a request to ask your workspace admin for increased usage limits.`
            : chatGptLimit
              ? (resetText ?? gt`Review your usage settings in ChatGPT.`)
              : retryPending
                ? gt`Usage limit reached. Waiting to retry.`
                : resetDate !== null
                  ? resumesUpcoming
                    ? gt`Usage limit reached. Resumes ${{ date: resetDate }}.`
                    : resetPassed
                      ? gt`Usage limit reached. Reset ${{ date: resetDate }}.`
                      : gt`Usage limit reached. Resets ${{ date: resetDate }}.`
                  : gt`Usage limit reached. The provider did not report a reset time. Retry manually when your limit is available.`}
        </Text>
        {workspaceLimit && isRetry && resumes && resetText !== null ? (
          <Text className="text-sm text-foreground-muted">{resetText}</Text>
        ) : null}
        {chatGptLimit || canSchedule || boxManagerId !== null ? (
          // The margins cancel the 44pt touch height so the links sit 8pt under the text.
          <View className="-mb-3 -mt-2 flex-row flex-wrap gap-x-4">
            {chatGptLimit ? (
              <RecoveryAction
                label={action.label}
                role={action.role}
                disabled={actionPending || switching}
                onPress={action.run}
              />
            ) : null}
            {canSchedule ? (
              <>
                <RecoveryAction
                  label={
                    scheduled
                      ? gt`Cancel auto-resume`
                      : resetPassed
                        ? gt`Resume now`
                        : gt`Resume at reset`
                  }
                  disabled={pending || switching}
                  onPress={() => void toggle("resume")}
                />
                <RecoveryAction
                  label={snoozed ? gt`Wake now` : gt`Snooze until reset`}
                  disabled={pending || switching || (!snoozed && resetPassed)}
                  onPress={() => void toggle("snooze")}
                />
              </>
            ) : null}
            {boxManagerId !== null ? (
              <RecoveryAction
                label={switching ? gt`Switching...` : gt`Switch account`}
                disabled={pending || switching}
                onPress={() => void moveToAnotherAccount()}
              />
            ) : null}
          </View>
        ) : null}
        {switchedNotice ? <Text className="text-sm text-foreground">{switchedNotice}</Text> : null}
        {error ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function RecoveryAction(props: {
  readonly label: string;
  readonly role?: "button" | "link";
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole={props.role ?? "button"}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={{ left: 8, right: 8 }}
      onPress={props.onPress}
      className="min-h-11 justify-center active:opacity-70"
    >
      <Text
        className={
          props.disabled
            ? "text-sm font-t3-medium text-foreground-muted"
            : "text-sm font-t3-medium text-primary"
        }
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
