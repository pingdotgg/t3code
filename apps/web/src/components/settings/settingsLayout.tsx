import { SettingsGroup } from "./SettingsGroup";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SettingsDetailOpenContext } from "./SettingsDetail";
import { SettingsPageHead } from "./SettingsPageHead";
import { textDirection } from "../../textDirection";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { usePrimaryEnvironmentId, usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useServerConfigs } from "../../state/entities";
import { ChevronRightIcon, InfoIcon, Undo2Icon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  createContext,
  type ComponentPropsWithoutRef,
  type ReactNode,
  useContext,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import {
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE,
  usePrimarySettingsAvailable,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { Collapsible, CollapsiblePanel } from "../ui/collapsible";
import { WorkspacePageContainer, type WorkspacePageWidth } from "../WorkspacePageContainer";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Badge } from "../ui/badge";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import {
  isProjectScopedSettingKey,
  listProjectOverrides,
  overrideChangesField,
  type ProjectOverrideEntry,
  type ScopedSettingsTarget,
  scopedSettingsAreMixed,
  scopedSettingsSource,
  type SettingField,
} from "./scopedSettings";
import { useClearProjectOverrides, useClearScopedSettings } from "./useScopedSettings";
import {
  isEnvironmentSettingCustomized,
  SettingInheritance,
  type SettingInheritanceState,
  type SettingOverridingProject,
} from "./SettingInheritance";

const EMPTY_SETTING_KEYS: readonly (keyof ServerSettings)[] = [];
const EMPTY_MANAGED_PATHS: readonly string[] = [];

declare module "@tanstack/react-router" {
  interface HistoryState {
    settingsTargetHighlight?: boolean;
  }
}

interface SettingsSearchTargetContextValue {
  readonly targetId: string | null;
  readonly highlightTarget: boolean;
  readonly onTargetHandled: () => void;
}

const noop = () => undefined;
const SettingsSearchTargetContext = createContext<SettingsSearchTargetContextValue>({
  targetId: null,
  highlightTarget: true,
  onTargetHandled: noop,
});

function SettingsSearchTargetProvider({
  targetId,
  highlightTarget = true,
  onTargetHandled = noop,
  children,
}: {
  targetId: string | null;
  highlightTarget?: boolean;
  onTargetHandled?: () => void;
  children: ReactNode;
}) {
  const value = { targetId, highlightTarget, onTargetHandled };
  return <SettingsSearchTargetContext value={value}>{children}</SettingsSearchTargetContext>;
}

let pendingTargetScroll: AbortController | undefined;

function scrollAndFocusSettingsTarget(target: HTMLElement, highlight = true): void {
  pendingTargetScroll?.abort();
  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const markedScrollTarget =
    typeof target.querySelector === "function"
      ? target.querySelector<HTMLElement>(":scope > [data-settings-scroll-target]")
      : null;
  const scrollTarget =
    markedScrollTarget ??
    (target.tagName === "SECTION" && target.firstElementChild
      ? (target.firstElementChild as HTMLElement)
      : target);

  const scroll = () =>
    scrollTarget.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "center",
    });
  scroll();
  const panel = target.parentElement?.closest<HTMLElement>(
    '[data-slot="collapsible-panel"][data-open]',
  );
  const heightTransition = () =>
    panel
      ?.getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition && animation.transitionProperty === "height",
      );
  if (panel && (panel.hasAttribute("data-starting-style") || heightTransition())) {
    const controller = new AbortController();
    pendingTargetScroll = controller;
    const { signal } = controller;
    const finishScroll = () => {
      if (signal.aborted) return;
      controller.abort();
      if (
        panel.hasAttribute("data-open") &&
        target.isConnected &&
        document.activeElement === target
      ) {
        scroll();
      }
    };
    const waitForHeight = () => {
      const transition = heightTransition();
      if (transition) {
        void transition.finished.then(finishScroll, () => controller.abort());
      } else {
        finishScroll();
      }
    };
    // Base UI clears the starting style before the height transition finishes.
    if (panel.hasAttribute("data-starting-style")) {
      const observer = new MutationObserver(() => {
        if (!panel.hasAttribute("data-starting-style")) {
          observer.disconnect();
          waitForHeight();
        }
      });
      observer.observe(panel, { attributes: true, attributeFilter: ["data-starting-style"] });
      signal.addEventListener("abort", () => observer.disconnect(), { once: true });
    } else {
      waitForHeight();
    }
    target.addEventListener("blur", () => controller.abort(), { once: true, signal });
  }
  target.focus({ preventScroll: true });
  target.classList.remove("settings-search-target-pulse");
  if (!highlight || prefersReducedMotion) return;
  void target.offsetWidth;
  target.classList.add("settings-search-target-pulse");
  target.addEventListener("blur", () => target.classList.remove("settings-search-target-pulse"), {
    once: true,
  });
}

export function useSettingsSearchTargetId(): string | null {
  return useContext(SettingsSearchTargetContext).targetId;
}

export function useSettingsSearchTarget<T extends HTMLElement>(id: string | undefined) {
  const { targetId, highlightTarget, onTargetHandled } = useContext(SettingsSearchTargetContext);
  const isSearchTarget = id !== undefined && id === targetId;
  const targetRef = (target: T | null) => {
    if (target && isSearchTarget) {
      // A kept-mounted row can attach while its parent is still closed. Let the
      // section's layout effect open it before consuming the search target.
      const frame = requestAnimationFrame(() => {
        if (!target.isConnected || !target.checkVisibility()) return;
        scrollAndFocusSettingsTarget(target, highlightTarget);
        onTargetHandled();
      });
      return () => cancelAnimationFrame(frame);
    }
  };

  return targetRef;
}

export function SettingsSearchTarget({
  children,
  // `searchableSetting` names the target for search; as an HTML title it shows a native tooltip.
  title: _searchTitle,
  ...targetProps
}: ComponentPropsWithoutRef<"div">) {
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(targetProps.id);
  return (
    <div {...targetProps} ref={targetRef} tabIndex={targetProps.id ? -1 : targetProps.tabIndex}>
      {children}
    </div>
  );
}

// Settings pickers reuse composer controls but match the bordered selects beside them.
export const SETTINGS_PICKER_TRIGGER_CLASSNAME =
  "min-w-0 max-w-none shrink-0 border-input bg-background font-normal text-foreground shadow-xs/5 hover:bg-accent/50 dark:bg-input/32 [&_svg[data-composer-control-chevron]]:stroke-[1.75] [&_svg[data-composer-control-chevron]]:opacity-70";

export function PolicyTooltip({ children }: { readonly children: string }) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Background policy details`}
          >
            <InfoIcon className="size-3.5" />
          </Button>
        }
      />
      <TooltipPopup side="top">{children}</TooltipPopup>
    </Tooltip>
  );
}

export function SettingsSection({
  title,
  hideTitle = false,
  icon,
  titleAction,
  headerAction,
  description,
  variant = "grouped",
  collapsible = false,
  summary,
  open: openProp,
  onOpenChange,
  children,
  className,
  ...sectionProps
}: Omit<ComponentPropsWithoutRef<"section">, "title"> & {
  title: ReactNode;
  hideTitle?: boolean;
  icon?: ReactNode;
  titleAction?: ReactNode;
  headerAction?: ReactNode;
  /** A line under the title on what the section is for, when its rows don't say. */
  description?: ReactNode;
  /** `plain` leaves out the hairlines, for content that draws its own. */
  variant?: "grouped" | "plain";
  /** Starts closed, for rows few people change. A search for one of them opens it. */
  collapsible?: boolean;
  /** What is set inside a closed section. */
  summary?: ReactNode;
  /** Lets the page open a collapsible section itself. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const targetRef = useSettingsSearchTarget<HTMLElement>(sectionProps.id);
  const searchTargetId = useSettingsSearchTargetId();
  const contentRef = useRef<HTMLDivElement>(null);
  const [ownOpen, setOwnOpen] = useState(!collapsible);
  const open = openProp ?? ownOpen;
  const setOpen = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  };
  const openForSearch = useEffectEvent(() => setOpen(true));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the searched row is known only once the closed panel's DOM exists
  useLayoutEffect(() => {
    if (!searchTargetId || !collapsible) return;
    if (
      searchTargetId === sectionProps.id ||
      contentRef.current?.querySelector(`#${CSS.escape(searchTargetId)}`)
    ) {
      openForSearch();
    }
  }, [collapsible, searchTargetId, sectionProps.id]);
  const heading = (
    <span className="flex min-h-7 min-w-0 items-center gap-2 text-base font-semibold tracking-tight text-foreground">
      {icon}
      <span
        className="text-start [overflow-wrap:anywhere]"
        dir={typeof title === "string" ? textDirection(title) : undefined}
      >
        {title}
      </span>
    </span>
  );

  return (
    <section
      {...sectionProps}
      ref={targetRef}
      tabIndex={sectionProps.id ? -1 : sectionProps.tabIndex}
      className={cn("outline-none", className)}
    >
      {hideTitle ? (
        <h2 className="sr-only">{title}</h2>
      ) : (
        <div data-settings-scroll-target className="pb-2">
          <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <div className="flex min-w-0 flex-auto items-center gap-1">
              <h2 className="min-w-0">
                {collapsible ? (
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setOpen(!open)}
                    className="group/fold flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    {heading}
                    <ChevronRightIcon
                      aria-hidden
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-hover/fold:text-foreground motion-reduce:transition-none",
                        open && "rotate-90",
                      )}
                    />
                  </button>
                ) : (
                  heading
                )}
              </h2>
              {titleAction}
              {collapsible && summary ? (
                <span
                  className={cn(
                    "min-w-0 truncate ps-1 text-xs text-muted-foreground transition-opacity duration-150",
                    open && "opacity-0",
                  )}
                >
                  {summary}
                </span>
              ) : null}
            </div>
            {headerAction ? (
              <div className="flex min-h-7 min-w-7 items-center justify-end">{headerAction}</div>
            ) : null}
          </div>
          {description ? (
            <p className="max-w-2xl text-pretty text-xs text-muted-foreground wrap-break-word">
              {description}
            </p>
          ) : null}
        </div>
      )}
      {collapsible ? (
        <Collapsible open={open} onOpenChange={setOpen}>
          {/* Clipping without scrolling lets a section pin its own header to the page. */}
          <CollapsiblePanel keepMounted className="overflow-x-visible overflow-y-clip">
            <SettingsGroup ref={contentRef} variant={variant}>
              {children}
            </SettingsGroup>
          </CollapsiblePanel>
          {open ? null : <div className="border-t border-border/60" />}
        </Collapsible>
      ) : (
        <SettingsGroup data-settings-scroll-target={hideTitle ? "" : undefined} variant={variant}>
          {children}
        </SettingsGroup>
      )}
    </section>
  );
}

function projectOverrides(
  context: ReturnType<typeof useOptionalSettingsScope>,
  scopedKeys: ReadonlyArray<keyof ServerSettings>,
  field: SettingField | undefined,
): SettingOverridingProject[] {
  if (context === null || scopedKeys.length === 0) return [];
  return listProjectOverrides(context.connectedEnvironments, scopedKeys, field).flatMap((entry) => {
    const group = context.groups.find((candidate) =>
      candidate.memberProjects.some(
        (member) => member.environmentId === entry.environmentId && member.id === entry.projectId,
      ),
    );
    if (!group) return [];
    return [
      {
        ...entry,
        label: group.displayName,
        open: () =>
          context.selectScope({
            project: group.projectKey,
            ...(context.search.machine ? { machine: context.search.machine } : {}),
          }),
      },
    ];
  });
}

/** Marks what this device keeps, while the page is set to one machine. */
export function ThisDeviceTag() {
  const context = useOptionalSettingsScope();
  if (context === null || context.deviceOnly || context.scope.kind !== "environment") return null;
  return (
    <Badge variant="secondary" size="sm">
      <T>This device</T>
    </Badge>
  );
}

export function SettingsRow({
  title,
  badge,
  description,
  status,
  resetAction,
  onResetOverride,
  control,
  stacked = false,
  serverScoped = false,
  devicePreference = false,
  settingKeys = EMPTY_SETTING_KEYS,
  managedPaths = EMPTY_MANAGED_PATHS,
  settingField,
  mixed: mixedOverride,
  managed,
  children,
  className,
  ...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  title: ReactNode;
  /** After the title, outside its accessible name. */
  badge?: ReactNode;
  description?: ReactNode;
  status?: ReactNode;
  resetAction?: ReactNode;
  onResetOverride?: () => void;
  control?: ReactNode;
  stacked?: boolean;
  serverScoped?: boolean;
  /** Saved on this device, so a project cannot override it and the row is read-only there. */
  devicePreference?: boolean;
  settingKeys?: readonly (keyof ServerSettings)[];
  /** Dot paths inside a setting, such as `storageCleanup.logsAfterDays`, an administrator can lock. */
  managedPaths?: readonly string[];
  /** The fields of an object setting this row edits, shown in the value source popover. */
  settingField?: SettingField;
  mixed?: boolean;
  /** Why an administrator's policy turns this row's control off, from the contract's denial helpers. */
  managed?: string | undefined;
  children?: ReactNode;
}) {
  const gt = useGT();
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(rowProps.id);
  const titleId = useId();
  const {
    reason: inertReason,
    unavailable,
    writable,
    context,
    canWriteSettings,
    isProjectScope,
    scopedKeys,
  } = useSettingsControlLock({
    serverScoped,
    devicePreference,
    settingKeys,
    managedPaths,
    managed,
  });
  const clearOverrides = useClearScopedSettings();
  const clearProjectOverrides = useClearProjectOverrides();
  const mixed =
    mixedOverride ?? (context !== null && scopedSettingsAreMixed(context.targets, settingKeys));
  const environmentSettingsById = new Map(
    (context?.connectedEnvironments ?? []).flatMap((environment) =>
      environment.serverConfig
        ? [[environment.environmentId, environment.serverConfig.settings] as const]
        : [],
    ),
  );
  // A project override that leaves this row's fields alone is inherited for this row.
  const source =
    context && isProjectScope
      ? scopedSettingsSource(
          context.targets.map((target) => ({
            sources: Object.fromEntries(
              scopedKeys.map((key) => [
                key,
                target.sources[key] === "project" &&
                !overrideChangesField(
                  target.settings[key],
                  environmentSettingsById.get(target.environmentId)?.[key],
                  settingField,
                )
                  ? "environment"
                  : target.sources[key],
              ]),
            ) as ScopedSettingsTarget["sources"],
          })),
          scopedKeys,
        )
      : null;
  const inheritedFrom =
    source === "environment" && context?.scope.environmentIds.length === 1
      ? (context.environments.find(
          (environment) => environment.environmentId === context.scope.environmentIds[0],
        )?.label ?? null)
      : null;
  const overridingProjects = isProjectScope
    ? []
    : projectOverrides(context, scopedKeys, settingField);
  const renderedReset = !writable ? null : isProjectScope && scopedKeys.length > 0 ? (
    source === "project" || source === "mixed" ? (
      <SettingResetButton
        ariaLabel={
          typeof title === "string"
            ? gt`Reset ${{ title }} to default`
            : gt`Reset override to default`
        }
        tooltip={gt`Reset to inherited value`}
        onClick={() =>
          onResetOverride ? onResetOverride() : clearOverrides(scopedKeys, settingField)
        }
      />
    ) : null
  ) : (
    resetAction
  );
  const renderedControl =
    inertReason !== undefined && control ? (
      <SettingsInertControl
        reason={inertReason}
        labelledBy={titleId}
        className="w-full has-[[data-slot=switch]]:w-auto @min-[32rem]/settings-row:w-auto"
      >
        {control}
      </SettingsInertControl>
    ) : (
      control
    );
  const customized =
    context !== null &&
    settingKeys.some((key) =>
      context.targets.some((candidate) => {
        const environmentSettings = environmentSettingsById.get(candidate.environmentId);
        return (
          environmentSettings !== undefined &&
          isEnvironmentSettingCustomized(environmentSettings, key, settingField)
        );
      }),
    );
  const inheritance: { state: SettingInheritanceState; summary: string } = mixed
    ? { state: "mixed", summary: gt`Mixed across selected environments` }
    : source === "project"
      ? { state: "overridden", summary: gt`Overridden for this project` }
      : source === "t3.json"
        ? { state: "inherited", summary: gt`Inherited from the repository's t3.json` }
        : source === "environment" && scopedKeys.length > 0
          ? {
              state: "inherited",
              summary:
                inheritedFrom === null
                  ? gt`Inherited from environment`
                  : gt`Inherited from ${{ environment: inheritedFrom }}`,
            }
          : customized
            ? { state: "environment", summary: gt`Set on the environment` }
            : { state: "default", summary: gt`Built-in default` };
  const renderedInheritance =
    context && serverScoped && settingKeys.length > 0 ? (
      <SettingInheritance
        state={inheritance.state}
        summary={inheritance.summary}
        targets={context.targets}
        environments={context.connectedEnvironments}
        keys={settingKeys}
        field={settingField}
        // Actions save together with their shortcuts, on their own page.
        canApplyToAll={writable && !settingKeys.includes("defaultProjectScripts")}
        overridingProjects={overridingProjects}
        {...(canWriteSettings
          ? {
              onClearOverrides: (entries: readonly ProjectOverrideEntry[]) =>
                clearProjectOverrides(entries, scopedKeys, settingField),
            }
          : {})}
      />
    ) : null;
  const renderedStatus = status;

  return (
    <div
      {...rowProps}
      ref={targetRef}
      tabIndex={rowProps.tabIndex ?? -1}
      data-slot="settings-row"
      className={cn(
        "group/settings-row @container/settings-row py-3.5 aria-disabled:opacity-64 aria-disabled:[&_*]:text-muted-foreground",
        className,
      )}
    >
      <div
        className={cn(
          "flex flex-col gap-3",
          // A switch stays beside its title at any width, unless an amount next to it needs the room.
          !stacked &&
            "has-[[data-slot=switch]]:not-has-[[data-slot=number-field]]:flex-row has-[[data-slot=switch]]:not-has-[[data-slot=number-field]]:items-center has-[[data-slot=switch]]:not-has-[[data-slot=number-field]]:justify-between @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-8",
        )}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3
              id={titleId}
              className="min-w-0 text-sm font-medium text-foreground wrap-break-word"
            >
              {title}
            </h3>
            {badge}
            {devicePreference ? <ThisDeviceTag /> : null}
            {renderedReset ? (
              <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
                {renderedReset}
              </span>
            ) : null}
            {renderedInheritance ? (
              <span
                className={cn(
                  "inline-flex h-5 shrink-0 items-center justify-center",
                  inheritance.state !== "overridden" && "w-5",
                  // Values set right here explain nothing new, so their marker waits for hover or focus.
                  (inheritance.state === "default" || inheritance.state === "environment") &&
                    overridingProjects.length === 0 &&
                    "opacity-0 group-hover/settings-row:opacity-100 has-focus-visible:opacity-100 has-data-popup-open:opacity-100",
                )}
              >
                {renderedInheritance}
              </span>
            ) : null}
          </div>
          {description ? (
            // Machine names and paths have no spaces to wrap at on a phone.
            <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground wrap-break-word">
              {description}
            </p>
          ) : null}
          {renderedStatus ? (
            <div className="pt-0.5 text-xs text-muted-foreground wrap-break-word empty:hidden">
              {renderedStatus}
            </div>
          ) : null}
        </div>
        {renderedControl ? (
          <div className="flex w-full min-w-0 shrink-0 items-center gap-2 has-[[data-slot=switch]]:w-auto @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end @min-[32rem]/settings-row:[&_[data-slot=select-trigger]]:w-52 @min-[32rem]/settings-row:[&_[data-slot=select-trigger]]:min-w-0">
            {renderedControl}
          </div>
        ) : null}
      </div>
      {unavailable && children ? (
        <div inert className="opacity-50">
          {children}
        </div>
      ) : (
        children
      )}
    </div>
  );
}

/** Why a settings control can't act right now, or undefined when it can; shared with controls outside a `SettingsRow`. */
export function useSettingsControlLock({
  serverScoped = false,
  devicePreference = false,
  settingKeys = EMPTY_SETTING_KEYS,
  managedPaths = EMPTY_MANAGED_PATHS,
  managed,
}: {
  serverScoped?: boolean | undefined;
  devicePreference?: boolean | undefined;
  settingKeys?: readonly (keyof ServerSettings)[] | undefined;
  managedPaths?: readonly string[] | undefined;
  managed?: string | undefined;
}) {
  const gt = useGT();
  const primarySettingsAvailable = usePrimarySettingsAvailable();
  const context = useOptionalSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnvironment = usePrimaryEnvironment();
  const primaryCanWrite = useEnvironmentScope(primaryEnvironmentId, AuthSettingsWriteScope);
  const writableIds = useEnvironmentsWithScope(
    context?.connectedEnvironments ?? [],
    AuthSettingsWriteScope,
  );
  const canWriteSettings = context
    ? context.connectedEnvironments.length > 0 &&
      context.connectedEnvironments.every((target) => writableIds.has(target.environmentId))
    : primaryCanWrite;
  const serverConfigs = useServerConfigs();
  // An administrator's lock on any target wins over every other reason a control is inert.
  const lockablePaths = [...settingKeys, ...managedPaths];
  const managedBy =
    lockablePaths.length === 0
      ? undefined
      : (context
          ? context.connectedEnvironments.map((environment) => environment.serverConfig)
          : [primaryEnvironmentId === null ? undefined : serverConfigs.get(primaryEnvironmentId)]
        )
          .map((config) => config?.managedPolicy)
          .find(
            (policy) =>
              policy !== undefined &&
              lockablePaths.some((path) => isManagedSettingPath(policy, path)),
          )?.organization;
  const isProjectScope =
    context !== null && (context.scope.kind === "project" || context.scope.kind === "checkout");
  const scopedKeys = settingKeys.filter(isProjectScopedSettingKey);
  const environmentWide = isProjectScope && serverScoped && scopedKeys.length === 0;
  const deviceReadOnly = isProjectScope && devicePreference && !context.deviceOnly;
  const unavailable =
    serverScoped &&
    (!canWriteSettings ||
      !(context ? context.connectedEnvironments.length > 0 : primarySettingsAvailable));
  const lackingPermissionMessage = () => {
    const environments = context
      ? context.connectedEnvironments
          .filter((target) => !writableIds.has(target.environmentId))
          .map((target) => target.label)
          .join(", ")
      : primaryEnvironment?.label;
    return environments
      ? gt`This connection lacks permission to change settings on ${{ environments }}.`
      : context
        ? gt`This connection lacks permission to change settings on the selected environment.`
        : gt`This connection lacks permission to change settings on the primary environment.`;
  };
  const reason =
    managed ??
    (managedBy !== undefined
      ? gt`Managed by ${{ organization: managedBy }}.`
      : unavailable
        ? !(context ? context.connectedEnvironments.length > 0 : primarySettingsAvailable)
          ? context?.configPending
            ? gt`Loading…`
            : context && (context.environments.length > 0 || primarySettingsAvailable)
              ? gt`Reconnect the selected environment to change this setting.`
              : PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE
          : lackingPermissionMessage()
        : environmentWide
          ? gt`Environment-wide setting. Select All projects to change it.`
          : deviceReadOnly
            ? gt`Saved on this device. Select All projects to change it.`
            : undefined);
  return {
    reason,
    unavailable,
    writable:
      !unavailable &&
      !environmentWide &&
      !deviceReadOnly &&
      managedBy === undefined &&
      managed === undefined,
    context,
    canWriteSettings,
    isProjectScope,
    scopedKeys,
  };
}

/** Makes a locked settings control inert and shows why on hover and keyboard focus. */
export function SettingsInertControl({
  reason,
  labelledBy,
  className,
  children,
}: {
  reason: string;
  labelledBy?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="group"
          aria-disabled="true"
          aria-labelledby={labelledBy}
          aria-description={reason}
          className={cn(
            "flex cursor-not-allowed items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            className,
          )}
        />
      }
      label={reason}
    >
      <div inert className={cn("flex items-center gap-2 opacity-50", className)}>
        {children}
      </div>
    </SharedTooltipTrigger>
  );
}

export function SettingResetButton({
  ariaLabel,
  tooltip,
  disabled = false,
  onClick,
}: {
  ariaLabel: string;
  tooltip?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={ariaLabel}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              // A reset usually unmounts this button. Keep focus beside the setting, or focus
              // recovery sends it to the area's default control and scrolls that into view.
              event.currentTarget.parentElement
                ?.closest<HTMLElement>("[tabindex]")
                ?.focus({ preventScroll: true });
              onClick();
            }}
          >
            <Undo2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup side="top">{tooltip ?? gt`Reset to default`}</TooltipPopup>
    </Tooltip>
  );
}

/** Shown while the selected environment is connecting or its server config is still arriving. */
export function SettingsLoadingNotice() {
  return (
    <p role="status" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner size="sm" tone="muted" aria-hidden />
      <T>Loading…</T>
    </p>
  );
}

/** What the page is for, under its title; set by a parent that also draws the page per machine. */
export const SettingsPageIntroContext = createContext<ReactNode>(null);

/** Set where a page repeats for several machines, so each copy is a group instead of a page. */
export const SettingsMachineGroupContext = createContext<{
  readonly label: string;
  readonly kind: EnvironmentMachineKind;
  readonly first: boolean;
} | null>(null);

export function SettingsPageContainer({
  action,
  intro: ownIntro,
  banner,
  children,
  className,
  width = "readable",
  searchTargetFallbacks,
}: {
  /** The one thing to do on this page, beside its title. */
  action?: ReactNode;
  /** A short word on what the page is for, under its title. */
  intro?: ReactNode;
  /** Goes above the first section. */
  banner?: ReactNode;
  children: ReactNode;
  className?: string;
  width?: WorkspacePageWidth;
  searchTargetFallbacks?: Readonly<Record<string, string | undefined>>;
}) {
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  const highlightTarget = useLocation({
    select: (location) => location.state.settingsTargetHighlight !== false,
  });
  const targetId = hash.replace(/^#/, "") || null;
  const clearTargetHash = () => {
    void navigate({
      hash: "",
      replace: true,
      resetScroll: false,
      hashScrollIntoView: false,
      state: { settingsTargetHighlight: true },
    });
  };

  const inheritedIntro = useContext(SettingsPageIntroContext);
  const detailOpen = useContext(SettingsDetailOpenContext);
  const group = useContext(SettingsMachineGroupContext);
  const intro = ownIntro ?? inheritedIntro;

  if (group) {
    return (
      <SettingsSearchTargetProvider
        // Every machine has the same sections, and a search result means one place.
        targetId={
          targetId === null || !group.first ? null : (searchTargetFallbacks?.[targetId] ?? targetId)
        }
        highlightTarget={highlightTarget}
        onTargetHandled={clearTargetHash}
      >
        <section aria-label={group.label} className="flex min-w-0 flex-col gap-6">
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/60 py-2 ps-3.5 pe-2">
            <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight">
              <EnvironmentMachineIcon
                aria-hidden
                kind={group.kind}
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="truncate" dir={textDirection(group.label)}>
                {group.label}
              </span>
            </h2>
            {action}
          </div>
          {banner}
          {children}
        </section>
      </SettingsSearchTargetProvider>
    );
  }

  return (
    <SettingsSearchTargetProvider
      targetId={targetId === null ? null : (searchTargetFallbacks?.[targetId] ?? targetId)}
      highlightTarget={highlightTarget}
      onTargetHandled={clearTargetHash}
    >
      <div
        // Positioned, so hidden labels inside scroll with it instead of stretching the page around it.
        className="topbar-scroll-fade scrollbar-gutter-both relative flex-1 overflow-y-auto"
        data-settings-page-scroll
      >
        <WorkspacePageContainer
          width={width}
          className={cn("gap-6 @lg/settings-page:gap-8", className)}
        >
          <SettingsPageHead action={action} />
          {detailOpen ? null : intro}
          {banner}
          {children}
        </WorkspacePageContainer>
      </div>
    </SettingsSearchTargetProvider>
  );
}

export function scrollToSettingsTarget(
  targetId: string,
  { highlight = true }: { readonly highlight?: boolean } = {},
): boolean {
  const target = document.getElementById(targetId);
  if (!target) return false;
  scrollAndFocusSettingsTarget(target, highlight);
  return true;
}
