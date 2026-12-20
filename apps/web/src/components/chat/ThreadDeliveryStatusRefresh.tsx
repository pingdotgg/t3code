import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createThreadDeliveryStatusRefresh } from "@t3tools/client-runtime/state/thread-delivery-status-refresh";
import { type MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useQuietThreadShellSelector } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { hasThreadDeliveryStatus, ThreadDeliveryStatusLabels } from "../ThreadDeliveryStatusBadge";
import { Spinner } from "../ui/spinner";

const threadDeliveryStatusRefresh = createThreadDeliveryStatusRefresh({
  refresh: orchestrationEnvironment.refreshThreadDeliveryStatus,
  serverConfigAtom: serverEnvironment.configValueAtom,
  threadShellAtom: environmentThreadShells.threadShellAtom,
});

/** Classifies the thread's status labels again each time the thread opens. */
export function ThreadDeliveryStatusRefreshOnOpen(props: { readonly threadRef: ScopedThreadRef }) {
  useAtomMount(threadDeliveryStatusRefresh.openAtom(props.threadRef));
  return null;
}

function ThreadDeliveryStatusRefreshSpinner(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const refreshing = useAtomValue(threadDeliveryStatusRefresh.refreshingAtom(props.threadRef));
  return refreshing ? (
    <Spinner size="xs" tone="muted" aria-label={gt`Refreshing status labels`} />
  ) : null;
}

export function useMessageDeliveryStatus(
  threadRef: ScopedThreadRef | null,
  messageId: MessageId,
): NonNullable<EnvironmentThreadShell["deliveryStatus"]> | null {
  return useQuietThreadShellSelector(threadRef, (shell) =>
    shell?.deliveryStatus?.messageId === messageId && hasThreadDeliveryStatus(shell.deliveryStatus)
      ? shell.deliveryStatus
      : null,
  );
}

export function MessageDeliveryStatusLabels(props: {
  readonly threadRef: ScopedThreadRef;
  readonly status: NonNullable<EnvironmentThreadShell["deliveryStatus"]>;
}) {
  return (
    <ThreadDeliveryStatusLabels
      status={props.status}
      trailing={<ThreadDeliveryStatusRefreshSpinner threadRef={props.threadRef} />}
    />
  );
}
