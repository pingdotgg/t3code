import { CheckIcon, DownloadIcon, StarIcon, Trash2Icon, UnplugIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { UsageMeter } from "../chat/UsageMeter";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";

export interface ModelDownload {
  readonly percent: number;
  readonly verifying: boolean;
}

export function ModelProgress(
  props: ModelDownload & {
    name: string;
    /** Beside a name in a table, where only the number fits. */
    compact?: boolean;
  },
) {
  const gt = useGT();
  const { name, percent } = props;
  return (
    <span className="flex items-center gap-2.5 text-xs text-muted-foreground">
      <span
        role="progressbar"
        aria-label={gt`${{ name }} download progress`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className={cn(
          "relative h-1 rounded-full text-foreground forced-colors:border",
          props.compact ? "w-16" : "w-40",
        )}
      >
        <UsageMeter track fill={percent} />
      </span>
      <span className="tabular-nums">
        {props.compact
          ? gt`${{ percent }}%`
          : props.verifying
            ? gt`Verifying download…`
            : gt`${{ percent }}% downloaded`}
      </span>
    </span>
  );
}

/** One downloadable model, as any other setting: its name, one line on it, and what to do with it. */
export function ModelRow(props: {
  id?: string | undefined;
  name: string;
  /** What the line leaves out, on hover. */
  details: ReactNode;
  /** Recommended, in words. */
  role?: string | undefined;
  line?: string | undefined;
  selected: boolean;
  /** Replaces the line while it runs, so the rows below stay put. */
  download?: ModelDownload | undefined;
  actions: ReactNode;
  children?: ReactNode;
}) {
  const { name, download } = props;
  return (
    <SettingsRow
      {...(props.id ? { id: props.id } : {})}
      title={
        <SharedTooltipTrigger
          render={
            <span
              tabIndex={0}
              className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
          label={props.details}
          align="start"
        >
          {name}
        </SharedTooltipTrigger>
      }
      badge={
        props.selected || props.role ? (
          <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
            {props.selected ? (
              <span className="flex items-center gap-1">
                <CheckIcon aria-hidden className="size-3.5" />
                <T>Selected</T>
              </span>
            ) : null}
            {props.role ? (
              <span className="flex items-center gap-1">
                <StarIcon aria-hidden strokeWidth={1.75} className="size-3.5" />
                {props.role}
              </span>
            ) : null}
          </span>
        ) : undefined
      }
      description={download ? <ModelProgress name={name} {...download} /> : props.line}
      control={<div className="flex items-center gap-1.5">{props.actions}</div>}
    >
      {props.children}
    </SettingsRow>
  );
}

/** What it costs to get, beside the button that gets it. */
export function ModelDownloadButton(props: {
  name: string;
  size: string;
  disabled: boolean;
  onClick: () => void;
}) {
  const gt = useGT();
  return (
    <>
      <span className="text-xs tabular-nums text-muted-foreground">{props.size}</span>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost-muted"
            disabled={props.disabled}
            aria-label={gt`Download ${{ label: props.name }}`}
            onClick={props.onClick}
          />
        }
        label={<T>Download</T>}
      >
        <DownloadIcon />
      </SharedTooltipTrigger>
    </>
  );
}

export function ModelCancelButton(props: {
  name: string;
  size?: "icon-xs";
  disabled: boolean;
  onClick: () => void;
}) {
  const gt = useGT();
  const label = gt`Cancel ${{ name: props.name }} download`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size={props.size ?? "icon-sm"}
          variant="ghost-muted"
          aria-label={label}
          disabled={props.disabled}
          onClick={props.onClick}
        />
      }
      label={label}
    >
      <XIcon />
    </SharedTooltipTrigger>
  );
}

export function ModelRemoveButton(props: {
  name: string;
  size?: "icon-xs";
  /** The person's own file, which is only let go. */
  linked: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const gt = useGT();
  const label = props.linked
    ? gt`Stop using your ${{ name: props.name }} file; the file stays on disk`
    : gt`Delete ${{ name: props.name }}`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size={props.size ?? "icon-sm"}
          variant="ghost-muted"
          disabled={props.disabled}
          aria-label={label}
          onClick={props.onClick}
        />
      }
      label={label}
    >
      {props.linked ? <UnplugIcon /> : <Trash2Icon />}
    </SharedTooltipTrigger>
  );
}
