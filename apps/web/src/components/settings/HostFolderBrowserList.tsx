import { appendBrowsePathSegment } from "@t3tools/client-runtime/state/projects";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { CornerLeftUpIcon, FolderIcon, FolderOpenIcon } from "lucide-react";
import { type KeyboardEvent } from "react";
import { T, useGT } from "gt-react";

import type { EnvironmentPresentation } from "../../state/environments";
import { textDirection } from "../../textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

export interface FolderBrowserListView {
  readonly canReadFiles: boolean;
  readonly accessPending: boolean;
  readonly accessError: string | null;
  readonly queryPending: boolean;
  readonly queryError: string | null;
  readonly pathMissing: boolean;
  readonly canBrowseUp: boolean;
  readonly parentPath: string | null;
  readonly directoryPath: string;
  readonly entries: ReadonlyArray<{ readonly name: string; readonly fullPath: string }>;
}

export function HostPickerField(props: {
  readonly environments: readonly EnvironmentPresentation[];
  readonly activeEnv: EnvironmentPresentation | null;
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const items = props.environments.map((env) => ({
    value: env.environmentId,
    label: settingsScopeEnvironmentLabel(env, props.environments),
  }));
  return (
    <div className="flex flex-col gap-1.5">
      <Label>
        <T>Machine</T>
      </Label>
      <Select
        value={props.activeEnv?.environmentId ?? null}
        items={items}
        onValueChange={(next) => next && props.onSelect(next)}
      >
        <SelectTrigger size="sm" aria-label={gt("Machine to browse")}>
          {props.activeEnv ? (
            <EnvironmentMachineIcon
              kind={resolveEnvironmentMachineKind(props.activeEnv.serverConfig)}
              className="size-3.5"
            />
          ) : null}
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {props.environments.map((env) => {
            const label = settingsScopeEnvironmentLabel(env, props.environments);
            return (
              <SelectItem key={env.environmentId} value={env.environmentId}>
                <span className="inline-flex items-center gap-1.5" dir={textDirection(label)}>
                  <EnvironmentMachineIcon
                    kind={resolveEnvironmentMachineKind(env.serverConfig)}
                    className="size-3"
                  />
                  {label}
                </span>
              </SelectItem>
            );
          })}
        </SelectPopup>
      </Select>
    </div>
  );
}

export function FolderBrowserList(props: {
  readonly view: FolderBrowserListView;
  readonly onNavigate: (nextPath: string) => void;
}) {
  const gt = useGT();
  const { view } = props;
  if (!view.canReadFiles && !view.accessPending) {
    return (
      <p className="text-muted-foreground text-xs">
        {view.accessError ?? gt("This connection lacks permission to browse host folders.")}
      </p>
    );
  }
  if (view.pathMissing) {
    return (
      <p className="text-muted-foreground text-xs">
        <T>This folder does not exist yet. It will be created when needed.</T>
      </p>
    );
  }
  if (view.queryError !== null) {
    return <p className="text-destructive-foreground text-xs">{view.queryError}</p>;
  }
  return (
    <div
      role="group"
      aria-label={gt("Host folders")}
      className="max-h-60 overflow-y-auto rounded-md border"
    >
      <FolderEntryRows {...view} onNavigate={props.onNavigate} />
    </div>
  );
}

function FolderEntryRows(props: {
  readonly accessPending: boolean;
  readonly queryPending: boolean;
  readonly canBrowseUp: boolean;
  readonly parentPath: string | null;
  readonly directoryPath: string;
  readonly entries: ReadonlyArray<{ readonly name: string; readonly fullPath: string }>;
  readonly onNavigate: (nextPath: string) => void;
}) {
  return (
    <>
      {props.canBrowseUp && props.parentPath !== null ? (
        <button
          type="button"
          onClick={() => props.onNavigate(props.parentPath!)}
          className="flex w-full items-center gap-2 border-b px-2.5 py-1.5 text-start text-sm hover:bg-accent/50"
        >
          <CornerLeftUpIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="font-mono text-xs">..</span>
        </button>
      ) : null}
      {props.accessPending || (props.queryPending && props.entries.length === 0) ? (
        <p className="px-2.5 py-3 text-muted-foreground text-xs">
          <T>Loading folders…</T>
        </p>
      ) : props.entries.length === 0 ? (
        <p className="px-2.5 py-3 text-muted-foreground text-xs">
          <T>No subfolders found.</T>
        </p>
      ) : (
        props.entries.map((entry) => (
          <button
            key={entry.fullPath}
            type="button"
            onClick={() =>
              props.onNavigate(appendBrowsePathSegment(props.directoryPath, entry.name))
            }
            className="flex w-full items-center gap-2 px-2.5 py-1.5 text-start text-sm not-last:border-b hover:bg-accent/50"
          >
            <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.name}</span>
          </button>
        ))
      )}
    </>
  );
}

function BrowseFolderButton(props: {
  readonly ariaLabel: string;
  readonly disabledReason: string | null;
  readonly onBrowse: () => void;
}) {
  const button = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-label={props.ariaLabel}
      disabled={props.disabledReason !== null}
      onClick={props.onBrowse}
    >
      <FolderOpenIcon className="size-3.5" aria-hidden />
      <T>Browse</T>
    </Button>
  );
  if (props.disabledReason === null) return button;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span tabIndex={0} className="inline-flex shrink-0 rounded-md">
            {button}
          </span>
        }
      />
      <TooltipPopup side="top">{props.disabledReason}</TooltipPopup>
    </Tooltip>
  );
}

export function PathInputWithBrowse(props: {
  readonly value: string;
  readonly placeholder: string;
  readonly inputAriaLabel: string;
  readonly browseAriaLabel: string;
  readonly browseDisabledReason: string | null;
  readonly onChange: (next: string) => void;
  readonly onCommit: () => void;
  readonly onBrowse: () => void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      props.onCommit();
    }
  };
  return (
    <div className="flex w-full items-center gap-2 sm:w-auto">
      <div className="min-w-0 flex-1 sm:w-64">
        <Input
          dir="ltr"
          size="sm"
          value={props.value}
          onChange={(event) => props.onChange(event.target.value)}
          onBlur={props.onCommit}
          onKeyDown={onKeyDown}
          placeholder={props.placeholder}
          spellCheck={false}
          aria-label={props.inputAriaLabel}
        />
      </div>
      <BrowseFolderButton
        ariaLabel={props.browseAriaLabel}
        disabledReason={props.browseDisabledReason}
        onBrowse={props.onBrowse}
      />
    </div>
  );
}
