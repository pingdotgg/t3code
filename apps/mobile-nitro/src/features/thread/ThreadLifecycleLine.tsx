import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  presentThreadLifecycle,
  type ThreadLifecyclePresentation,
} from "@t3tools/client-runtime/state/thread-notices";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useMemo, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { useNowAfter } from "../../state/threadList.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { unsettleThread, unsnoozeThread } from "../home/threadListActions.ts";

/** The open thread's snoozed, settled or just woken state; null for any other. */
export function useThreadLifecycle(threadRef: ScopedThreadRef): ThreadLifecyclePresentation | null {
  const m = useMessages();
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const configLoaded = useAtomValue(
    serverEnvironment.configValueAtom(threadRef.environmentId),
    (config) => config !== null,
  );
  const nowMs = useNowAfter(shell?.snoozedUntil ? Date.parse(shell.snoozedUntil) : null);
  return useMemo(
    () =>
      shell === null || !configLoaded
        ? null
        : presentThreadLifecycle(shell, new Date(nowMs).toISOString(), m),
    [shell, configLoaded, nowMs, m],
  );
}

async function dismissWake(threadRef: ScopedThreadRef, wokeAt: string | null) {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.visit,
    {
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, visitedAt: wokeAt ?? new Date().toISOString() },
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

/** apps/mobile's ThreadStatusLine for the thread's lifecycle: it closes the feed with its action. */
export function ThreadLifecycleLine(props: {
  readonly threadRef: ScopedThreadRef;
  readonly lifecycle: ThreadLifecyclePresentation;
}) {
  const theme = useTheme();
  const { threadRef, lifecycle } = props;
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const [pending, setPending] = useState(false);
  const run = async () => {
    const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef));
    if (pending || shell === null) return;
    setPending(true);
    if (lifecycle.state === "snoozed") await unsnoozeThread(shell);
    else if (lifecycle.state === "settled") await unsettleThread(shell);
    else await dismissWake(threadRef, lifecycle.wokeAt);
    setPending(false);
  };
  const disabled = pending || !canOperate;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 32,
        paddingLeft: 20,
        paddingRight: 16,
        paddingTop: 4,
        paddingBottom: 12,
      }}
    >
      <Icon
        name={lifecycle.state === "settled" ? "checkmark.circle" : "alarm"}
        size={13}
        color={theme.iconSubtle}
      />
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        layout={{ flexShrink: 1 }}
      >
        {lifecycle.label}
      </Text>
      <Text fontSize={12} color={theme.muted}>
        ·
      </Text>
      <Pressable
        disabled={disabled}
        onPress={() => void run()}
        layout={{ minHeight: 32, justifyContent: "center" }}
        style={{ opacity: disabled ? 0.5 : 1 }}
      >
        <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
          {pending ? lifecycle.pendingLabel : lifecycle.actionLabel}
        </Text>
      </Pressable>
    </View>
  );
}
