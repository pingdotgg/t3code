import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { EllipsisIcon, PencilIcon, PlusIcon, UserMinusIcon } from "lucide-react";
import { useState } from "react";

import {
  CAPTAIN_AVATAR_COLORS,
  CAPTAIN_NAME_SUGGESTIONS,
  captainBrief,
  useCaptainsStore,
  type CaptainProfile,
} from "../../capy/captainsStore";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { cn } from "../../lib/utils";
import { useThreadShell } from "../../state/entities";
import { compactAge } from "../../capy/compactAge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import * as Schema from "effect/Schema";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { CaptainAvatar } from "./CaptainAvatar";

export function CapySectionHeader({
  title,
  children,
}: {
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 pb-1" data-capy-section-header="">
      <span className="min-w-0 flex-1 truncate px-2 text-ui font-medium text-sidebar-foreground select-none">
        {title}
      </span>
      {children}
    </div>
  );
}

export function CapySectionIconButton({
  label,
  onClick,
  children,
  ...rest
}: {
  label: string;
  onClick?: () => void;
  children: React.ReactNode;
} & Omit<React.ComponentProps<"button">, "children">) {
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={label}
          onClick={onClick}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-(--sidebar-icon-color) hover:bg-sidebar-row-hover hover:text-sidebar-foreground [&_svg]:size-3.5"
          {...rest}
        />
      }
      label={label}
    >
      {children}
    </SharedTooltipTrigger>
  );
}

function CaptainRow({ threadKey, profile }: { threadKey: string; profile: CaptainProfile }) {
  const gt = useGT();
  const navigate = useNavigate();
  const ref = scopeThreadRef(profile.environmentId as EnvironmentId, profile.threadId as ThreadId);
  const shell = useThreadShell(ref);
  const routeRef = useThreadRouteRef();
  const active = routeRef !== null && scopedThreadKey(routeRef) === threadKey;
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(profile.name);
  const rename = useCaptainsStore((state) => state.rename);
  const dismiss = useCaptainsStore((state) => state.dismiss);
  const working = shell?.runtime !== null && shell?.runtime !== undefined;
  const subtitle = shell
    ? shell.hasPendingApprovals || shell.hasPendingUserInput
      ? gt`Needs your input`
      : shell.title
    : gt`Waiting for its first assignment`;

  const open = () => {
    if (!shell) {
      if (profile.draftId) {
        void navigate({ to: "/draft/$draftId", params: { draftId: profile.draftId } });
      }
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: profile.environmentId, threadId: profile.threadId },
    });
  };

  return (
    <div className="group/captain relative">
      <div
        role="link"
        tabIndex={0}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === "Enter") open();
        }}
        className={cn(
          "flex h-13 cursor-pointer items-start gap-2.5 rounded-md px-2 py-1.5 outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          active ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
          !shell && "opacity-70",
        )}
      >
        <CaptainAvatar name={profile.name} avatar={profile.avatar} unread={working} />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex h-5 min-w-0 items-center gap-2">
            {renaming ? (
              <input
                autoFocus
                value={draftName}
                onClick={(event) => event.stopPropagation()}
                onChange={(event) => setDraftName(event.currentTarget.value)}
                onBlur={() => {
                  if (draftName.trim()) rename(threadKey, draftName.trim());
                  setRenaming(false);
                }}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    setDraftName(profile.name);
                    setRenaming(false);
                  }
                }}
                className="min-w-0 flex-1 rounded bg-sidebar-control-surface px-1 text-sm text-sidebar-foreground outline-none ring-1 ring-ring"
              />
            ) : (
              <span className="min-w-0 flex-1 truncate text-sm leading-5 text-sidebar-foreground">
                {profile.name}
              </span>
            )}
            <span className="shrink-0 text-xs text-sidebar-muted-foreground tabular-nums group-hover/captain:opacity-0">
              {shell ? compactAge(shell.updatedAt) : null}
            </span>
          </span>
          <span
            className={cn(
              "truncate text-xs leading-4",
              shell?.hasPendingApprovals || shell?.hasPendingUserInput
                ? "text-primary"
                : "text-sidebar-muted-foreground",
            )}
          >
            {subtitle}
          </span>
        </span>
      </div>
      <Menu>
        <MenuTrigger
          render={
            <button
              type="button"
              aria-label={gt`Captain options`}
              className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-md text-sidebar-muted-foreground opacity-0 group-hover/captain:opacity-100 hover:bg-sidebar-row-hover hover:text-sidebar-foreground data-[popup-open]:opacity-100"
            />
          }
        >
          <EllipsisIcon className="size-4" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={() => setRenaming(true)}>
            <PencilIcon />
            {gt`Rename Captain`}
          </MenuItem>
          <MenuItem onClick={() => dismiss(threadKey)}>
            <UserMinusIcon />
            {gt`Return to threads`}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  );
}

function NewCaptainDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const captainCount = useCaptainsStore((state) => Object.keys(state.captains).length);
  const [name, setName] = useState(
    () => CAPTAIN_NAME_SUGGESTIONS[captainCount % CAPTAIN_NAME_SUGGESTIONS.length]!,
  );
  const [avatar, setAvatar] = useState(captainCount % CAPTAIN_AVATAR_COLORS.length);
  const { handleNewThread, defaultProjectRef } = useHandleNewThread();
  const promote = useCaptainsStore((state) => state.promote);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed || !defaultProjectRef) return;
    setBusy(true);
    try {
      const started = await handleNewThread(defaultProjectRef, { prompt: captainBrief(trimmed) });
      if (started) {
        const ref = scopeThreadRef(defaultProjectRef.environmentId, started.threadId);
        promote(scopedThreadKey(ref), {
          environmentId: ref.environmentId,
          threadId: ref.threadId,
          draftId: started.draftId,
          name: trimmed,
          avatar,
          createdAt: new Date().toISOString(),
        });
        onOpenChange(false);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{gt`New Captain`}</DialogTitle>
          <DialogDescription>
            {gt`A Captain is a long-running lead thread. It plans the work, hands each task to a crew thread, reviews what comes back, and reports to you here.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-3">
              <CaptainAvatar name={name} avatar={avatar} className="size-12 text-lg" />
              <Input
                aria-label={gt`Captain name`}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void create();
                }}
              />
            </div>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={gt`Avatar color`}>
              {CAPTAIN_AVATAR_COLORS.map(([background], index) => (
                <button
                  key={background}
                  type="button"
                  role="radio"
                  aria-checked={avatar === index}
                  aria-label={gt`Color ${{ index: index + 1 }}`}
                  onClick={() => setAvatar(index)}
                  className={cn(
                    "size-7 rounded-md ring-offset-2 ring-offset-popover",
                    avatar === index && "ring-2 ring-ring",
                  )}
                  style={{ background }}
                />
              ))}
            </div>
            {defaultProjectRef ? null : (
              <p className="text-sm text-muted-foreground">
                {gt`Add a project first. A Captain works in one project.`}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {gt`Cancel`}
          </Button>
          <Button
            disabled={busy || !name.trim() || !defaultProjectRef}
            onClick={() => void create()}
          >
            {gt`Create Captain`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const CaptainsCollapsed = Schema.Boolean;

/** The sidebar's Captains section: lead threads with their names and avatars. */
export function CapySidebarCaptains() {
  const gt = useGT();
  const captains = useCaptainsStore((state) => state.captains);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [hidden, setHidden] = useLocalStorage(
    "capy:sidebar:captains-hidden",
    false,
    CaptainsCollapsed,
  );
  const entries = Object.entries(captains).toSorted(([, a], [, b]) =>
    a.createdAt.localeCompare(b.createdAt),
  );

  return (
    <div
      className="hidden shrink-0 flex-col pt-5 pb-1 md:flex"
      style={{ paddingInline: "var(--sidebar-content-inset)" }}
    >
      <CapySectionHeader title={gt`Captains`}>
        <CapySectionIconButton label={gt`New Captain`} onClick={() => setDialogOpen(true)}>
          <PlusIcon />
        </CapySectionIconButton>
        <Menu>
          <MenuTrigger
            render={
              <button
                type="button"
                aria-label={gt`Captains options`}
                className="flex size-7 shrink-0 items-center justify-center rounded-md text-(--sidebar-icon-color) hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
              />
            }
          >
            <EllipsisIcon className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => setHidden(!hidden)}>
              {hidden ? gt`Show Captains` : gt`Collapse Captains`}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </CapySectionHeader>
      {hidden ? null : entries.length === 0 ? (
        <button
          type="button"
          onClick={() => setDialogOpen(true)}
          className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-ui text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
        >
          <span className="flex size-8 items-center justify-center rounded-md border border-dashed border-sidebar-muted-foreground/40">
            <PlusIcon className="size-4" />
          </span>
          {gt`Add a Captain`}
        </button>
      ) : (
        entries.map(([threadKey, profile]) => (
          <CaptainRow key={threadKey} threadKey={threadKey} profile={profile} />
        ))
      )}
      {dialogOpen ? <NewCaptainDialog open={dialogOpen} onOpenChange={setDialogOpen} /> : null}
    </div>
  );
}
