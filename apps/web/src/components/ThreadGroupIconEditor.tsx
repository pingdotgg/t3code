import type { ThreadGroupActiveProject } from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadGroupIcon as ThreadGroupIconSpec } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ProjectFavicon, ThreadGroupIcon, type ProjectFaviconProject } from "./ProjectFavicon";
import {
  initialProjectIconDraft,
  ProjectIconPicker,
  projectIconFromDraft,
} from "./settings/ProjectIconPickerDialog";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

/** The Edit group fields. `onIconChange` gets null while the draft is not a valid icon. */
export default function ThreadGroupIconEditor(props: {
  name: string;
  onNameChange: (name: string) => void;
  fallbackName: string;
  icon: ThreadGroupIconSpec | null | undefined;
  onIconChange: (icon: ThreadGroupIconSpec | null | undefined) => void;
  activeProjects: ReadonlyArray<ThreadGroupActiveProject>;
  projectIconFallbacksByKey: ReadonlyMap<string, ReadonlyArray<ProjectFaviconProject>>;
  count: number;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(() =>
    initialProjectIconDraft(
      props.icon && props.icon.kind !== "project" ? props.icon : null,
      props.fallbackName,
    ),
  );
  const previewName = props.name.trim() || props.fallbackName;
  const projectIcon = props.icon?.kind === "project" ? props.icon : null;
  const selectedProjectEntry = projectIcon
    ? props.activeProjects.find(
        (entry) =>
          entry.environmentId === projectIcon.environmentId &&
          entry.projectId === projectIcon.projectId,
      )
    : undefined;
  const selectedProjectFallbacks = selectedProjectEntry
    ? props.projectIconFallbacksByKey.get(
        `${selectedProjectEntry.environmentId}:${selectedProjectEntry.projectId}`,
      )
    : undefined;
  const manualActive = props.icon?.kind !== "project";

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="thread-group-name">
          <T>Name</T>
        </Label>
        <Input
          id="thread-group-name"
          autoFocus
          value={props.name}
          maxLength={80}
          autoComplete="off"
          aria-invalid={props.name.trim() === ""}
          onChange={(event) => props.onNameChange(event.currentTarget.value)}
        />
      </div>
      <ProjectIconPicker
        draft={draft}
        savedIcon={props.icon?.kind === "lucide" ? props.icon.name : null}
        active={manualActive}
        onDraftChange={(next) => {
          setDraft(next);
          props.onIconChange(projectIconFromDraft(next));
        }}
        preview={
          <div className="space-y-4">
            <div className="space-y-1.5">
              <div className="flex h-6 items-center justify-between">
                <Label render={<div />}>
                  <T>Preview</T>
                </Label>
                {props.icon !== undefined ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-destructive"
                    onClick={() => props.onIconChange(undefined)}
                  >
                    <T>Remove icon</T>
                  </Button>
                ) : null}
              </div>
              <div
                aria-hidden
                className="flex h-9 items-center gap-2 rounded-lg border border-border/60 px-2 text-sm font-medium"
              >
                {props.icon ? (
                  <ThreadGroupIcon
                    icon={props.icon}
                    project={selectedProjectEntry?.project}
                    fallbackProjects={selectedProjectFallbacks}
                    fallback="none"
                    className="size-4 shrink-0"
                  />
                ) : null}
                <span className="min-w-0 flex-1 truncate" dir={textDirection(previewName)}>
                  {previewName}
                </span>
                <span className="text-xs font-normal text-secondary-label tabular-nums">
                  {props.count}
                </span>
              </div>
            </div>
            {props.activeProjects.length > 0 ? (
              <div>
                <div className="mb-1.5 text-xs font-medium text-muted-foreground">
                  <T>Projects in group</T>
                </div>
                <div
                  role="group"
                  aria-label={gt`Projects in group`}
                  className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto p-0.5"
                >
                  {props.activeProjects.map((entry) => {
                    const key = `${entry.environmentId}:${entry.projectId}`;
                    const selected =
                      props.icon?.kind === "project" &&
                      props.icon.environmentId === entry.environmentId &&
                      props.icon.projectId === entry.projectId;
                    const label = entry.environmentLabel
                      ? `${entry.project.title} (${entry.environmentLabel})`
                      : entry.project.title;
                    const fallbacks = props.projectIconFallbacksByKey.get(key);
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-label={label}
                        aria-pressed={selected}
                        className={cn(
                          "flex h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          selected
                            ? "border-transparent bg-accent text-foreground ring-1 ring-inset ring-border"
                            : "border-border/60 text-muted-foreground hover:bg-accent hover:text-foreground",
                        )}
                        onClick={() =>
                          props.onIconChange({
                            kind: "project",
                            environmentId: entry.environmentId,
                            projectId: entry.projectId,
                          })
                        }
                      >
                        <ProjectFavicon
                          project={entry.project}
                          {...(fallbacks ? { fallbackProjects: fallbacks } : {})}
                          className="size-4 shrink-0"
                        />
                        <span
                          className="max-w-44 truncate"
                          dir={textDirection(entry.project.title)}
                        >
                          {entry.project.title}
                        </span>
                        {entry.environmentLabel ? (
                          <span className="max-w-28 truncate text-2xs font-normal text-muted-foreground">
                            {entry.environmentLabel}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        }
      />
    </div>
  );
}
