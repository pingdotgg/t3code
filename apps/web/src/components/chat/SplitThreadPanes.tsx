import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { splitCapacity, splitLayout } from "@t3tools/client-runtime/state/thread-split";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Columns2Icon } from "lucide-react";

import { observeResize } from "../../lib/observeResize";
import { useHiddenThreadKeys, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentConnected } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { closeSplit, splitCapacityAtom, useThreadSplit } from "../../threadSplitStore";
import { EmbeddedThread } from "./EmbeddedThread";
import { SubagentPaneHeader } from "./SideThreadPane";

// Only the main chat row measures the space left by the sidebar and right panel.
export function observeSplitWidth(row: HTMLDivElement) {
  const stop = observeResize(row, ([entry]) => {
    if (!entry) return;
    const capacity = splitCapacity(entry.contentRect.width);
    appAtomRegistry.set(splitCapacityAtom, capacity);
  });
  return () => {
    stop();
    appAtomRegistry.set(splitCapacityAtom, 1);
  };
}

export function SplitThreadPanes({ main }: { main: ScopedThreadRef }) {
  const gt = useGT();
  const split = useThreadSplit();
  const { visible, canAdd } = splitLayout(split, main);
  return (
    <>
      {visible.map((ref) => (
        <SplitThread key={scopedThreadKey(ref)} threadRef={ref} />
      ))}
      {canAdd ? (
        <div
          role="status"
          className="pointer-events-none absolute inset-y-2 right-2 z-40 hidden items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/10 group-data-[thread-context-over=split]/split:flex"
          style={{ width: `calc(${100 / (visible.length + 2)}% - 1rem)` }}
        >
          <span className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium shadow-lg">
            <Columns2Icon aria-hidden className="size-4 text-primary" />
            {gt`Open in split view`}
          </span>
        </div>
      ) : null}
    </>
  );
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
