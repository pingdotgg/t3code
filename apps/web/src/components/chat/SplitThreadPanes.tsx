import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { observeResize } from "../../lib/observeResize";
import { useHiddenThreadKeys, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentConnected } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { closeSplit, splitCapacity, splitLayout, useThreadSplit } from "../../threadSplitStore";
import { EmbeddedThread } from "./EmbeddedThread";
import { SubagentPaneHeader } from "./SideThreadPane";

// Only the main chat row measures the space left by the sidebar and right panel.
export function observeSplitWidth(row: HTMLDivElement) {
  const stop = observeResize(row, ([entry]) => {
    if (!entry) return;
    const capacity = splitCapacity(entry.contentRect.width);
    if (capacity !== useThreadSplit.getState().capacity) useThreadSplit.setState({ capacity });
  });
  return () => {
    stop();
    useThreadSplit.setState({ capacity: 1 });
  };
}

export function SplitThreadPanes({ main }: { main: ScopedThreadRef }) {
  const split = useThreadSplit();
  const { visible } = splitLayout(split, main);
  return visible.map((ref) => <SplitThread key={scopedThreadKey(ref)} threadRef={ref} />);
}

export function SplitThread({
  threadRef,
  onSelect,
}: {
  threadRef: ScopedThreadRef;
  /** In the picker only the header is shown, including for panes that no longer fit. */
  onSelect?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const shell = useQuietThreadShell(threadRef);
  const hidden = useHiddenThreadKeys().has(threadKey(threadRef));
  const connected = useEnvironmentConnected(threadRef.environmentId);
  const unavailable = hidden || !connected || shell?.archivedAt != null || shell?.deletedAt != null;
  const title = unavailable ? gt`Thread unavailable` : shell?.title || gt`Untitled thread`;
  const open = () => {
    onSelect?.();
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };
  const header = (
    <SubagentPaneHeader
      title={title}
      onOpenInMainView={unavailable ? undefined : open}
      onClose={() => closeSplit(threadRef)}
    />
  );
  if (onSelect) return header;
  return (
    <section
      aria-label={title}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-l border-border"
    >
      {header}
      {unavailable ? null : <EmbeddedThread threadRef={threadRef} />}
    </section>
  );
}
