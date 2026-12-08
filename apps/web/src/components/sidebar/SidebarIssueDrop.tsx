import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { SquarePenIcon } from "lucide-react";
import { useState, type DragEvent, type ReactNode } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { readEnvironmentScope } from "../../state/session";
import { ISSUE_DRAG_TYPE, readIssueDrag, startIssueThread } from "../issue/issueThreadStart";
import { setFileDragActive } from "../Sidebar.logic";

function isIssueDrag(event: DragEvent) {
  return event.dataTransfer.types.includes(ISSUE_DRAG_TYPE);
}

/** An issue dragged from the issues list onto the sidebar opens a new thread for it. */
export function SidebarIssueDrop(props: { children: ReactNode }) {
  const gt = useGT();
  const [isActive, setIsActive] = useState(false);
  const newThread = useNewThreadHandler();
  const setActive = (active: boolean) => setFileDragActive(setIsActive, active);

  const onDragOver = (event: DragEvent) => {
    if (!isIssueDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setActive(true);
  };

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={(event) => {
        if (!isIssueDrag(event)) return;
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setActive(false);
      }}
      onDrop={(event) => {
        if (!isIssueDrag(event)) return;
        event.preventDefault();
        setActive(false);
        const issue = readIssueDrag(event.dataTransfer);
        if (issue === null) return;
        if (!readEnvironmentScope(issue.environmentId, AuthOrchestrationOperateScope)) return;
        void startIssueThread(newThread, issue);
      }}
    >
      {props.children}
      {isActive ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-1.5 z-30 flex flex-col items-center justify-center gap-2 rounded-lg px-4 text-center bg-sidebar/90 text-sm text-sidebar-foreground ring-1 ring-inset ring-primary/70"
        >
          <SquarePenIcon className="size-5 text-sidebar-muted-foreground" />
          {gt`Drop to work on this issue in a new thread`}
        </div>
      ) : null}
    </div>
  );
}
