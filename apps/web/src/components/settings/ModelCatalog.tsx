import { CheckIcon, DownloadIcon, StarIcon, Trash2Icon, UnplugIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { UsageMeter } from "../chat/UsageMeter";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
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
        className="relative h-2 w-16 rounded-xs text-foreground forced-colors:border"
      >
        <UsageMeter track length="short" fill={percent} />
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

/** Deletes a model, or lets go of the person's own file, once they have said so. */
export function ModelRemoveButton(props: {
  name: string;
  size?: "icon-xs";
  /** The person's own file, which is only let go. Undefined where the environment won't say. */
  linked: boolean | undefined;
  /** The space it takes, in words. */
  space: string;
  /** What else stops working. */
  consequence?: string | undefined;
  disabled: boolean;
  onRemove: () => void;
}) {
  const gt = useGT();
  const [asking, setAsking] = useState(false);
  const { name, linked, space } = props;
  const label = linked
    ? gt`Stop using your ${{ name }} file; the file stays on disk`
    : gt`Delete ${{ name }}`;
  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            size={props.size ?? "icon-sm"}
            variant="ghost-muted"
            disabled={props.disabled}
            aria-label={label}
            onClick={() => setAsking(true)}
          />
        }
        label={label}
      >
        {linked ? <UnplugIcon /> : <Trash2Icon />}
      </SharedTooltipTrigger>
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {linked ? gt`Stop using ${{ name }}?` : gt`Delete ${{ name }}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {linked
                ? gt`Your file stays on disk.`
                : linked === false
                  ? gt`This frees ${{ space }}. To use it again, you’ll have to download it again.`
                  : gt`To use it again, you’ll have to download it again. If it’s your own file, that file stays on disk.`}
              {props.consequence ? ` ${props.consequence}` : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={props.disabled}
              onClick={() => {
                setAsking(false);
                props.onRemove();
              }}
            >
              {linked ? gt`Stop using` : gt({ context: "verb" })`Delete`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
