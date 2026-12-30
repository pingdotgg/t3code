import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { SettingsIcon, createLucideIcon, type LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { createPortal } from "react-dom";

import { isElectron } from "../../env";
import { useExtensionModeLabel } from "../../extensions/ExtensionSidebar";
import { cn } from "../../lib/utils";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { APP_SECTIONS, appSectionHref, type AppSection } from "../sidebar/mainAppLocation";
import {
  BotsSwitcherBadge,
  CodeSwitcherBadge,
  MessagingSwitcherBadge,
  SidebarModeSwitcher,
  type SidebarModeSwitcherProps,
} from "../sidebar/SidebarModeSwitcher";
import {
  handleSplitAltClick,
  handleSplitAuxClick,
  handleSplitKeyDown,
  showSplitContextMenu,
} from "../split/openInSplit";
import type { PaneTarget } from "../split/paneTargets";
import { splitDragSourceProps } from "../split/useSplitDrag";
import { T3Wordmark } from "../T3Wordmark";
import { useSidebarMobile } from "../ui/sidebar";
import { useHubRailSlot } from "./hubRail.logic";

// The selected glyphs fill in, with the details cut back out. Keep these local:
// importing square-terminal would pull a shared lazy chunk into every page's startup.
const detail = "var(--hub-icon-detail, currentColor)";
const AgentsIcon = createLucideIcon("hub-agents", [
  ["rect", { x: "2", y: "3", width: "20", height: "18", rx: "4.5", key: "frame" }],
  ["path", { d: "m7 9 3 3-3 3m5.5 0H17", stroke: detail, key: "prompt" }],
]);
const MessagingIcon = createLucideIcon("hub-messaging", [
  ["path", { d: "M9 17a4 4 0 0 0 4 2.5h4l4.5 2V13a4 4 0 0 0-2-3.5", fill: "none", key: "reply" }],
  [
    "path",
    {
      d: "M2.5 17V7a4.5 4.5 0 0 1 4.5-4.5h5.5A4.5 4.5 0 0 1 17 7v3a4.5 4.5 0 0 1-4.5 4.5H7z",
      key: "bubble",
    },
  ],
  ["path", { d: "M7 8.5h.01m2.74 0h.01m2.74 0h.01", stroke: detail, key: "typing" }],
]);
const BotsIcon = createLucideIcon("hub-bots", [
  ["path", { d: "M12 6V3H9M2 13h1.5m17 0H22", fill: "none", key: "antenna" }],
  ["rect", { x: "3.5", y: "6", width: "17", height: "14", rx: "5", key: "head" }],
  ["path", { d: "M9 12v2.5m6-2.5v2.5", stroke: detail, strokeWidth: "2.25", key: "eyes" }],
]);
const WorkIcon = createLucideIcon("hub-work", [
  ["rect", { x: "3", y: "3", width: "7.5", height: "7.5", rx: "2.25", key: "tl" }],
  ["rect", { x: "13.5", y: "3", width: "7.5", height: "7.5", rx: "2.25", key: "tr" }],
  ["rect", { x: "3", y: "13.5", width: "7.5", height: "7.5", rx: "2.25", key: "bl" }],
  ["rect", { x: "13.5", y: "13.5", width: "7.5", height: "7.5", rx: "2.25", key: "br" }],
]);

const SETTINGS_TARGET: PaneTarget = { kind: "settings", section: "general" };

function HubRailButton({
  active,
  open = false,
  icon: Icon,
  label,
  badge,
  utility = false,
  ...props
}: {
  readonly active: boolean;
  /** Showing in the workspace while the sidebar lists another section. */
  readonly open?: boolean;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly badge?: ReactNode;
  readonly utility?: boolean;
} & Omit<ComponentProps<"button">, "children" | "className">) {
  const gt = useGT();
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      aria-description={open && !active ? gt`Open in a pane` : undefined}
      data-open-in-workspace={open ? "true" : undefined}
      className={cn(
        "group/destination relative isolate flex w-full shrink-0 cursor-pointer flex-col items-center justify-center rounded-2xl px-2 outline-hidden select-none [-webkit-app-region:no-drag]",
        "before:absolute before:inset-x-1.5 before:inset-y-1 before:-z-10 before:rounded-xl focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring motion-safe:transition-colors motion-safe:duration-150 motion-safe:before:transition-colors",
        utility ? "h-14 gap-1" : "h-(--hub-rail-step) gap-1.5",
        active
          ? "font-semibold text-sidebar-foreground [--hub-icon-detail:var(--sidebar)] forced-colors:before:outline-2 forced-colors:before:-outline-offset-2"
          : "font-medium text-sidebar-muted-foreground hover:text-sidebar-foreground hover:before:bg-sidebar-foreground/6 active:before:bg-sidebar-foreground/10",
        open && !active && "text-sidebar-foreground",
        utility && active && "before:bg-sidebar",
      )}
      {...props}
    >
      <span
        aria-hidden
        data-active-workspace-indicator={open ? "" : undefined}
        className={cn(
          "pointer-events-none absolute top-1/2 left-0.5 h-6 w-[3px] -translate-y-1/2 rounded-full motion-safe:transition-[scale,background-color] motion-safe:duration-150 motion-safe:ease-drawer",
          active ? "bg-hub-rail-accent" : "bg-sidebar-foreground/55",
          !active && (open ? "scale-y-40" : "scale-y-0"),
        )}
      />
      <Icon
        aria-hidden
        strokeWidth={1.75}
        fill={active && !utility ? "currentColor" : "none"}
        className={cn(
          "motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-drawer motion-safe:group-hover/destination:-translate-y-px motion-safe:group-active/destination:translate-y-0 motion-safe:group-active/destination:scale-90",
          utility ? "size-5" : "size-6",
          active && "text-hub-rail-accent",
        )}
      />
      <span className="max-w-full truncate text-2xs leading-tight tracking-tight">{label}</span>
      {badge ? (
        <span
          className={cn(
            "pointer-events-none absolute top-[calc(50%-1.5rem)] left-[calc(50%+0.5rem)] flex h-4 items-center justify-center [&>span]:static [&>span]:ring-2",
            active ? "[&>span]:ring-sidebar" : "[&>span]:ring-hub-rail",
          )}
        >
          {badge}
        </span>
      ) : null}
    </button>
  );
}

function HubRailSelection({ mode }: { mode: AppSection }) {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 top-3 h-(--hub-rail-step) motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-drawer"
      style={{ translate: `0 ${APP_SECTIONS.indexOf(mode) * 100}%` }}
    >
      <span className="absolute inset-x-1.5 inset-y-0.5 rounded-2xl bg-sidebar" />
      {/* Extend the right edge of the selection into the open sidebar. */}
      <svg
        viewBox="0 0 24 92"
        preserveAspectRatio="none"
        className="absolute -top-3 right-0 h-[calc(100%+1.5rem)] w-6 fill-sidebar in-[[data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])]:hidden in-[[data-sidebar-drag-state=collapsed]]:hidden"
      >
        <path d="M24 0Q24 14 10 14H0V78H10Q24 78 24 92Z" />
      </svg>
    </div>
  );
}

function HubRailSections({
  mode,
  openWorkspaceSections,
  codeThreads,
  botThreads,
  activeThreadKey,
  onModeChange,
}: SidebarModeSwitcherProps) {
  const gt = useGT();
  const router = useRouter();
  const extensionLabel = useExtensionModeLabel();

  const openSection = (section: AppSection) => {
    onModeChange(section);
    const href = appSectionHref(section);
    if (router.state.location.href !== href) void router.navigate({ href });
  };
  const sectionProps = (section: AppSection) => ({
    active: mode === section,
    open: openWorkspaceSections.has(section),
    onClick: () => openSection(section),
  });

  return (
    <div className="relative flex flex-col py-3">
      {mode !== "extension" || extensionLabel !== null ? <HubRailSelection mode={mode} /> : null}
      <HubRailButton
        {...sectionProps("code")}
        icon={AgentsIcon}
        label={gt`Threads`}
        badge={
          <CodeSwitcherBadge
            threads={codeThreads}
            activeThreadKey={activeThreadKey}
            hidden={mode === "code"}
          />
        }
      />
      <HubRailButton
        {...sectionProps("messaging")}
        icon={MessagingIcon}
        label={gt`Ping`}
        badge={<MessagingSwitcherBadge hidden={mode === "messaging"} />}
      />
      <HubRailButton
        {...sectionProps("bots")}
        icon={BotsIcon}
        label={gt`Bots`}
        badge={<BotsSwitcherBadge botThreads={botThreads} activeThreadKey={activeThreadKey} />}
      />
      {extensionLabel === null ? null : (
        <HubRailButton
          {...sectionProps("extension")}
          icon={WorkIcon}
          label={extensionLabel}
          title={extensionLabel}
        />
      )}
    </div>
  );
}

/** The section switcher: in the rail on wide screens, in the sidebar sheet on phones. */
export function HubSectionSwitcher(props: SidebarModeSwitcherProps) {
  const { isMobile } = useSidebarMobile();
  const slot = useHubRailSlot((state) => state.slot);
  if (isMobile) return <SidebarModeSwitcher {...props} />;
  return slot === null ? null : createPortal(<HubRailSections {...props} />, slot);
}

function HubRailSettings() {
  const gt = useGT();
  const navigate = useNavigate();
  const active = useLocation({ select: ({ pathname }) => /^\/settings(\/|$)/.test(pathname) });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const label = gt`Settings`;
  return (
    <HubRailButton
      active={active}
      utility
      icon={SettingsIcon}
      label={label}
      badge={hasMcpFailures ? <span className="size-1.5 rounded-full bg-warning" /> : null}
      {...splitDragSourceProps({ kind: "target", target: SETTINGS_TARGET, title: label })}
      onClick={(event) => {
        if (handleSplitAltClick(event, SETTINGS_TARGET, label)) return;
        void navigate({ to: "/settings" });
      }}
      onAuxClick={(event) => {
        handleSplitAuxClick(event, SETTINGS_TARGET, label);
      }}
      onKeyDown={(event) => {
        handleSplitKeyDown(event, SETTINGS_TARGET, label);
      }}
      onContextMenu={(event) => {
        void showSplitContextMenu(event, SETTINGS_TARGET, label);
      }}
    />
  );
}

/** The Hub's outer navigation. It stays put when the sidebar collapses. */
export function HubRail() {
  const gt = useGT();
  const setSlot = useHubRailSlot((state) => state.setSlot);
  return (
    <nav
      aria-label={gt`The Hub`}
      data-hub-rail=""
      className={cn(
        "relative z-20 hidden h-full w-(--hub-rail-width) shrink-0 flex-col items-center bg-hub-rail text-sidebar-foreground [--hub-rail-step:4.25rem] md:flex",
        isElectron && "drag-region",
      )}
    >
      {/* Reaches down to the first section's tile, so the mark sits midway in the space above it.
          macOS draws the window buttons over the top of the rail. */}
      <div
        aria-hidden
        className="-mb-3.5 grid h-[calc(var(--workspace-topbar-height)+--spacing(3.5))] w-full shrink-0 place-items-center text-hub-rail-accent in-[[data-hub-window-buttons]]:mt-8"
      >
        <T3Wordmark className="w-9" />
      </div>
      <div
        ref={setSlot}
        role="group"
        aria-label={gt`Workspace section`}
        className="min-h-0 flex-1 self-stretch overflow-y-auto overscroll-contain [scrollbar-width:none]"
      />
      <div className="relative grid h-16 w-full shrink-0 place-items-center before:absolute before:inset-x-4 before:top-0 before:h-px before:bg-sidebar-foreground/12">
        <HubRailSettings />
      </div>
    </nav>
  );
}
