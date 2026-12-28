import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  SearchIcon,
  Trash2Icon,
  UnplugIcon,
  XIcon,
} from "lucide-react";
import { part, plural, T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { UsageMeter } from "../chat/UsageMeter";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";

export interface ModelDownload {
  readonly percent: number;
  readonly verifying: boolean;
}

/** One downloadable model, as any other setting: its name, one line on it, and what to do with it. */
export function ModelRow(props: {
  id?: string | undefined;
  name: string;
  /** What the line leaves out, on hover. */
  details: ReactNode;
  /** A word on why it stands out, such as Recommended. */
  role?: string | undefined;
  line?: string | undefined;
  selected: boolean;
  /** Replaces the line while it runs, so the rows below stay put. */
  download?: ModelDownload | undefined;
  actions: ReactNode;
  children?: ReactNode;
}) {
  const gt = useGT();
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
            {props.role}
          </span>
        ) : undefined
      }
      description={
        download ? (
          <span className="flex items-center gap-2.5">
            <span
              role="progressbar"
              aria-label={gt`${{ name }} download progress`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={download.percent}
              className="relative h-1 w-40 rounded-full text-foreground forced-colors:border"
            >
              <UsageMeter track fill={download.percent} />
            </span>
            <span className="tabular-nums">
              {download.verifying
                ? gt`Verifying download…`
                : gt`${{ percent: download.percent }}% downloaded`}
            </span>
          </span>
        ) : (
          props.line
        )
      }
      control={<div className="flex items-center gap-1.5">{props.actions}</div>}
    >
      {props.children}
    </SettingsRow>
  );
}

/** The whole catalog, folded under the few models worth choosing between. */
export function AllModels<Sort extends string>(props: {
  /** How many it holds beyond the ones above. */
  count: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  searchLabel: string;
  search: string;
  onSearch: (search: string) => void;
  sort: Sort;
  /** Each order's label, in menu order. */
  sortLabels: Record<Sort, string>;
  onSort: (sort: Sort) => void;
  /** The rows it opens to. */
  children: readonly ReactNode[];
  footer?: ReactNode;
}) {
  const gt = useGT();
  const { open, search, onSearch, sort, sortLabels } = props;
  return (
    <div className="@container/voice-models">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => props.onOpenChange(!open)}
        className="flex h-11 w-full cursor-pointer items-center gap-1.5 text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {gt`${plural({ count: props.count }, { one: part`${{ count: props.count }} more model`, other: part`${{ count: props.count }} more models` })}`}
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </button>
      {open ? (
        <>
          <div className="flex min-w-0 items-center gap-2 pb-2">
            <InputGroup className="min-w-0 flex-1">
              <InputGroupAddon>
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              {/* Native search inputs clear on Escape even during IME composition. */}
              <InputGroupInput
                size="sm"
                type="text"
                role="searchbox"
                aria-label={props.searchLabel}
                placeholder={gt`Search models`}
                value={search}
                onChange={(event) => onSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.defaultPrevented) return;
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  const composing = event.nativeEvent.isComposing || event.keyCode === 229;
                  if (!composing && !search && !event.repeat) return;
                  event.stopPropagation();
                  if (composing) return;
                  event.preventDefault();
                  onSearch("");
                }}
              />
            </InputGroup>
            <Menu>
              <MenuTrigger
                render={<Button size="sm" variant="ghost-muted" />}
                aria-label={gt`Sort models: ${{ sort: sortLabels[sort] }}`}
              >
                {sortLabels[sort]}
                <ChevronDownIcon className="size-3.5" />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuRadioGroup value={sort} onValueChange={(value) => props.onSort(value as Sort)}>
                  {(Object.keys(sortLabels) as Sort[]).map((value) => (
                    <MenuRadioItem key={value} value={value} closeOnClick>
                      <span className="flex items-center justify-between gap-3">
                        {sortLabels[value]}
                        <MenuRadioItemIndicator />
                      </span>
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          </div>
          {props.children.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              <T>No models match.</T>
            </p>
          ) : (
            <div className="divide-y divide-border/50">{props.children}</div>
          )}
          {props.footer}
        </>
      ) : null}
    </div>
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

export function ModelCancelButton(props: { name: string; disabled: boolean; onClick: () => void }) {
  const gt = useGT();
  const label = gt`Cancel ${{ name: props.name }} download`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-sm"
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

/** Out of the way until its row has the pointer or the keyboard. */
export function ModelRemoveButton(props: {
  name: string;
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
    <span className="flex opacity-0 transition-opacity group-focus-within/settings-row:opacity-100 group-hover/settings-row:opacity-100 pointer-coarse:opacity-100">
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-sm"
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
    </span>
  );
}
