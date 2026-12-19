import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  filterVisibleThreadListThreads,
  type FilterVisibleThreadListOptions,
} from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { CheckIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn, isMacPlatform } from "~/lib/utils";
import { PROJECT_ICON_COLORS, projectIconColorClassName } from "~/projectIconColors";
import {
  selectSidebarProfile,
  useSidebarProfilesStore,
  type SidebarProfile,
} from "~/sidebarProfilesStore";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  resolveThreadStatusPill,
  type ThreadStatusBadgeKind,
  type ThreadStatusPill,
} from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup } from "../ui/popover";
import { usePortalContainer } from "../ui/portal-container";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarProfileIcon } from "./SidebarProfileIcon";
import { dealProfile, listenForProfileSwipes } from "./sidebarProfileSwipe";

const rank = { attention: 4, failed: 3, done: 2, working: 1 } satisfies Record<
  ThreadStatusBadgeKind,
  number
>;

type BadgeTally = Record<ThreadStatusBadgeKind, number> & {
  kind: ThreadStatusBadgeKind;
  dotClass: string;
  pulse: boolean;
};
export type ProfileBadge = Readonly<BadgeTally>;

export function resolveProfileBadges(
  input: Pick<FilterVisibleThreadListOptions, "delegatedUnderParent" | "homeThread"> & {
    readonly profiles: readonly SidebarProfile[];
    readonly projectGroupByKey: ReadonlyMap<string, Pick<SidebarProjectSnapshot, "projectKey">>;
    readonly threads: readonly EnvironmentThreadShell[];
    readonly now: string;
    readonly lastVisitedAt: (thread: EnvironmentThreadShell) => string | undefined;
  },
): ReadonlyMap<string | null, ProfileBadge> {
  const profileIds = new Map<string, string[]>();
  for (const profile of input.profiles) {
    for (const key of profile.projectKeys) {
      const ids = profileIds.get(key);
      if (ids) ids.push(profile.id);
      else profileIds.set(key, [profile.id]);
    }
  }
  const badges = new Map<string | null, BadgeTally>();
  function add(
    id: string | null,
    pill: ThreadStatusPill & { readonly badgeKind: ThreadStatusBadgeKind },
  ) {
    const kind = pill.badgeKind;
    let badge = badges.get(id);
    if (!badge) {
      badge = {
        kind,
        dotClass: pill.dotClass,
        pulse: pill.pulse,
        attention: 0,
        failed: 0,
        done: 0,
        working: 0,
      };
      badges.set(id, badge);
    } else if (rank[kind] > rank[badge.kind]) {
      badge.kind = kind;
      badge.dotClass = pill.dotClass;
      badge.pulse = pill.pulse;
    }
    badge[kind]++;
  }
  for (const thread of filterVisibleThreadListThreads(input.threads, input)) {
    if (effectiveSnoozed(thread, input)) continue;
    const lastVisitedAt = input.lastVisitedAt(thread);
    const pill = resolveThreadStatusPill({
      thread: lastVisitedAt === thread.lastVisitedAt ? thread : { ...thread, lastVisitedAt },
    });
    if (!pill?.badgeKind) continue;
    const badgedPill = { ...pill, badgeKind: pill.badgeKind };
    add(null, badgedPill);
    const group = input.projectGroupByKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (!group) continue;
    for (const id of profileIds.get(group.projectKey) ?? []) add(id, badgedPill);
  }
  return badges;
}

function BadgeSummary({ badge }: { readonly badge: ProfileBadge }) {
  const gt = useGT();
  const { attention, failed, done, working } = badge;
  const parts = [
    attention > 0 &&
      gt`${plural({ attention }, { one: part`${{ attention }} needs you`, other: part`${{ attention }} need you` })}`,
    failed > 0 &&
      gt`${plural({ failed }, { one: part`${{ failed }} failed thread`, other: part`${{ failed }} failed threads` })}`,
    done > 0 &&
      gt`${plural({ done }, { one: part`${{ done }} finished thread`, other: part`${{ done }} finished threads` })}`,
    working > 0 &&
      gt`${plural({ working }, { one: part`${{ working }} running thread`, other: part`${{ working }} running threads` })}`,
  ];
  return <span>{parts.filter(Boolean).join(" · ")}</span>;
}

function ProfileSwitchHud({
  rect,
  profile,
  dismiss,
}: {
  readonly rect: DOMRect;
  readonly profile: SidebarProfile | null;
  readonly dismiss: () => void;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const portal = usePortalContainer();
  const card = useRef<HTMLDivElement>(null);
  const { left, top, width, height } = rect;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss the overlay after the profile switch animation
  useEffect(() => {
    if (!view.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      card.current?.animate(
        [
          { opacity: 1, scale: 1 },
          { opacity: 0, scale: 0.95 },
        ],
        {
          delay: 550,
          duration: 200,
          fill: "forwards",
        },
      );
    }
    const timer = view.setTimeout(dismiss, 750);
    return () => view.clearTimeout(timer);
  }, [view, dismiss]);

  return createPortal(
    <div
      aria-live="polite"
      className="pointer-events-none fixed z-100 grid place-items-center"
      style={{ left, top, width, height }}
    >
      <div
        ref={card}
        className="flex max-w-[90%] items-center gap-2 rounded-full border border-foreground/10 bg-popover/80 py-1.5 ps-1.5 pe-3.5 text-sm font-medium text-foreground shadow-lg backdrop-blur-md"
      >
        <span className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground">
          <SidebarProfileIcon profile={profile} />
        </span>
        <span className="truncate">{profile?.name ?? gt`All projects`}</span>
      </div>
    </div>,
    portal ?? view.document.body,
  );
}

export function SidebarProfileBar(props: {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly badges: ReadonlyMap<string | null, ProfileBadge>;
  readonly projectScopeKeys: readonly string[];
}) {
  const gt = useGT();
  const messages = useMessages();
  const view = useOwnerWindow();
  const profiles = useSidebarProfilesStore((state) => state.profiles);
  const activeId = useSidebarProfilesStore((state) => state.activeProfileId);
  const editingId = useSidebarProfilesStore((state) => state.pendingEditProfileId);
  const edit = useSidebarProfilesStore((state) => state.requestEditProfile);
  const closeEditor = useSidebarProfilesStore((state) => state.clearPendingEditProfile);
  const createProfile = useSidebarProfilesStore((state) => state.createProfile);
  const editing = profiles.find((profile) => profile.id === editingId);
  const bar = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  const [hud, setHud] = useState<DOMRect | null>(null);
  const dismiss = useStableCallback(() => setHud(null));
  const order = [null, ...profiles];
  const index = order.findIndex((profile) => (profile?.id ?? null) === activeId);
  const hasProfiles = profiles.length > 0;

  function showSwitch(direction: number) {
    const sidebar = bar.current?.closest<HTMLElement>('[data-slot="sidebar"]');
    if (!sidebar) return;
    setHud(sidebar.getBoundingClientRect());
    dealProfile(sidebar, direction);
  }

  function switchTo(profile: SidebarProfile | null, direction: number) {
    selectSidebarProfile(profile?.id ?? null);
    showSwitch(direction);
  }

  const step = useStableCallback((direction: number) => {
    const next = order[(index + direction + order.length) % order.length];
    if (next !== undefined) switchTo(next, direction);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- trackpad events arrive anywhere over the sidebar
  useEffect(() => {
    if (!hasProfiles || !isMacPlatform(view.navigator.platform)) return;
    const sidebar = bar.current?.closest<HTMLElement>('[data-slot="sidebar"]');
    if (sidebar) return listenForProfileSwipes(sidebar, step);
  }, [hasProfiles, step, view]);

  return (
    <div
      ref={bar}
      data-sidebar-profile-swipe={hasProfiles ? "" : undefined}
      className="flex shrink-0 items-center gap-1 overflow-x-auto px-(--sidebar-content-inset) pt-1.5 pb-1 [scrollbar-width:none]"
    >
      {order.map((profile, position) => {
        const id = profile?.id ?? null;
        const name = profile?.name ?? gt`All projects`;
        const badge = props.badges.get(id);
        return (
          <ProfileChip
            key={id === null ? "all" : `profile:${id}`}
            anchor={id !== null && id === editingId ? anchor : undefined}
            name={name}
            profile={profile}
            active={id === activeId}
            badge={badge}
            tooltipDisabled={editing !== undefined}
            onClick={() => {
              if (activeId !== id || (id === null && props.projectScopeKeys.length > 0)) {
                switchTo(profile, position > index ? 1 : -1);
              }
            }}
            onEdit={profile ? () => edit(profile.id) : undefined}
          >
            <SidebarProfileIcon profile={profile} />
          </ProfileChip>
        );
      })}
      <ProfileChip
        name={gt({ context: "new sidebar profile for a set of projects" })`New profile`}
        tooltipDisabled={editing !== undefined}
        onClick={() => {
          const profile = createProfile(activeId === null ? props.projectScopeKeys : [], messages);
          edit(profile.id);
        }}
      >
        <PlusIcon className="size-3.5" />
      </ProfileChip>
      <Popover
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) closeEditor();
        }}
      >
        {editing && (
          <PopoverPopup
            side="top"
            align="start"
            anchor={anchor}
            width="sm"
            aria-label={gt`Edit profile`}
          >
            <ProfileEditor
              key={editing.id}
              profile={editing}
              scopeGroups={props.scopeGroups}
              onDone={closeEditor}
            />
          </PopoverPopup>
        )}
      </Popover>
      {hud && (
        <ProfileSwitchHud
          key={activeId ?? "all"}
          rect={hud}
          profile={order[index] ?? null}
          dismiss={dismiss}
        />
      )}
    </div>
  );
}

function ProfileChip({
  anchor,
  ...props
}: {
  readonly name: string;
  readonly profile?: SidebarProfile | null;
  readonly anchor?: Ref<HTMLButtonElement> | undefined;
  readonly badge?: ProfileBadge | undefined;
  readonly active?: boolean;
  readonly tooltipDisabled?: boolean;
  readonly children: ReactNode;
  readonly onClick: () => void;
  readonly onEdit?: (() => void) | undefined;
}) {
  return (
    <SharedTooltipTrigger
      side="top"
      disabled={props.tooltipDisabled}
      label={
        <span className="flex flex-col gap-0.5">
          <span>{props.name}</span>
          {props.badge && <BadgeSummary badge={props.badge} />}
          {props.onEdit && (
            <span className="text-muted-foreground">
              <T>Double-click or right-click to edit</T>
            </span>
          )}
        </span>
      }
      render={
        <button
          type="button"
          ref={anchor}
          aria-label={props.name}
          aria-pressed={props.active}
          onClick={props.onClick}
          onDoubleClick={props.onEdit}
          onContextMenu={
            props.onEdit &&
            ((event) => {
              event.preventDefault();
              props.onEdit?.();
            })
          }
          className={cn(
            "relative grid size-6 shrink-0 cursor-pointer place-items-center rounded-full outline-none transition-[box-shadow,background-color] duration-100 hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            props.active && "ring-2 ring-inset ring-current",
            props.profile
              ? projectIconColorClassName(props.profile.color)
              : "text-muted-foreground",
          )}
        />
      }
    >
      {props.children}
      {!props.active && props.badge && (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-sidebar",
            props.badge.dotClass,
            props.badge.pulse && "motion-safe:animate-status-pulse",
          )}
        />
      )}
    </SharedTooltipTrigger>
  );
}

function ProfileEditor(props: {
  readonly profile: SidebarProfile;
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const updateProfile = useSidebarProfilesStore((store) => store.updateProfile);
  const deleteProfile = useSidebarProfilesStore((store) => store.deleteProfile);
  const { profile } = props;
  const [name, setName] = useState(profile.name);

  const handleNameChange = (next: string) => {
    setName(next);
    const trimmed = next.trim();
    if (trimmed && trimmed !== profile.name) updateProfile(profile.id, { name: trimmed });
  };

  const restoreBlankName = () => {
    const trimmed = name.trim();
    setName(trimmed || profile.name);
  };

  const toggleProject = (key: string) => {
    const projectKeys = profile.projectKeys.includes(key)
      ? profile.projectKeys.filter((candidate) => candidate !== key)
      : [...profile.projectKeys, key];
    updateProfile(profile.id, { projectKeys });
  };

  return (
    <div className="flex flex-col gap-3">
      <Input
        size="compact"
        aria-label={gt`Profile name`}
        value={name}
        autoFocus
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => handleNameChange(event.currentTarget.value)}
        onBlur={restoreBlankName}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            restoreBlankName();
            props.onDone();
          }
        }}
      />
      <div className="grid grid-cols-9 gap-y-2" role="radiogroup" aria-label={gt`Profile color`}>
        {PROJECT_ICON_COLORS.map((entry) => (
          <button
            key={entry.value}
            type="button"
            role="radio"
            aria-checked={profile.color === entry.value}
            aria-label={messages(entry.label)}
            onClick={() => updateProfile(profile.id, { color: entry.value })}
            className={cn(
              "grid size-5 cursor-pointer place-items-center rounded-full text-white outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              entry.swatchClassName,
            )}
          >
            {profile.color === entry.value ? (
              <CheckIcon className="size-2.5" strokeWidth={4} aria-hidden />
            ) : null}
          </button>
        ))}
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">{gt`Projects`}</span>
        <div className="-mx-1 flex max-h-56 flex-col overflow-y-auto">
          {props.scopeGroups.map((project) => {
            const checked = profile.projectKeys.includes(project.projectKey);
            return (
              <button
                key={project.projectKey}
                type="button"
                role="checkbox"
                aria-checked={checked}
                onClick={() => toggleProject(project.projectKey)}
                className="flex min-h-7 shrink-0 cursor-pointer items-center gap-2 rounded-md px-1 text-start text-sm outline-none hover:bg-accent focus-visible:bg-accent"
              >
                <ProjectFavicon
                  project={project}
                  fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                  className="size-4 shrink-0"
                />
                <span className="min-w-0 flex-1 truncate">{project.displayName}</span>
                <CheckIcon
                  className={cn("size-3.5 shrink-0", checked ? "opacity-100" : "opacity-0")}
                />
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex items-center justify-between">
        <Button
          size="sm"
          variant="ghost-destructive"
          onClick={() => {
            deleteProfile(profile.id);
            props.onDone();
          }}
        >
          <Trash2Icon />
          <T>Delete</T>
        </Button>
        <Button size="sm" variant="outline" onClick={props.onDone}>
          {gt`Done`}
        </Button>
      </div>
    </div>
  );
}
