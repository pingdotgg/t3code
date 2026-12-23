import { T } from "gt-react";
import { ListFilterIcon, XIcon } from "lucide-react";
import type { RefObject } from "react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function SidebarActiveProjectFilter(props: {
  readonly projects: ReadonlyArray<{ readonly displayName: string }>;
  readonly filterTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly onClear: () => void;
}) {
  return (
    <div className="mt-1 flex px-2">
      <SharedTooltipTrigger
        label={<T>Show all projects</T>}
        render={
          <Button
            variant="outline"
            size="xs"
            className="max-w-full"
            onClick={(event) => {
              props.onClear();
              // Clearing unmounts this button; keyboard clicks (detail 0) keep focus in the header.
              if (event.detail === 0) props.filterTriggerRef.current?.focus();
            }}
          />
        }
      >
        <span className="sr-only">
          <T>Show all projects</T>
        </span>
        <ListFilterIcon aria-hidden />
        <span className="truncate" dir="auto">
          {props.projects.map((project) => project.displayName).join(", ")}
        </span>
        <XIcon aria-hidden />
      </SharedTooltipTrigger>
    </div>
  );
}
