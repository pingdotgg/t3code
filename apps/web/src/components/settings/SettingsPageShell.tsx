import { useMediaQuery } from "../../hooks/useMediaQuery";
import { Link, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { resolveEventKeys } from "@t3tools/shared/keybindings";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { closeOpenPopups } from "../ui/open-popups";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarInset, useSidebarVisibility } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { SettingsBackButton, SettingsSidebarNav } from "./SettingsSidebarNav";
import { SETTINGS_DETAIL_PAGE_PARENTS } from "./settingsSectionIcons";
import { settingsTakeSidebar, useSettingsLayout } from "./settingsLayoutPreference";
import {
  SettingsDetailContext,
  SettingsDetailOpenContext,
  type SettingsDetail,
} from "./SettingsDetail";
import { settingsPageLabel, SETTINGS_LABEL } from "./settingsPageLabels";

/** Popups over the page, and the key recorder, take their own keys first. */
const OVERLAY_SELECTOR =
  '[role="dialog"], [aria-modal="true"], [data-slot$="popup"]:not([data-slot="tooltip-popup"]), [data-context-menu="true"]';

function ownsKeys(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    target.closest(`${OVERLAY_SELECTOR}, [data-keybinding-capture]`) !== null
  );
}

function isTextField(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.matches("input, textarea, select") || target.isContentEditable)
  );
}

function blurFocusedField() {
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && isTextField(focused)) focused.blur();
}

const CRUMB_LINK_CLASS_NAME =
  "cursor-pointer rounded-sm outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [-webkit-app-region:no-drag]";

/** Settings as a page of the workspace, laid out like Usage and Pull requests. */
export function SettingsPageShell({
  pathname,
  navPathname,
  children,
}: {
  /** The page on screen, which trails `navPathname` while the next one loads. */
  readonly pathname: string;
  readonly navPathname: string;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const navigateToMainApp = useNavigateToMainApp();
  const [layout] = useSettingsLayout();
  const sidebarVisible = useSidebarVisibility();
  const coarsePointer = useMediaQuery({ pointer: "coarse" });
  const [jumpOpen, setJumpOpen] = useState(false);
  const [detail, setDetail] = useState<SettingsDetail | null>(null);
  const label = settingsPageLabel(pathname);
  const isOverview = label === null;
  const parentPath = SETTINGS_DETAIL_PAGE_PARENTS[pathname] ?? null;

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      ownsKeys(event.target)
    )
      return;
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
    if (event.key === "Escape" && plain && !event.shiftKey) {
      // The narrow sidebar remains mounted as a hidden dialog after it closes.
      if (
        event.repeat ||
        Array.from(document.querySelectorAll(OVERLAY_SELECTOR)).some((overlay) =>
          overlay.checkVisibility(),
        )
      )
        return;
      event.preventDefault();
      // The first Escape leaves the field, which also saves it; the next leaves the page.
      if (isTextField(event.target)) {
        blurFocusedField();
        return;
      }
      if (detail) detail.onBack();
      else if (parentPath) void router.navigate({ to: parentPath });
      else if (layout === "overview" && !isOverview) void router.navigate({ to: "/settings" });
      else void navigateToMainApp({ fromKeyboard: true });
      return;
    }
    const keys = resolveEventKeys(event);
    const isFind =
      keys.has("f") && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
    // Shift is allowed only when the layout types "/" with it (German Shift+7).
    const isSlash = plain && keys.has("/") && (event.key === "/" || !event.shiftKey);
    if (!isFind && !(isSlash && !isTextField(event.target))) return;
    event.preventDefault();
    const field = Array.from(
      document.querySelectorAll<HTMLInputElement>("input[data-settings-search]"),
    ).find((input) => input.checkVisibility());
    if (field) {
      field.focus();
      field.select();
    } else setJumpOpen(true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for the page's search and Escape
  useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- popups opened before a keyboard shortcut opened Settings would stay drawn above it
  useEffect(closeOpenPopups, []);
  // Leaving through a shortcut or Navigation: Back unmounts a focused field during a commit,
  // when React no longer delivers its blur, so commit-on-blur rows would drop what was typed.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- router listener that blurs a field before navigation unmounts it
  useEffect(
    () =>
      router.subscribe("onBeforeLoad", ({ pathChanged, fromLocation, toLocation }) => {
        if (pathChanged || fromLocation?.searchStr !== toLocation.searchStr) blurFocusedField();
      }),
    [router],
  );

  // Where the sections are not on screen, the page's name in the breadcrumb opens them.
  const sectionsShown = settingsTakeSidebar(layout) && sidebarVisible;
  // The page shows its own title, so the bar names it only for the way back or the jump menu.
  const namesPage = !isOverview && (!sectionsShown || detail !== null || parentPath !== null);
  const current =
    detail?.label ??
    m(parentPath || layout === "overview" ? (label ?? SETTINGS_LABEL) : SETTINGS_LABEL);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-clip overscroll-y-none">
      <div className="@container/settings-page relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Settings breadcrumb`}>
            {!sidebarVisible && (isOverview || settingsTakeSidebar(layout)) ? (
              <WorkspaceBreadcrumbItem className={isOverview ? "" : "max-md:hidden"}>
                <Button
                  size="sm"
                  variant="ghost-muted"
                  className="[-webkit-app-region:no-drag]"
                  onClick={(event) => void navigateToMainApp({ fromKeyboard: event.detail === 0 })}
                >
                  <ArrowLeftIcon />
                  <T>Back</T>
                </Button>
              </WorkspaceBreadcrumbItem>
            ) : null}
            {layout === "overview" && !isOverview ? (
              <>
                <WorkspaceBreadcrumbItem>
                  <Link to="/settings" className={CRUMB_LINK_CLASS_NAME}>
                    {m(SETTINGS_LABEL)}
                  </Link>
                </WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbSeparator />
              </>
            ) : null}
            {parentPath ? (
              <>
                <WorkspaceBreadcrumbItem>
                  <Link to={parentPath} className={CRUMB_LINK_CLASS_NAME}>
                    {m(settingsPageLabel(parentPath) ?? SETTINGS_LABEL)}
                  </Link>
                </WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbSeparator />
              </>
            ) : detail ? (
              <>
                <WorkspaceBreadcrumbItem>
                  <button
                    type="button"
                    className={cn(CRUMB_LINK_CLASS_NAME, "block max-w-[40cqw] truncate")}
                    onClick={detail.onBack}
                  >
                    {detail.parentLabel ?? m(label ?? SETTINGS_LABEL)}
                  </button>
                </WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbSeparator />
              </>
            ) : null}
            {namesPage ? (
              <WorkspaceBreadcrumbItem current>
                <span className="flex min-w-0 items-center gap-1">
                  {sectionsShown ? (
                    <span className="truncate">{current}</span>
                  ) : (
                    <Popover open={jumpOpen} onOpenChange={setJumpOpen}>
                      <PopoverTrigger
                        render={
                          <Button
                            size="sm"
                            variant="ghost-muted"
                            className="min-w-0 [-webkit-app-region:no-drag]"
                            aria-label={gt`Go to another settings page`}
                          />
                        }
                      >
                        <span className="truncate">{current}</span>
                        <ChevronDownIcon />
                      </PopoverTrigger>
                      <PopoverPopup
                        initialFocus={coarsePointer ? false : undefined}
                        align="start"
                        padding="none"
                        className="w-72"
                      >
                        <div className="flex max-h-[min(36rem,70dvh)] flex-col">
                          <SettingsSidebarNav
                            pathname={navPathname}
                            autoFocusSearch={!coarsePointer}
                            onNavigate={() => setJumpOpen(false)}
                            footer={<SettingsBackButton onNavigate={() => setJumpOpen(false)} />}
                          />
                        </div>
                      </PopoverPopup>
                    </Popover>
                  )}
                </span>
              </WorkspaceBreadcrumbItem>
            ) : null}
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="flex min-h-0 flex-1">
          <div
            {...workspaceAreaProps("settings", 1, gt`Settings content`)}
            className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
          >
            <SettingsDetailContext value={setDetail}>
              <SettingsDetailOpenContext value={detail !== null}>
                {children}
              </SettingsDetailOpenContext>
            </SettingsDetailContext>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
