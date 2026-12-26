import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadLimitRecoveryOwnsSnooze } from "@t3tools/client-runtime/state/thread-execution";
import {
  effectiveSnoozed,
  isIndefiniteSnooze,
  isThreadWokeUnseen,
  snoozeWakeLabel,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/server.ts";
import {
  environmentServerConfigsAtom,
  useNowAfter,
  useThreadListNow,
} from "../../state/threadList.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { unsettleThread, unsnoozeThread } from "../home/threadListActions.ts";

export type ThreadLifecycle = "snoozed" | "settled" | "woke";

function threadLifecycle(thread: EnvironmentThreadShell, nowMs: number): ThreadLifecycle | null {
  const now = new Date(nowMs).toISOString();
  // The usage-limit recovery card shows that snooze and its Wake now.
  if (effectiveSnoozed(thread, { now }) && !threadLimitRecoveryOwnsSnooze(thread, nowMs)) {
    return "snoozed";
  }
  const settled = thread.settledOverride === "settled";
  if (settled) return "settled";
  return isThreadWokeUnseen({
    wokeAt: threadWokeAt(thread, { now }),
    settled,
    lastVisitedAt: thread.lastVisitedAt,
    latestRunCompletedAt: thread.latestRun?.completedAt ?? null,
  })
    ? "woke"
    : null;
}

/** The state that closes the thread's feed, as apps/mobile's lifecycle status line. */
export function useThreadLifecycle(threadRef: ScopedThreadRef): ThreadLifecycle | null {
  const shellAtom = environmentThreadShells.threadShellAtom(threadRef);
  const wakeMs = useAtomValue(shellAtom, (shell) =>
    shell?.snoozedUntil ? Date.parse(shell.snoozedUntil) : Number.NaN,
  );
  const nowMs = useNowAfter(Number.isNaN(wakeMs) ? null : wakeMs);
  const configLoaded = useAtomValue(environmentServerConfigsAtom, (configs) =>
    configs.has(threadRef.environmentId),
  );
  return useAtomValue(shellAtom, (shell) =>
    shell && configLoaded ? threadLifecycle(shell, nowMs) : null,
  );
}

const ROW_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
  paddingLeft: 16,
  paddingRight: 16,
  paddingTop: 4,
  paddingBottom: 12,
} as const;
const ACTION_LAYOUT = { minHeight: 32, justifyContent: "center" } as const;

export function ThreadLifecycleRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly lifecycle: ThreadLifecycle;
}) {
  const { threadRef, lifecycle } = props;
  const theme = useTheme();
  const m = useMessages();
  const shellAtom = environmentThreadShells.threadShellAtom(threadRef);
  const snoozedUntil = useAtomValue(shellAtom, (shell) => shell?.snoozedUntil ?? null);
  const now = useThreadListNow([{ snoozedUntil }]);
  // Settle and snooze queue offline, so they stay available until the host refuses.
  const triageDenied = useEnvironmentScopeDenied(
    threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const [pending, setPending] = useState(false);
  const disabled = (lifecycle === "woke" ? !canOperate : triageDenied) || pending;

  const run = async () => {
    const thread = appAtomRegistry.get(shellAtom);
    if (disabled || !thread) return;
    setPending(true);
    if (lifecycle === "snoozed") await unsnoozeThread(thread);
    else if (lifecycle === "settled") await unsettleThread(thread);
    else {
      const visitedAt = new Date().toISOString();
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.visit,
        {
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            visitedAt: threadWokeAt(thread, { now: visitedAt }) ?? visitedAt,
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        alert(
          mNow(msg("Could not update thread")),
          errorDisplayMessage(squashAtomCommandFailure(result), mNow) ?? mNow(msg("Try again.")),
        );
      }
    }
    setPending(false);
  };

  const wake =
    lifecycle === "snoozed" &&
    snoozedUntil !== null &&
    !isIndefiniteSnooze(snoozedUntil) &&
    Date.parse(snoozedUntil) > Date.parse(now)
      ? snoozeWakeLabel(snoozedUntil, { now }, m)
      : null;
  const label =
    lifecycle === "snoozed"
      ? wake === null
        ? m(msg({ context: "thread state" })`Snoozed`)
        : m(msg`Snoozed, ${{ time: wake }} left`)
      : lifecycle === "settled"
        ? m(msg({ context: "thread state" })`Settled`)
        : m(msg("Woke from snooze"));
  const actionLabel =
    lifecycle === "snoozed"
      ? m(msg("Wake now"))
      : lifecycle === "settled"
        ? m(msg({ context: "verb, thread action" })`Un-settle`)
        : m(msg("Dismiss"));
  const pendingLabel =
    lifecycle === "snoozed"
      ? m(msg("Waking..."))
      : lifecycle === "settled"
        ? m(msg("Un-settling..."))
        : m(msg("Dismissing..."));

  return (
    <View layout={ROW_LAYOUT}>
      <Icon
        name={lifecycle === "settled" ? "checkmark.circle" : "alarm"}
        size={13}
        color={theme.iconSubtle}
      />
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flexShrink: 1 }}
      >
        {label}
      </Text>
      <Text fontSize={12} color={theme.muted}>
        ·
      </Text>
      <Pressable
        onPress={() => void run()}
        disabled={disabled}
        layout={ACTION_LAYOUT}
        style={{ opacity: disabled ? 0.5 : 1 }}
      >
        <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
          {pending ? pendingLabel : actionLabel}
        </Text>
      </Pressable>
    </View>
  );
}
