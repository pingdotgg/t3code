import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  Columns2Icon,
  ExternalLinkIcon,
  PilcrowIcon,
  Rows3Icon,
  TextWrapIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export interface DiffViewerToolbarProps {
  readonly headerLeading?: ReactNode;
  readonly headerTrailing?: ReactNode;
  readonly path: string;
  readonly oldPath: string | null;
  readonly hunkIndex: number;
  readonly hunkCount: number;
  readonly onPrevHunk: () => void;
  readonly onNextHunk: () => void;
  readonly fileIndex: number;
  readonly fileCount: number;
  readonly truncatedFiles: boolean;
  readonly onPrevFile?: (() => void) | undefined;
  readonly onNextFile?: (() => void) | undefined;
  readonly expandUnchanged: boolean;
  readonly canExpandUnchanged: boolean;
  readonly onToggleExpandUnchanged: () => void;
  readonly diffStyle: "split" | "unified";
  readonly onToggleDiffStyle: () => void;
  readonly ignoreWhitespace: boolean;
  readonly onToggleIgnoreWhitespace: () => void;
  readonly softWrap: boolean;
  readonly onToggleSoftWrap: () => void;
  readonly onPopOut?: (() => void) | undefined;
}

export function DiffViewerToolbar(props: DiffViewerToolbarProps) {
  const gt = useGT();
  const prevDiffLabel = gt("Previous Difference (Shift+F7)");
  const nextDiffLabel = gt("Next Difference (F7)");
  const collapseLabel = props.expandUnchanged
    ? gt("Collapse Unchanged Fragments")
    : gt("Expand All Unchanged Lines");
  const layoutLabel =
    props.diffStyle === "split"
      ? gt("Switch to Unified Viewer")
      : gt("Switch to Side-by-Side Viewer");
  const whitespaceLabel = gt("Ignore Whitespace");
  const wrapLabel = gt("Soft-Wrap");

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1.5 text-xs">
      {props.headerLeading}
      <div className="min-w-0 flex-1 truncate px-1 font-mono text-xs">
        {props.oldPath && props.oldPath !== props.path ? (
          <span className="text-muted-foreground">{`${props.oldPath} → `}</span>
        ) : null}
        <span className="font-medium text-foreground">{props.path}</span>
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        <HunkNavControls
          prevLabel={prevDiffLabel}
          nextLabel={nextDiffLabel}
          hunkIndex={props.hunkIndex}
          hunkCount={props.hunkCount}
          onPrevHunk={props.onPrevHunk}
          onNextHunk={props.onNextHunk}
        />
        {props.fileCount > 0 ? (
          <FileNavControls
            fileIndex={props.fileIndex}
            fileCount={props.fileCount}
            truncatedFiles={props.truncatedFiles}
            onPrevFile={props.onPrevFile}
            onNextFile={props.onNextFile}
          />
        ) : null}
        <span className="mx-1 h-3.5 w-px bg-border" aria-hidden />
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant={props.expandUnchanged ? "ghost" : "secondary"}
              aria-label={collapseLabel}
              aria-pressed={!props.expandUnchanged}
              disabled={!props.canExpandUnchanged}
              onClick={props.onToggleExpandUnchanged}
            />
          }
          label={collapseLabel}
        >
          {props.expandUnchanged ? (
            <ChevronsDownUpIcon aria-hidden />
          ) : (
            <ChevronsUpDownIcon aria-hidden />
          )}
        </SharedTooltipTrigger>

        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={layoutLabel}
              onClick={props.onToggleDiffStyle}
            />
          }
          label={layoutLabel}
        >
          {props.diffStyle === "split" ? <Columns2Icon aria-hidden /> : <Rows3Icon aria-hidden />}
        </SharedTooltipTrigger>

        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant={props.ignoreWhitespace ? "secondary" : "ghost"}
              aria-label={whitespaceLabel}
              aria-pressed={props.ignoreWhitespace}
              onClick={props.onToggleIgnoreWhitespace}
            />
          }
          label={whitespaceLabel}
        >
          <PilcrowIcon aria-hidden />
        </SharedTooltipTrigger>

        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant={props.softWrap ? "secondary" : "ghost"}
              aria-label={wrapLabel}
              aria-pressed={props.softWrap}
              onClick={props.onToggleSoftWrap}
            />
          }
          label={wrapLabel}
        >
          <TextWrapIcon aria-hidden />
        </SharedTooltipTrigger>

        {props.onPopOut ? (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Open in Separate Window")}
                onClick={props.onPopOut}
              />
            }
            label={gt("Open in Separate Window")}
          >
            <ExternalLinkIcon aria-hidden />
          </SharedTooltipTrigger>
        ) : null}
        {props.headerTrailing}
      </div>
    </div>
  );
}

function HunkNavControls(props: {
  readonly prevLabel: string;
  readonly nextLabel: string;
  readonly hunkIndex: number;
  readonly hunkCount: number;
  readonly onPrevHunk: () => void;
  readonly onNextHunk: () => void;
}) {
  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={props.prevLabel}
            disabled={props.hunkCount === 0 || props.hunkIndex <= 0}
            onClick={props.onPrevHunk}
          />
        }
        label={props.prevLabel}
      >
        <ArrowUpIcon aria-hidden />
      </SharedTooltipTrigger>
      <span className="px-1 font-mono text-2xs tabular-nums text-muted-foreground">
        {props.hunkCount > 0 ? `${props.hunkIndex + 1}/${props.hunkCount}` : "0/0"}
      </span>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={props.nextLabel}
            disabled={props.hunkCount === 0 || props.hunkIndex + 1 >= props.hunkCount}
            onClick={props.onNextHunk}
          />
        }
        label={props.nextLabel}
      >
        <ArrowDownIcon aria-hidden />
      </SharedTooltipTrigger>
    </>
  );
}

function FileNavControls(props: {
  readonly fileIndex: number;
  readonly fileCount: number;
  readonly truncatedFiles: boolean;
  readonly onPrevFile?: (() => void) | undefined;
  readonly onNextFile?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <>
      <span className="mx-1 h-3.5 w-px bg-border" aria-hidden />
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Previous file")}
            disabled={!props.onPrevFile}
            onClick={props.onPrevFile}
          />
        }
        label={gt("Previous file")}
      >
        <ChevronLeftIcon aria-hidden />
      </SharedTooltipTrigger>
      <span className="px-1 text-2xs tabular-nums text-muted-foreground">
        {`${props.fileIndex + 1}/${props.fileCount}${props.truncatedFiles ? "+" : ""}`}
      </span>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Next file")}
            disabled={!props.onNextFile}
            onClick={props.onNextFile}
          />
        }
        label={gt("Next file")}
      >
        <ChevronRightIcon aria-hidden />
      </SharedTooltipTrigger>
    </>
  );
}
