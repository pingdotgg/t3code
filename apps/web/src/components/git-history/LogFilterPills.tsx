import { secondTick } from "@t3tools/client-runtime/clock";
import type { GitHistoryRepository } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CalendarIcon,
  CornerDownRightIcon,
  FolderSearchIcon,
  GitBranchIcon,
  UserIcon,
} from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { stripRefPrefix } from "./fileTreeModel";
import { formatGitTabularDate } from "./gitTimestamp";

export function BranchFilterPill(props: {
  readonly repository: GitHistoryRepository;
  readonly selectedBranch: string;
  readonly onSelectBranch: (refName: string) => void;
}) {
  const gt = useGT();
  const label = props.selectedBranch ? stripRefPrefix(props.selectedBranch) : gt("Branch");
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={props.selectedBranch ? "secondary" : "outline"}
            aria-label={gt("Branch filter")}
          />
        }
      >
        <GitBranchIcon aria-hidden />
        <span className="max-w-24 truncate">{label}</span>
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuItem onClick={() => props.onSelectBranch("")}>
          <MenuItemLabel>{gt("All branches and tags")}</MenuItemLabel>
        </MenuItem>
        {props.repository.head ? (
          <MenuItem
            onClick={() =>
              props.onSelectBranch(
                props.repository.branch ? `refs/heads/${props.repository.branch}` : "HEAD",
              )
            }
          >
            <MenuItemLabel>{gt("HEAD (Current Branch)")}</MenuItemLabel>
          </MenuItem>
        ) : null}
        <MenuSeparator />
        {props.repository.refs.slice(0, 60).map((ref) => (
          <MenuItem key={ref.name} onClick={() => props.onSelectBranch(ref.name)}>
            <MenuItemLabel>{stripRefPrefix(ref.name)}</MenuItemLabel>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

export function AuthorFilterPill(props: {
  readonly repository: GitHistoryRepository;
  readonly author: string;
  readonly onApply: (author: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(props.author);
  const meValue = props.repository.userEmail ?? props.repository.userName ?? null;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(props.author);
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={props.author ? "secondary" : "outline"}
            aria-label={gt("User")}
          />
        }
      >
        <UserIcon aria-hidden />
        <span className="max-w-20 truncate">{props.author || gt("User")}</span>
      </PopoverTrigger>
      <PopoverPopup align="start" width="sm" padding="compact">
        <div className="grid gap-2 text-xs">
          {meValue ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                props.onApply(meValue);
                setOpen(false);
              }}
            >
              {gt("Me ({user})", { user: meValue })}
            </Button>
          ) : null}
          <label className="grid gap-1">
            {gt("Author")}
            <Input
              size="sm"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={gt("Name or email")}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  props.onApply(draft);
                  setOpen(false);
                }
              }}
            />
          </label>
          <div className="flex justify-end gap-1">
            <Button
              type="button"
              size="xs"
              onClick={() => {
                props.onApply(draft);
                setOpen(false);
              }}
            >
              {gt("Apply")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function DateFilterPill(props: {
  readonly since: string;
  readonly until: string;
  readonly onApply: (since: string, until: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [sinceDraft, setSinceDraft] = useState(props.since);
  const [untilDraft, setUntilDraft] = useState(props.until);
  const [rangeError, setRangeError] = useState(false);

  const applyPresetDays = (daysBack: number) => {
    const nowMs = secondTick.getSnapshot();
    const now = new Date(nowMs);
    const start = new Date(nowMs - daysBack * 86_400_000);
    props.onApply(formatGitTabularDate(start), formatGitTabularDate(now));
    setRangeError(false);
    setOpen(false);
  };

  const hasDate = Boolean(props.since || props.until);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setSinceDraft(props.since);
          setUntilDraft(props.until);
          setRangeError(false);
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={hasDate ? "secondary" : "outline"}
            aria-label={gt("Date")}
          />
        }
      >
        <CalendarIcon aria-hidden />
        <span>{gt("Date")}</span>
      </PopoverTrigger>
      <PopoverPopup align="start" width="sm" padding="compact">
        <div className="grid gap-2 text-xs">
          <div className="flex flex-wrap gap-1">
            <Button type="button" size="xs" variant="outline" onClick={() => applyPresetDays(0)}>
              {gt("Today")}
            </Button>
            <Button type="button" size="xs" variant="outline" onClick={() => applyPresetDays(1)}>
              {gt("Last 24 hours")}
            </Button>
            <Button type="button" size="xs" variant="outline" onClick={() => applyPresetDays(7)}>
              {gt("Last 7 days")}
            </Button>
            <Button type="button" size="xs" variant="outline" onClick={() => applyPresetDays(30)}>
              {gt("Last 30 days")}
            </Button>
          </div>
          <label className="grid gap-1">
            {gt("From")}
            <Input
              size="sm"
              type="date"
              value={sinceDraft}
              onChange={(e) => setSinceDraft(e.target.value)}
            />
          </label>
          <label className="grid gap-1">
            {gt("Through")}
            <Input
              size="sm"
              type="date"
              value={untilDraft}
              onChange={(e) => setUntilDraft(e.target.value)}
            />
          </label>
          {rangeError ? (
            <p role="alert" className="text-xs text-destructive">
              {gt("The start date must not be after the end date.")}
            </p>
          ) : null}
          <div className="flex justify-end gap-1">
            <Button
              type="button"
              size="xs"
              onClick={() => {
                if (sinceDraft && untilDraft && sinceDraft > untilDraft) {
                  setRangeError(true);
                  return;
                }
                props.onApply(sinceDraft, untilDraft);
                setOpen(false);
              }}
            >
              {gt("Apply")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function PathFilterPill(props: {
  readonly path: string;
  readonly onApply: (path: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(props.path);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(props.path);
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={props.path ? "secondary" : "outline"}
            aria-label={gt("Paths")}
          />
        }
      >
        <FolderSearchIcon aria-hidden />
        <span dir={props.path ? "ltr" : undefined} className="max-w-20 truncate">
          {props.path || gt("Paths")}
        </span>
      </PopoverTrigger>
      <PopoverPopup align="start" width="sm" padding="compact">
        <div className="grid gap-2 text-xs">
          <label className="grid gap-1">
            {gt("File or directory")}
            <Input
              dir="ltr"
              size="sm"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={gt("Repository-relative path")}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  props.onApply(draft);
                  setOpen(false);
                }
              }}
            />
          </label>
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              onClick={() => {
                props.onApply(draft);
                setOpen(false);
              }}
            >
              {gt("Apply")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

const HEX_REVISION_RE = /^[0-9a-fA-F]{7,64}$/;

export function GoToRevisionPopover(props: {
  readonly repository: GitHistoryRepository;
  readonly onLocate: (sha: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [invalidError, setInvalidError] = useState(false);
  const submit = () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (trimmed.toUpperCase() === "HEAD" && props.repository.head) {
      props.onLocate(props.repository.head);
      setInvalidError(false);
      setValue("");
      setOpen(false);
      return;
    }
    const matchedRef = props.repository.refs.find(
      (ref) => ref.name === trimmed || stripRefPrefix(ref.name) === trimmed,
    );
    if (matchedRef) {
      props.onLocate(matchedRef.sha);
      setInvalidError(false);
      setValue("");
      setOpen(false);
      return;
    }
    if (!HEX_REVISION_RE.test(trimmed)) {
      setInvalidError(true);
      return;
    }
    props.onLocate(trimmed.toLowerCase());
    setInvalidError(false);
    setValue("");
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setInvalidError(false);
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Go to Hash / Branch / Tag")}
          />
        }
      >
        <CornerDownRightIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup align="end" width="sm" padding="compact">
        <div className="grid gap-2 text-xs">
          <label className="grid gap-1">
            {gt("Hash, branch, or tag")}
            <Input
              size="sm"
              font="mono"
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                if (invalidError) setInvalidError(false);
              }}
              aria-label={gt("Commit SHA")}
              placeholder={gt("Go to commit SHA")}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submit();
                }
              }}
            />
          </label>
          {invalidError ? (
            <p role="alert" className="text-xs text-destructive">
              {gt("Enter a 7-64 hex commit SHA or an existing branch/tag name.")}
            </p>
          ) : null}
          <div className="flex justify-end">
            <Button type="button" size="xs" onClick={submit}>
              {gt("Go to commit")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
