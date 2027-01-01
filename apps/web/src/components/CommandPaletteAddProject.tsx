import {
  type AddProjectRemoteSource,
  type NewProjectPublishTarget,
} from "@t3tools/client-runtime/operations/projects";
import {
  sourceControlClients,
  sourceControlProviderName,
} from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { FolderGit2Icon, LinkIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { T, useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { sourceControlIcon } from "~/sourceControlPresentation";
import { ITEM_ICON_CLASS } from "./CommandPalette.logic";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Button } from "./ui/button";
import { Kbd, KbdGroup } from "./ui/kbd";
import { PickerRowContent } from "./ui/picker-row-content";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { textDirection } from "~/textDirection";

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
  readonly label: ReactNode;
  readonly shortcutLabel: string;
  readonly ariaLabel: string;
  readonly tooltip: ReactNode;
  readonly disabled: boolean;
  readonly onSubmit: () => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          id={props.id}
          variant="outline"
          size="xs"
          className="absolute inset-e-2.5 top-1/2 -translate-y-1/2"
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
      <KbdGroup className="pointer-events-none -me-0.5">
        <Kbd>{props.shortcutLabel}</Kbd>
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
    <div className="p-2 pb-0">
      <div className="flex min-h-8 items-center rounded-sm px-2 py-1.5">
        <PickerRowContent
          variant="palette"
          icon={<FolderGit2Icon className={ITEM_ICON_CLASS} />}
          title={
            <span className="truncate" dir={textDirection(props.name)}>
              {props.name.length > 0 ? props.name : gt`New project`}
            </span>
          }
          description={
            <span className="truncate text-muted-foreground/85 text-xs">
              {props.name.length > 0
                ? environment === null
                  ? gt`Creates ${{ path: props.pathPreview }}`
                  : gt`Creates ${{ path: props.pathPreview }} on ${{ environment }}`
                : environment === null
                  ? gt`Goes in ${{ root: String(props.projectsRoot) }}`
                  : gt`Goes in ${{ root: String(props.projectsRoot) }} on ${{ environment }}`}
            </span>
          }
        />
      </div>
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

/** Switches the active environment while browsing folders outside the folder listbox. */
export function BrowseEnvironmentSwitcher(props: {
  readonly options: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly machine: EnvironmentMachineKind;
  }>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly disabled?: boolean;
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  return (
    <div
      role="group"
      aria-label={gt`Environments`}
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/60 px-3 py-1.5"
    >
      {props.options.map((option) => {
        const selected = option.environmentId === props.selectedEnvironmentId;
        return (
          <button
            key={option.environmentId}
            type="button"
            aria-pressed={selected}
            disabled={props.disabled}
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => props.onSelect(option.environmentId)}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-sm border px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
              selected
                ? "border-border bg-accent font-medium text-accent-foreground"
                : "border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
          >
            <EnvironmentMachineIcon kind={option.machine} className="size-3.5 shrink-0" />
            <span className="truncate">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
