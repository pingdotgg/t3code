import { referenceDragProps } from "./referenceDrag";
import { threadReferenceRef } from "@t3tools/client-runtime/thread-origin";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadReference } from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react";
import { use, type KeyboardEvent } from "react";

import { SideThreadsOpenContext } from "../../hooks/useSideThreadTrigger";
import { useThreadTitle } from "../../state/threadTitles";
import { textDirection } from "../../textDirection";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/**
 * The name of a thread that something came from or is about, which opens it. Nothing where a view
 * cannot open threads.
 */
export function ThreadNameLink(props: {
  readonly environmentId: EnvironmentId;
  readonly reference: OrchestrationV2ThreadReference;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const gt = useGT();
  const canOpen = use(SideThreadsOpenContext);
  const ref = threadReferenceRef(props.reference, props.environmentId);
  const known =
    useThreadTitle(canOpen ? ref : null, props.environmentId) ?? props.reference.title?.trim();
  if (!canOpen) return null;
  const title = known || gt`Open thread`;
  return (
    <SharedTooltipTrigger
      render={
        <InlineButton
          {...referenceDragProps({ type: "thread", ...ref, title })}
          tone="muted"
          className="max-w-full min-w-0 shrink"
          aria-label={known ? gt`Open thread ${{ title: known }}` : undefined}
          // A row this sits in must not toggle too.
          onClick={(event) => {
            event.stopPropagation();
            props.onOpenThread(ref.threadId, ref.environmentId);
          }}
          onKeyDown={(event: KeyboardEvent) => event.stopPropagation()}
        />
      }
      label={known ? gt`Open thread ${{ title: known }}` : gt`Open thread`}
    >
      <span className="truncate" dir={textDirection(title)}>
        {title}
      </span>
    </SharedTooltipTrigger>
  );
}
