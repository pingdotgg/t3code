import { useGT } from "gt-react";
import { CheckIcon, SettingsIcon } from "lucide-react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from "react";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { cn } from "~/lib/utils";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { ProjectArchiveButton, ProjectPinButton } from "../ProjectPinButton";
import { Button } from "../ui/button";

export interface ProjectScopeItem {
  readonly value: string;
  readonly label: string;
}

export interface ProjectScopeActionHandlers {
  readonly canPin: (project: SidebarProjectSnapshot) => boolean;
  readonly togglePin: (project: SidebarProjectSnapshot) => void;
  readonly archive: (project: SidebarProjectSnapshot) => void;
  readonly openSettings: (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    project: SidebarProjectSnapshot,
  ) => void;
  readonly pinShortcutLabel: string | null;
  readonly archiveShortcutLabel: string | null;
}

export function ProjectScopeRowIcon(props: {
  isSelected: boolean;
  size?: "sm" | "lg";
  children: ReactNode;
}) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span
          className={cn(
            "pointer-events-none absolute grid place-items-center rounded-full bg-primary ring-2 ring-popover",
            props.size === "lg" ? "-right-1.5 -bottom-1.5 size-6" : "-right-1 -bottom-1 size-3",
          )}
        >
          <CheckIcon
            className={cn("text-primary-foreground", props.size === "lg" ? "size-4" : "size-2")}
            strokeWidth={4}
            aria-hidden
          />
        </span>
      ) : null}
    </span>
  );
}

/** Archive, settings and pin, as every project row in the picker shows them on highlight. */
export function ProjectScopeRowActions(props: {
  project: SidebarProjectSnapshot;
  actions: ProjectScopeActionHandlers;
}) {
  const gt = useGT();
  const { project, actions } = props;
  const canPin = actions.canPin(project);
  return (
    <ProjectRowActions
      archive={
        canPin ? (
          <ProjectArchiveButton
            name={project.displayName}
            archived={false}
            shortcutLabel={actions.archiveShortcutLabel}
            onToggle={() => actions.archive(project)}
          />
        ) : null
      }
      pin={
        canPin ? (
          <ProjectPinButton
            name={project.displayName}
            pinned={project.pinned}
            shortcutLabel={actions.pinShortcutLabel}
            onToggle={() => actions.togglePin(project)}
          />
        ) : null
      }
      settings={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          tabIndex={-1}
          aria-hidden="true"
          title={gt`Project settings for ${{ project: project.displayName }}`}
          className="touch:size-12"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => actions.openSettings(event, project)}
        >
          <SettingsIcon className="size-3.5" />
        </Button>
      }
    />
  );
}
