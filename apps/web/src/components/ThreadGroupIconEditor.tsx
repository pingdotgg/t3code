import type { ProjectIconOverride } from "@t3tools/contracts";
import { textDirection } from "~/textDirection";
import { T } from "gt-react";
import { useState } from "react";

import { ThreadGroupIcon } from "./ProjectFavicon";
import {
  initialProjectIconDraft,
  ProjectIconPicker,
  projectIconFromDraft,
} from "./settings/ProjectIconPickerDialog";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/** The Edit group fields. `onIconChange` gets null while the draft is not a valid icon. */
export default function ThreadGroupIconEditor(props: {
  name: string;
  onNameChange: (name: string) => void;
  fallbackName: string;
  icon: ProjectIconOverride | null | undefined;
  onIconChange: (icon: ProjectIconOverride | null | undefined) => void;
  count: number;
}) {
  const [draft, setDraft] = useState(() => initialProjectIconDraft(props.icon, props.fallbackName));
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
        onDraftChange={(next) => {
          setDraft(next);
          props.onIconChange(projectIconFromDraft(next));
        }}
        preview={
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
                <ThreadGroupIcon icon={props.icon} className="size-4 shrink-0" />
              ) : null}
              <span
                className="min-w-0 flex-1 truncate"
                dir={textDirection(props.name.trim() || props.fallbackName)}
              >
                {props.name.trim() || props.fallbackName}
              </span>
              <span className="text-xs font-normal text-secondary-label tabular-nums">
                {props.count}
              </span>
            </div>
          </div>
        }
      />
    </div>
  );
}
