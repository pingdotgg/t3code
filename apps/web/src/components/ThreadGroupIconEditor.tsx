import {
  threadGroupBreadcrumb,
  type CanonicalThreadGroup,
} from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { T, useGT } from "gt-react";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { textDirection } from "~/textDirection";

const NO_PARENT_VALUE = ":none";

/** The Edit group fields. `onIconChange` gets null while the draft is not a valid icon. */
export default function ThreadGroupIconEditor(props: {
  name: string;
  onNameChange: (name: string) => void;
  fallbackName: string;
  icon: ProjectIconOverride | null | undefined;
  onIconChange: (icon: ProjectIconOverride | null | undefined) => void;
  count: number;
  parentGroup?: ThreadGroup | null | undefined;
  parentOptions?: readonly CanonicalThreadGroup[] | undefined;
  onParentGroupChange?: ((parent: ThreadGroup | null) => void) | undefined;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(() => initialProjectIconDraft(props.icon, props.fallbackName));
  const previewName = props.name.trim() || props.fallbackName;
  const selectedParentOption = props.parentGroup
    ? props.parentOptions?.find((option) => option.id === props.parentGroup?.id)
    : undefined;
  const parentBreadcrumb = props.parentGroup
    ? (selectedParentOption?.breadcrumb ?? threadGroupBreadcrumb(props.parentGroup))
    : null;
  const parentIcon = selectedParentOption?.icon ?? props.parentGroup?.icon;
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
      {props.parentOptions !== undefined && props.onParentGroupChange !== undefined ? (
        <div className="space-y-1.5">
          <Label htmlFor="thread-group-parent">
            <T>Parent group</T>
          </Label>
          <Select
            value={props.parentGroup?.id ?? NO_PARENT_VALUE}
            onValueChange={(value) => {
              if (!value || value === NO_PARENT_VALUE) {
                props.onParentGroupChange?.(null);
                return;
              }
              const nextParent = props.parentOptions?.find((option) => option.id === value);
              props.onParentGroupChange?.(nextParent?.group ?? null);
            }}
          >
            <SelectTrigger id="thread-group-parent" aria-label={gt`Parent group`}>
              {props.parentGroup ? (
                <ThreadGroupIcon icon={parentIcon} className="size-3.5 shrink-0" />
              ) : null}
              <SelectValue>{parentBreadcrumb ?? gt`None (top-level)`}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              <SelectItem value={NO_PARENT_VALUE}>
                <T>None (top-level)</T>
              </SelectItem>
              {props.parentOptions.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <ThreadGroupIcon icon={option.icon} className="size-3.5 shrink-0" />
                    <span className="truncate" dir={textDirection(option.breadcrumb)}>
                      {option.breadcrumb}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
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
              className="flex min-h-9 items-center gap-2 rounded-lg border border-border/60 px-2 py-1.5 text-sm font-medium"
            >
              {props.icon ? (
                <ThreadGroupIcon icon={props.icon} className="size-4 shrink-0" />
              ) : null}
              <div className="min-w-0 flex-1">
                {parentBreadcrumb ? (
                  <div
                    className="truncate text-xs font-normal text-muted-foreground"
                    dir={textDirection(parentBreadcrumb)}
                  >
                    {parentBreadcrumb} /
                  </div>
                ) : null}
                <div className="truncate" dir={textDirection(previewName)}>
                  {previewName}
                </div>
              </div>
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
