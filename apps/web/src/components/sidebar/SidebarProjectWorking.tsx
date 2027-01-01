import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { memo, useRef, useState, type MouseEvent, type ReactElement, type ReactNode } from "react";

import { textDirection } from "~/textDirection";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { FOLDER_RAIL_CLASS_NAME, SidebarRowRail, TopStatusIcon } from "./SidebarThreadRow";

const workingProjectSelector = (projectKey: string) =>
  `[data-working-project="${CSS.escape(projectKey)}"]`;

/** Scrolls the Working shelf to a project's label; the shelf must already list it. */
export function scrollToWorkingProject(projectKey: string, event: MouseEvent<HTMLElement>) {
  const label = event.currentTarget
    .closest("[data-slot=scroll-area-viewport]")
    ?.querySelector(workingProjectSelector(projectKey));
  label?.scrollIntoView({ block: "start" });
  // A key press clicks with no detail. Left on the count, focus would scroll back on the next arrow.
  if (event.detail === 0)
    label?.nextElementSibling
      ?.querySelector<HTMLElement>("[data-sidebar-row]")
      ?.focus({ preventScroll: true });
}

/** Heads a project's threads in the boring sidebar's Working shelf. */
export function SidebarWorkingProjectLabel(props: { group: SidebarProjectSnapshot }) {
  const { group } = props;
  return (
    <li
      data-working-project={group.projectKey}
      className="mt-1 flex h-6 list-none items-center gap-2 px-(--sidebar-row-content-inset) text-xs font-medium text-sidebar-muted-foreground"
    >
      <ProjectFavicon
        project={group}
        fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
        className="pointer-events-none size-4 shrink-0"
      />
      <span className="min-w-0 truncate" dir={textDirection(group.displayName)}>
        {group.displayName}
      </span>
    </li>
  );
}

interface WorkingThreadsProps {
  group: SidebarProjectSnapshot;
  threads: readonly EnvironmentThreadShell[];
  onReveal: (group: SidebarProjectSnapshot, event: MouseEvent<HTMLElement>) => void;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}

/** A folder's working threads: listed on hover, shown in Working on click. */
function WorkingThreadsPreview(
  props: WorkingThreadsProps & { trigger: ReactElement; children: ReactNode },
) {
  // Both clicks move the user elsewhere, so the card closes instead of waiting for the pointer.
  const [open, setOpen] = useState(false);
  // A click before the delay ends leaves the open timer running, so ignore it until the next visit.
  const clicked = useRef(false);
  const startVisit = () => {
    clicked.current = false;
  };
  return (
    <PreviewCard open={open} onOpenChange={(next) => setOpen(next && !clicked.current)}>
      <PreviewCardTrigger
        delay={350}
        closeDelay={120}
        render={props.trigger}
        onPointerEnter={startVisit}
        onFocus={startVisit}
        onClick={(event) => {
          clicked.current = true;
          setOpen(false);
          props.onReveal(props.group, event);
        }}
        onContextMenu={() => {
          clicked.current = true;
          setOpen(false);
        }}
      >
        {props.children}
      </PreviewCardTrigger>
      <PreviewCardPopup side="right" align="start" className="w-64 max-w-[calc(100vw-2rem)]">
        <ul className="max-h-80 overflow-y-auto p-1">
          {props.threads.map((thread) => (
            <li key={`${thread.environmentId}:${thread.id}`}>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  props.onOpenThread(scopeThreadRef(thread.environmentId, thread.id));
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent"
              >
                <span className="min-w-0 flex-1 truncate" dir={textDirection(thread.title)}>
                  {thread.title}
                </span>
                <TopStatusIcon icon="working" className="text-info-foreground" />
              </button>
            </li>
          ))}
        </ul>
      </PreviewCardPopup>
    </PreviewCard>
  );
}

/** An open folder's line for its threads in Working, under its name or after its threads. */
export const SidebarFolderWorkingIndicator = memo(function SidebarFolderWorkingIndicator(
  props: WorkingThreadsProps & {
    folderRow: string;
    /** After the folder's threads, where the folder's rail ends; otherwise under its name. */
    atEnd: boolean;
    /** Under the name with threads below, so the folder's rail runs past it. */
    railContinues: boolean;
  },
) {
  const gt = useGT();
  const count = props.threads.length;
  return (
    <li className="relative isolate list-none">
      {props.atEnd ? (
        <SidebarRowRail className={FOLDER_RAIL_CLASS_NAME} last />
      ) : props.railContinues ? (
        <SidebarRowRail className={FOLDER_RAIL_CLASS_NAME} elbow={false} />
      ) : null}
      <WorkingThreadsPreview
        {...props}
        trigger={
          <button
            type="button"
            aria-label={gt`${{ project: props.group.displayName }}, ${{ count }} working`}
            data-sidebar-row={`${props.folderRow}:working`}
            data-sidebar-parent={props.folderRow}
            className="flex h-9 w-full cursor-pointer items-center gap-1 rounded-md px-2.5 text-sm font-medium text-info-foreground tabular-nums outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {props.atEnd ? (
          <span className="min-w-0 flex-1 truncate text-end">{gt`${{ count }} working`}</span>
        ) : (
          <span className="flex-1" />
        )}
        <TopStatusIcon icon="working" />
        {/* As wide as the rows' Done label, so the icon sits in the column of their checks. */}
        <span className="relative">
          <span aria-hidden className="invisible text-xs">
            {gt({ context: "thread status" })`Done`}
          </span>
          {props.atEnd ? null : (
            <span aria-hidden className="absolute inset-y-0 start-0 flex items-center">
              {count}
            </span>
          )}
        </span>
      </WorkingThreadsPreview>
    </li>
  );
});

/** A collapsed folder's count of its threads in Working, in the header beside the folder's toggle. */
export const SidebarFolderWorkingBadge = memo(function SidebarFolderWorkingBadge(
  props: WorkingThreadsProps & { folderRow: string },
) {
  const gt = useGT();
  const count = props.threads.length;
  return (
    <WorkingThreadsPreview
      {...props}
      trigger={
        <button
          type="button"
          aria-label={gt`${{ project: props.group.displayName }}, ${{ count }} working`}
          data-sidebar-action-for={props.folderRow}
          className="relative col-start-2 row-start-1 -mr-1 ml-1.5 flex h-5 cursor-pointer items-center gap-1 rounded-sm px-1 text-xs font-medium text-info-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
    >
      <TopStatusIcon icon="working" />
      <span>{count}</span>
    </WorkingThreadsPreview>
  );
});
