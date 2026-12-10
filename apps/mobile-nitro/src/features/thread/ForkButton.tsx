import { useAtomValue } from "@effect/atom-react";
import { resolveV2ItemSupport } from "@t3tools/client-runtime/state/item-support";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import {
  type OrchestrationV2ProjectedTurnItem,
  type RunId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { memo, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { m as mNow } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic, showAlert } from "../../ui/uikit.ts";

const SHELL_WAIT_MS = 2_000;

/** Resolves true once a thread this client just created, such as a fork, reaches its state. */
function waitForThreadShell(ref: ScopedThreadRef): Promise<boolean> {
  const atom = environmentThreadShells.threadShellAtom(ref);
  if (appAtomRegistry.get(atom) !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(ready);
    };
    const timer = setTimeout(() => finish(false), SHELL_WAIT_MS);
    const unsubscribe = appAtomRegistry.subscribe(atom, (shell) => {
      if (shell !== null) finish(true);
    });
  });
}

const forkingThreadKeys = new Set<string>();

function forkKey(ref: ScopedThreadRef): string {
  return `${ref.environmentId}:${ref.threadId}`;
}

export function isForkingThread(ref: ScopedThreadRef): boolean {
  return forkingThreadKeys.has(forkKey(ref));
}

export async function forkThreadFromRun(input: {
  readonly threadRef: ScopedThreadRef;
  readonly sourceThreadId: ThreadId;
  readonly runId: RunId;
  readonly navigation: Pick<StackNavigationProp<DetailRoutes>, "isFocused" | "push">;
}): Promise<void> {
  const key = forkKey(input.threadRef);
  if (forkingThreadKeys.has(key)) return;
  forkingThreadKeys.add(key);
  const { environmentId } = input.threadRef;
  const targetThreadId = ThreadId.make(randomUUID());
  const sourceTitle =
    appAtomRegistry.get(environmentThreadShells.threadShellAtom(input.threadRef))?.title ??
    mNow(msg("Thread"));
  const title = mNow(msg`${{ title: sourceTitle }} fork`);
  impactHaptic();
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.forkFromRun, {
    environmentId,
    input: {
      sourceThreadId: input.sourceThreadId,
      targetThreadId,
      runId: input.runId,
      title,
      creationSource: "mobile",
    },
  });
  if (isAtomCommandInterrupted(result)) {
    forkingThreadKeys.delete(key);
    return;
  }
  if (result._tag !== "Success") {
    forkingThreadKeys.delete(key);
    void showAlert(
      mNow(msg("Could not confirm fork")),
      mNow(msg("Reconnect and check the thread list before trying again.")),
    );
    return;
  }
  const ready = await waitForThreadShell({ environmentId, threadId: targetThreadId });
  forkingThreadKeys.delete(key);
  if (!ready) {
    void showAlert(
      mNow(msg("Fork created")),
      mNow(
        msg(
          "Its thread data did not reach this client. Reconnect and try opening it from the thread list.",
        ),
      ),
    );
    return;
  }
  if (!input.navigation.isFocused()) return;
  input.navigation.push("Thread", { environmentId, threadId: targetThreadId, title, subtitle: "" });
}

const FORK_BUTTON_LAYOUT = {
  width: 30,
  height: 30,
  alignItems: "center",
  justifyContent: "center",
} as const;
const SPINNER_LAYOUT = { width: 16, height: 16 } as const;

/** apps/mobile's AssistantForkButton: a new thread that starts from this response. */
export const ForkButton = memo(function ForkButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { projectedItem, threadRef } = props;
  const sourceRef = useMemo(
    () =>
      projectedItem.sourceThreadId === threadRef.threadId
        ? threadRef
        : { environmentId: threadRef.environmentId, threadId: projectedItem.sourceThreadId },
    [threadRef, projectedItem.sourceThreadId],
  );
  const canFork = useAtomValue(environmentThreadDetails.threadAtom(sourceRef), (scoped) =>
    canForkProjectedAssistantItem({
      projectedItem,
      capabilities:
        scoped === null
          ? undefined
          : resolveV2ItemSupport(scoped.projection, projectedItem.sourceItemId).providerSession
              ?.capabilities,
    }),
  );
  const [busy, setBusy] = useState(false);
  const runId = projectedItem.item.runId;
  if (!canFork || runId === null) return null;

  const fork = async () => {
    setBusy(true);
    await forkThreadFromRun({
      threadRef: props.threadRef,
      sourceThreadId: projectedItem.sourceThreadId,
      runId,
      navigation,
    });
    setBusy(false);
  };

  return (
    <Pressable
      onPress={() => {
        if (!busy) void fork();
      }}
      layout={FORK_BUTTON_LAYOUT}
    >
      {busy ? (
        <ActivityIndicator layout={SPINNER_LAYOUT} />
      ) : (
        <Icon name="arrow.triangle.branch" size={13} color={theme.iconSubtle} />
      )}
    </Pressable>
  );
});
