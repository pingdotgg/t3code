import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { splitCapacity, splitLayout } from "@t3tools/client-runtime/state/thread-split";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Columns2Icon, Rows2Icon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";

import { observeResize } from "../../lib/observeResize";
import { useHiddenThreadKeys, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentConnected } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { closeSplit, splitCapacityAtom, useThreadSplit } from "../../threadSplitStore";
import { EmbeddedThread } from "./EmbeddedThread";
import { SubagentPaneHeader } from "./SideThreadPane";

// Only the main chat row measures the space left by the sidebar and right panel.
function observeSplitSize(row: HTMLDivElement) {
  const stop = observeResize(row, ([entry]) => {
    if (!entry) return;
    const { width, height } = entry.contentRect;
    const capacity = splitCapacity(width, height);
    const current = appAtomRegistry.get(splitCapacityAtom);
    if (current.columns !== capacity.columns || current.canStack !== capacity.canStack) {
      appAtomRegistry.set(splitCapacityAtom, capacity);
    }
  });
  return () => {
    stop();
    appAtomRegistry.set(splitCapacityAtom, splitCapacity(0, 0));
  };
}

export function SplitThreadPanes({
  main,
  children,
}: {
  main: ScopedThreadRef | null;
  children: ReactNode;
}) {
  const gt = useGT();
  const split = useThreadSplit();
  const layout = main ? splitLayout(split, main) : null;
  return (
    <div
      ref={main ? observeSplitSize : undefined}
      data-thread-split-main={main ? scopedThreadKey(main) : undefined}
      className={`group/split relative flex min-h-0 min-w-0 flex-1 ${layout?.stacked ? "flex-col" : ""}`}
    >
      {children}
      {layout?.visible.map((ref) => (
        <SplitThread key={scopedThreadKey(ref)} threadRef={ref} stacked={layout.stacked} />
      ))}
      {layout?.canAdd ? (
        <div
          role="status"
          className="pointer-events-none absolute right-2 bottom-2 z-40 hidden items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/10 group-data-[thread-context-over=split]/split:top-2 group-data-[thread-context-over=split]/split:w-(--split-preview-width) group-data-[thread-context-over=split]/split:flex group-data-[thread-context-over=below]/split:inset-x-2 group-data-[thread-context-over=below]/split:top-1/2 group-data-[thread-context-over=below]/split:flex"
          style={
            {
              "--split-preview-width": `calc(${100 / (layout.visible.length + 2)}% - 1rem)`,
            } as CSSProperties
          }
        >
          <span className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium shadow-lg">
            <Columns2Icon
              aria-hidden
              className="size-4 text-primary group-data-[thread-context-over=below]/split:hidden"
            />
            <Rows2Icon
              aria-hidden
              className="hidden size-4 text-primary group-data-[thread-context-over=below]/split:block"
            />
            {gt`Open in split view`}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function SplitThread({
  threadRef,
  stacked,
  onSelect,
}: {
  threadRef: ScopedThreadRef;
  stacked?: boolean;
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
      data-side-chat-pane
      aria-label={title}
      className={`relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-border ${stacked ? "border-t" : "border-l"}`}
    >
      {header}
      {unavailable ? null : <EmbeddedThread threadRef={threadRef} />}
    </section>
  );
}
