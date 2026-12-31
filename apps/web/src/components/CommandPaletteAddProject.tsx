import {
  type AddProjectRemoteSource,
  type NewProjectPublishTarget,
} from "@t3tools/client-runtime/operations/projects";
import {
  sourceControlClients,
  sourceControlProviderName,
} from "@t3tools/client-runtime/source-control-clients";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { FolderGit2Icon, LinkIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { T, useGT } from "gt-react";

import { sourceControlIcon } from "~/sourceControlPresentation";
import { ITEM_ICON_CLASS } from "./CommandPalette.logic";
import { Button } from "./ui/button";
import { Kbd, KbdGroup } from "./ui/kbd";
import { PickerRowContent } from "./ui/picker-row-content";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function remoteProjectSourceIcon(
  source: AddProjectRemoteSource,
  className: string,
): ReactNode {
  if (source === "url") return <LinkIcon className={className} />;
  const Icon = sourceControlIcon(sourceControlClients.get(source));
  return <Icon className={className} />;
}

export function sourceControlHostIcon(
  definition: NewProjectPublishTarget["definition"],
  className: string,
): ReactNode {
  const Icon = sourceControlIcon(definition);
  return <Icon className={className} />;
}

/** The input's trailing submit button for the add-project, clone, and new-project flows. */
export function CommandPaletteSubmitButton(props: {
  readonly id: string;
  readonly standalone?: boolean;
  readonly label: ReactNode;
  readonly shortcutLabel: string;
  readonly ariaLabel: string;
  readonly tooltip: ReactNode;
  readonly disabled: boolean;
  readonly onSubmit: () => void;
}) {
  const primary = props.standalone && !props.disabled;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          id={props.id}
          variant={primary ? "default" : "outline"}
          size={props.standalone ? "lg" : "xs"}
          className={props.standalone ? undefined : "absolute inset-e-2.5 top-1/2 -translate-y-1/2"}
          aria-label={props.ariaLabel}
          disabled={props.disabled}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={props.onSubmit}
        />
      }
      label={props.tooltip}
    >
      <span>{props.label}</span>
      <KbdGroup className={props.standalone ? "max-sm:hidden" : "pointer-events-none -me-0.5"}>
        <Kbd variant={primary ? "on-primary" : "default"}>{props.shortcutLabel}</Kbd>
      </KbdGroup>
    </SharedTooltipTrigger>
  );
}

/**
 * Picks which host a new project publishes to. The row it sits in toggles on click, so the
 * picker keeps its clicks to itself. The row also cancels pointerdown to keep focus in the
 * input, which drops the mousedown Select opens on, so the picker opens on click instead.
 */
export function NewProjectPublishHostPicker(props: {
  readonly disabled: boolean;
  readonly targets: ReadonlyArray<NewProjectPublishTarget>;
  readonly value: SourceControlProviderKind;
  readonly onValueChange: (kind: SourceControlProviderKind) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <span
      className="flex"
      onClick={(event) => {
        event.stopPropagation();
        // React bubbles the popup's clicks here through its portal; only the
        // trigger opens the picker.
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (!props.disabled) setOpen(true);
      }}
    >
      <Select
        disabled={props.disabled}
        open={open}
        onOpenChange={setOpen}
        value={props.value}
        onValueChange={(kind) => {
          if (kind !== null) props.onValueChange(kind);
        }}
      >
        <SelectTrigger size="xs" variant="ghost" aria-label={gt`Host for the new repository`}>
          <SelectValue>
            {(kind: SourceControlProviderKind) => sourceControlProviderName(kind)}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {props.targets.map((target) => (
            <SelectItem key={target.definition.kind} hideIndicator value={target.definition.kind}>
              <span className="inline-flex items-center gap-1.5">
                {sourceControlHostIcon(target.definition, "size-3.5")}
                {sourceControlProviderName(target.definition.kind)}
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </span>
  );
}

export function NewProjectSummary(props: {
  readonly name: string;
  readonly pathPreview: string;
  readonly projectsRoot: string | null;
  readonly environmentLabel: string | null;
}) {
  const gt = useGT();
  const environment = props.environmentLabel;
  return (
    <div className="flex shrink-0 items-start gap-2 px-4 pt-2 text-muted-foreground text-xs">
      <FolderGit2Icon className="size-4 shrink-0" />
      <span className="line-clamp-2 wrap-anywhere" dir="ltr">
        {props.name.length > 0
          ? environment === null
            ? gt`Creates ${{ path: props.pathPreview }}`
            : gt`Creates ${{ path: props.pathPreview }} on ${{ environment }}`
          : environment === null
            ? gt`Goes in ${{ root: String(props.projectsRoot) }}`
            : gt`Goes in ${{ root: String(props.projectsRoot) }} on ${{ environment }}`}
      </span>
    </div>
  );
}

export function RemoteRepositorySummary(props: {
  readonly source: AddProjectRemoteSource;
  readonly title: string;
  readonly description: string;
}) {
  return (
    <div className="shrink-0 p-2 pb-0">
      <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
        <T>Repository</T>
      </div>
      <div className="flex min-h-8 items-center rounded-sm px-2 py-1.5">
        <PickerRowContent
          variant="palette"
          icon={remoteProjectSourceIcon(props.source, ITEM_ICON_CLASS)}
          title={
            <span dir="auto" className="truncate">
              {props.title}
            </span>
          }
          description={
            <span className="truncate text-muted-foreground/85 text-xs">{props.description}</span>
          }
        />
      </div>
    </div>
  );
}
