import { useAtomValue } from "@effect/atom-react";
import { resolveV2ItemSupport } from "@t3tools/client-runtime/state/item-support";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { memo, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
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
import { canRenderForkButton } from "./forkButton.logic.ts";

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
  /** Precomputed from the current thread's projection to avoid per-row threadAtom subscriptions. */
  readonly canFork?: boolean | undefined;
}) {
  const canOperate = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  if (
    !canRenderForkButton({
      canOperate,
      canFork: props.canFork,
      runId: props.projectedItem.item.runId,
    })
  ) {
    return null;
  }
  if (props.canFork !== undefined) {
    return <ForkButtonAction threadRef={props.threadRef} projectedItem={props.projectedItem} />;
  }
  return <SubscribedForkButton threadRef={props.threadRef} projectedItem={props.projectedItem} />;
});

function SubscribedForkButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const { projectedItem, threadRef } = props;
  const sourceRef = useMemo(
    () =>
      projectedItem.sourceThreadId === threadRef.threadId
        ? threadRef
        : { environmentId: threadRef.environmentId, threadId: projectedItem.sourceThreadId },
    [threadRef, projectedItem.sourceThreadId],
  );
  const canFork = useAtomValue(environmentThreadDetails.quietThreadAtom(sourceRef), (scoped) =>
    canForkProjectedAssistantItem({
      projectedItem,
      capabilities:
        scoped === null
          ? undefined
          : resolveV2ItemSupport(scoped.projection, projectedItem.sourceItemId).providerSession
              ?.capabilities,
    }),
  );
  if (!canFork || projectedItem.item.runId === null) return null;
  return <ForkButtonAction threadRef={threadRef} projectedItem={projectedItem} />;
}

function ForkButtonAction(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { projectedItem } = props;
  const { fork, busy } = useForkFromRun(props.threadRef);
  const runId = projectedItem.item.runId;
  if (runId === null) return null;

  return (
    <Pressable
      onPress={() => {
        void fork({ sourceThreadId: projectedItem.sourceThreadId, runId });
      }}
      disabled={busy}
      accessibilityTitle={m(msg("Fork from this response"))}
      layout={FORK_BUTTON_LAYOUT}
    >
      {busy ? (
        <ActivityIndicator layout={SPINNER_LAYOUT} />
      ) : (
        <Icon name="arrow.triangle.branch" size={13} color={theme.iconSubtle} />
      )}
    </Pressable>
  );
}

export function useForkFromRun(threadRef: ScopedThreadRef) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [busy, setBusy] = useState(false);
  const fork = async ({ sourceThreadId, runId }: { sourceThreadId: ThreadId; runId: RunId }) => {
    if (busy) return;
    const { environmentId } = threadRef;
    const targetThreadId = ThreadId.make(randomUUID());
    const sourceTitle =
      appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef))?.title ??
      mNow(msg("Thread"));
    const title = mNow(msg`${{ title: sourceTitle }} fork`);
    setBusy(true);
    impactHaptic();
    const result = await runAtomCommand(appAtomRegistry, threadEnvironment.forkFromRun, {
      environmentId,
      input: {
        sourceThreadId,
        targetThreadId,
        runId,
        title,
        creationSource: "mobile",
      },
    });
    if (isAtomCommandInterrupted(result)) {
      setBusy(false);
      return;
    }
    if (result._tag !== "Success") {
      setBusy(false);
      void showAlert(
        mNow(msg("Could not confirm fork")),
        mNow(msg("Reconnect and check the thread list before trying again.")),
      );
      return;
    }
    const ready = await waitForThreadShell({ environmentId, threadId: targetThreadId });
    setBusy(false);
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
    // Each thread is its own route here, so losing focus covers switching chats in the split view.
    if (!navigation.isFocused()) return;
    navigation.push("Thread", { environmentId, threadId: targetThreadId, title, subtitle: "" });
  };

  return { fork, busy };
}
