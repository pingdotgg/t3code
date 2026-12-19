import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { createThreadDeliveryStatusRefresh } from "@t3tools/client-runtime/state/thread-delivery-status-refresh";
import { type ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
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

export function ThreadDeliveryStatusRefreshSpinner(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const refreshing = useAtomValue(threadDeliveryStatusRefresh.refreshingAtom(props.threadRef));
  return refreshing ? (
    <Spinner size="xs" tone="muted" aria-label={gt`Refreshing status labels`} />
  ) : null;
}
