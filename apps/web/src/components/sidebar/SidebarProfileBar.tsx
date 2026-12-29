import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, FolderIcon, LayoutGridIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { cn, randomUUID } from "../../lib/utils";
import { PROJECT_ICON_COLORS, projectIconColorClassName } from "../../projectIconColors";
import {
  adjacentProfileId,
  type ProfileAction,
  type SidebarProfile,
  type SidebarProfiles,
} from "../../sidebarProfiles";
import type { Project } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { indexProfileProjects, profileBadges, profilePriority } from "./threadActivity";
import { attachProfileSwipe } from "./profileSwipe";

interface ProfileProps {
  projects: readonly Project[];
  onChange: (action: ProfileAction) => void;
}

const badgeColor = {
  attention: "bg-amber-500 dark:bg-amber-300",
  failed: "bg-red-500 dark:bg-red-400",
  done: "bg-emerald-500 dark:bg-emerald-400",
  working: "bg-sky-500 dark:bg-sky-400",
};

export function SidebarProfileBar({
  state,
  projects,
  excludedEnvironmentIds,
  threads,
  delegatedUnderParent,
  now,
  onChange,
  onEdit,
}: ProfileProps & {
  state: SidebarProfiles;
  excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  threads: readonly EnvironmentThreadShell[];
  delegatedUnderParent: ReadonlySet<string>;
  now: string;
  onEdit: (profile: SidebarProfile | "new") => void;
}) {
  const gt = useGT();
  const all = gt`All projects`;
  const add = gt`New profile`;
  const [hud, setHud] = useState<string | null>(null);
  const lastVisited = useUiStateStore((s) => s.threadLastVisitedAtById);
  const available = new Set(
    (state.profiles.length ? projects : [])
      .filter((p) => isPickableProjectMember(p) && !excludedEnvironmentIds.has(p.environmentId))
      .map((p) => scopedProjectKey(scopeProjectRef(p.environmentId, p.id))),
  );
  const badges = profileBadges({
    index: indexProfileProjects(state, available),
    threads,
    delegatedUnderParent,
    lastVisited,
    now,
  });
  const labels = {
    attention: gt`Needs you`,
    failed: gt`Failed`,
    done: gt`Done`,
    working: gt`Working`,
  };
  const select = useStableCallback((step: -1 | 1) => {
    const id = adjacentProfileId(state, step);
    onChange({ type: "select", id });
    return state.profiles.find((p) => p.id === id)?.name ?? all;
  });
  const bindSwipe = useStableCallback((bar: HTMLDivElement | null) => {
    if (bar?.parentElement) return attachProfileSwipe(bar.parentElement, select, setHud);
  });
  const chips = [null, ...state.profiles];
  const focusAfterChange = useRef(false);
  const reveal = (button: HTMLButtonElement | null) => {
    if (!button) return;
    if (focusAfterChange.current) {
      button.focus({ preventScroll: true });
      focusAfterChange.current = false;
    }
    button.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  return (
    <div
      ref={state.profiles.length ? bindSwipe : undefined}
      data-sidebar-profiles=""
      role="group"
      aria-label={gt`Sidebar profiles`}
      className="flex shrink-0 items-center gap-1 border-t border-sidebar-border px-2 [-webkit-app-region:no-drag]"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto overscroll-x-contain px-1 py-2 [scrollbar-width:none]">
        {chips.map((profile, index) => {
          const id = profile?.id ?? null;
          const active = state.activeId === id;
          const name = profile?.name ?? all;
          const counts = badges.get(id);
          const best = counts && profilePriority.find((key) => counts[key] > 0);
          const summary =
            counts &&
            profilePriority
              .filter((key) => counts[key])
              .map((key) => `${labels[key]}: ${counts[key]}`)
              .join(" · ");
          return (
            <SharedTooltipTrigger
              key={id === null ? "all" : `profile:${id}`}
              className="pointer-events-none"
              label={
                <span className="flex max-w-64 flex-col gap-1 wrap-anywhere">
                  <span>{name}</span>
                  {summary && <span>{summary}</span>}
                  {profile && <span>{gt`Edit profile`} · F2</span>}
                </span>
              }
              render={
                <button
                  type="button"
                  aria-label={name}
                  aria-pressed={active}
                  aria-description={summary}
                  ref={active ? reveal : undefined}
                  className={cn(
                    "relative flex h-7 min-w-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md text-xs font-semibold outline-none hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:h-11 pointer-coarse:min-w-11",
                    profile ? projectIconColorClassName(profile.color) : "text-sidebar-foreground",
                    active ? "bg-current/10 ring-1 ring-current" : "bg-current/5",
                    active && profile && "max-w-32 px-2",
                  )}
                  onClick={() => {
                    if (active && profile) onEdit(profile);
                    else onChange({ type: "select", id });
                  }}
                  onDoubleClick={() => {
                    if (profile) onEdit(profile);
                  }}
                  onContextMenu={(event) => {
                    if (!profile) return;
                    event.preventDefault();
                    event.currentTarget.focus();
                    onEdit(profile);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "F2" && profile) {
                      event.preventDefault();
                      onEdit(profile);
                    }
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    event.stopPropagation();
                    const step = event.key === "ArrowLeft" ? -1 : 1;
                    const next = chips[(index + step + chips.length) % chips.length];
                    if (chips.length > 1) {
                      focusAfterChange.current = true;
                      onChange({ type: "select", id: next?.id ?? null });
                    }
                  }}
                >
                  {!profile ? (
                    <LayoutGridIcon className="size-4" />
                  ) : active ? (
                    <>
                      <span className="size-1.5 shrink-0 rounded-full bg-current" />
                      <span dir="auto" className="truncate">
                        {name}
                      </span>
                    </>
                  ) : (
                    <span aria-hidden>{Array.from(name)[0]?.toLocaleUpperCase()}</span>
                  )}
                  {best && (
                    <span
                      aria-hidden
                      className={cn(
                        "absolute -end-0.5 -top-0.5 size-2 rounded-full ring-2 ring-sidebar",
                        badgeColor[best],
                      )}
                    />
                  )}
                </button>
              }
            />
          );
        })}
      </div>
      <SharedTooltipTrigger
        label={add}
        className="pointer-events-none"
        render={
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={add}
            onClick={() => onEdit("new")}
          >
            <PlusIcon />
          </Button>
        }
      />
      <div
        role="status"
        className="pointer-events-none absolute inset-x-3 top-1/2 z-30 flex justify-center"
      >
        {hud && state.profiles.length > 0 ? (
          <span className="max-w-full truncate rounded-lg border border-border bg-popover px-3 py-1.5 text-sm font-medium text-popover-foreground shadow-md">
            {hud}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function SidebarProfileEditor({
  profile,
  projects,
  environments,
  onChange,
  onClose,
}: ProfileProps & {
  profile: SidebarProfile | null;
  environments: ReadonlyMap<EnvironmentId, string>;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const [name, setName] = useState(profile?.name ?? "");
  const [color, setColor] = useState<ProjectIconColor>(profile?.color ?? "blue");
  const [members, setMembers] = useState(
    () => new Map(profile?.projects.map((ref) => [scopedProjectKey(ref), ref])),
  );
  const [search, setSearch] = useState("");
  const [confirming, setConfirming] = useState(false);
  const query = search.trim().toLocaleLowerCase();
  const matches = projects.filter(
    (p) =>
      isPickableProjectMember(p) &&
      (!query ||
        [p.title, p.workspaceRoot, environments.get(p.environmentId)].some((s) =>
          s?.toLocaleLowerCase().includes(query),
        )),
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {confirming ? gt`Delete profile?` : profile ? gt`Edit profile` : gt`New profile`}
          </DialogTitle>
        </DialogHeader>
        {confirming && profile ? (
          <>
            <DialogPanel>
              <p className="wrap-anywhere font-medium">{profile.name}</p>
              <p className="text-sm text-muted-foreground">
                <T>Projects and threads will not be deleted.</T>
              </p>
            </DialogPanel>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setConfirming(false)}>
                <XIcon />
                <T>Cancel</T>
              </Button>
              <Button
                variant="destructive"
                onClick={() => onChange({ type: "delete", id: profile.id })}
              >
                <Trash2Icon />
                <T>Delete</T>
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogPanel>
              <form
                id={formId}
                className="space-y-3 text-sm"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!name.trim()) return;
                  onChange({
                    type: profile ? "edit" : "create",
                    profile: {
                      id: profile?.id ?? randomUUID(),
                      name: name.trim(),
                      color,
                      projects: [...members.values()],
                      ...(profile?.appearance ? { appearance: profile.appearance } : {}),
                      ...(profile?.interface ? { interface: profile.interface } : {}),
                    },
                  });
                }}
              >
                <label className="grid gap-1">
                  <T>Name</T>
                  <Input
                    required
                    maxLength={48}
                    value={name}
                    onValueChange={setName}
                    aria-invalid={name.length > 0 && !name.trim()}
                  />
                </label>
                <fieldset>
                  <legend>
                    <T>Color</T>
                  </legend>
                  <div className="mt-1 grid grid-cols-9 gap-1">
                    {PROJECT_ICON_COLORS.map((item) => (
                      <SharedTooltipTrigger
                        key={item.value}
                        label={m(item.label)}
                        className="pointer-events-none"
                        render={
                          <button
                            type="button"
                            aria-label={m(item.label)}
                            aria-pressed={color === item.value}
                            onClick={() => setColor(item.value)}
                            className="flex h-7 cursor-pointer items-center justify-center rounded-md outline-none hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            <span
                              className={cn(
                                "flex size-5 items-center justify-center rounded-md",
                                item.swatchClassName,
                                color === item.value &&
                                  "ring-1 ring-foreground ring-offset-2 ring-offset-popover",
                              )}
                            >
                              {color === item.value && (
                                <CheckIcon className="size-4 text-white drop-shadow-sm" />
                              )}
                            </span>
                          </button>
                        }
                      />
                    ))}
                  </div>
                </fieldset>
                <div className="flex items-center gap-2">
                  <span>
                    <T>Projects</T>
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">{members.size}</span>
                </div>
                <Input
                  type="search"
                  aria-label={gt`Search projects`}
                  placeholder={gt`Search projects`}
                  value={search}
                  onValueChange={setSearch}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.preventDefault();
                  }}
                />
                <div className="max-h-48 overflow-y-auto overscroll-contain">
                  {matches.length === 0 && (
                    <p className="py-4 text-center text-muted-foreground">
                      <T>No projects found</T>
                    </p>
                  )}
                  {matches.map((p) => {
                    const ref = scopeProjectRef(p.environmentId, p.id);
                    const key = scopedProjectKey(ref);
                    return (
                      <label
                        key={key}
                        className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-1.5 hover:bg-accent"
                      >
                        <Checkbox
                          checked={members.has(key)}
                          onCheckedChange={(checked) => {
                            const next = new Map(members);
                            if (checked) next.set(key, ref);
                            else next.delete(key);
                            setMembers(next);
                          }}
                        />
                        <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span dir="auto" className="truncate">
                              {p.title}
                            </span>
                            <span className="ms-auto max-w-1/2 shrink-0 truncate text-xs text-muted-foreground">
                              {environments.get(p.environmentId) ?? p.environmentId}
                            </span>
                          </span>
                          <SharedTooltipTrigger
                            label={p.workspaceRoot}
                            className="pointer-events-none"
                            render={
                              <span
                                dir="rtl"
                                className="block truncate text-left text-xs text-muted-foreground"
                              >
                                <bdi dir="ltr">{p.workspaceRoot}</bdi>
                              </span>
                            }
                          />
                        </span>
                      </label>
                    );
                  })}
                </div>
              </form>
            </DialogPanel>
            <DialogFooter>
              {profile && (
                <Button variant="ghost-destructive" onClick={() => setConfirming(true)}>
                  <Trash2Icon />
                  <T>Delete</T>
                </Button>
              )}
              <span className="flex-1" />
              <Button variant="ghost" onClick={onClose}>
                <XIcon />
                <T>Cancel</T>
              </Button>
              <Button type="submit" form={formId} disabled={!name.trim()}>
                <CheckIcon />
                <T>Save</T>
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
