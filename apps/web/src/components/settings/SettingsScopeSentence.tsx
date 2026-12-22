import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { fileDisplayName, foldSearchText } from "@t3tools/shared/path";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  LayersIcon,
  PanelsTopLeftIcon,
  XIcon,
} from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { useMessages } from "gt-react";

import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import {
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { textDirection } from "../../textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectLabel } from "../ProjectLabel";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { resolveApplicationTransferEnvironment } from "./ConfigurationSettings";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { ProjectTypeFilterControl } from "./ProjectTypeFilterControl";
import { isConnectedWithConfig } from "./scopedSettings";
import { PickerRowContent } from "../ui/picker-row-content";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import {
  ALL_CHECKOUTS_VALUE,
  ALL_ENVIRONMENTS_VALUE,
  ALL_PROJECTS_VALUE,
  countProjectDisplayNames,
  environmentAxisValue,
  projectAxisValue,
  projectScopeMenuGroups,
  selectCheckoutAxis,
  selectEnvironmentAxis,
  selectProjectAxis,
  settingsScopeCheckoutChoices,
  settingsScopeCheckoutLabel,
  settingsScopeEnvironmentAddress,
  settingsScopeEnvironmentLabel,
  settingsScopeEnvironmentLabels,
  settingsScopeProjectMachines,
} from "./settingsScopeAxis";
import { useAccessEnvironment } from "./useAccessEnvironment";
import { resolveEnvironmentSettingSelection } from "./useEnvironmentSettingTargets";
import { useRenderedSettingsPathname } from "./useRenderedSettingsPathname";

export const SETTINGS_DEVICE_ONLY_PATHS: ReadonlySet<string> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/chat",
  "/settings/diffs",
  "/settings/agents",
  "/settings/connections",
  "/settings/access",
  "/settings/about",
  "/settings/open-source-licenses",
]);

const SETTINGS_NO_SCOPE_HEADER_PATHS: ReadonlySet<string> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/diffs",
  "/settings/about",
  "/settings/open-source-licenses",
]);

interface SettingsScopeMenuProps {
  readonly value: SettingsScopeSearch;
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly environments: readonly EnvironmentPresentation[];
  readonly singleEnvironment: boolean;
  readonly onChange: (next: SettingsScopeSearch) => void;
}

function AccessHeaderEnvironmentScopeMenu({
  machine,
  className,
  onChange,
}: {
  readonly machine: string | undefined;
  readonly className?: string | undefined;
  readonly onChange: (next: SettingsScopeSearch) => void;
}) {
  const requested = machine ? EnvironmentId.make(machine) : null;
  const { candidates, environment } = useAccessEnvironment(requested);
  if (candidates.length === 0 || environment === null) return null;
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5", className)}>
      <EnvironmentScopeMenu
        value={{ machine: environment.environmentId }}
        groups={[]}
        environments={candidates}
        singleEnvironment
        onChange={(next) => onChange({ machine: next.machine })}
      />
    </div>
  );
}

export function SettingsScopeSentence({
  pathname: pathnameProp,
  className,
}: {
  readonly pathname?: string;
  readonly className?: string;
} = {}) {
  const t = useUiTranslation();
  const scope = useOptionalSettingsScope();
  const renderedPathname = useRenderedSettingsPathname();
  const pathname = pathnameProp ?? renderedPathname;
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  if (scope === null || SETTINGS_NO_SCOPE_HEADER_PATHS.has(pathname)) return null;

  const containerClassName = cn(
    "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 sm:gap-x-3 sm:gap-y-1.5",
    className,
  );

  if (pathname === "/settings/access" || pathname === "/settings/connections") {
    return (
      <AccessHeaderEnvironmentScopeMenu
        machine={scope.search.machine}
        className={className}
        onChange={scope.selectScope}
      />
    );
  }

  if (pathname === "/settings/maintenance") {
    const connectedEnvironments = environments.filter(isConnectedWithConfig);
    const environment = resolveApplicationTransferEnvironment(
      connectedEnvironments,
      scope.search.machine,
      scope.scope,
      primaryEnvironmentId,
    );
    if (connectedEnvironments.length === 0 || environment === null) return null;
    return (
      <div className={containerClassName}>
        <EnvironmentScopeMenu
          value={{ machine: environment.environmentId }}
          groups={[]}
          environments={connectedEnvironments}
          singleEnvironment
          onChange={(next) => scope.selectScope({ machine: next.machine })}
        />
      </div>
    );
  }

  if (pathname === "/settings/chat") {
    if (environments.length === 0) return null;
    const selected = resolveEnvironmentSettingSelection(
      environments,
      scope.search.machine,
      primaryEnvironmentId,
    );
    return (
      <div className={containerClassName}>
        <EnvironmentScopeMenu
          value={selected === null ? {} : { machine: selected }}
          groups={[]}
          environments={environments}
          singleEnvironment={environments.length === 1}
          onChange={(next) => scope.selectScope({ machine: next.machine })}
        />
      </div>
    );
  }

  const props: SettingsScopeMenuProps = {
    value: scope.search,
    singleEnvironment: scope.singleEnvironment,
    groups: scope.groups,
    environments,
    onChange: scope.selectScope,
  };

  if (pathname === "/settings/agents") {
    if (environments.length === 0) return null;
    const selected =
      props.value.machine ??
      environments.find(
        (environment) =>
          environment.environmentId === primaryEnvironmentId && isConnectedWithConfig(environment),
      )?.environmentId ??
      environments.find(isConnectedWithConfig)?.environmentId ??
      environments.find((environment) => environment.environmentId === primaryEnvironmentId)
        ?.environmentId ??
      environments[0]?.environmentId;
    return (
      <div className={containerClassName}>
        <EnvironmentScopeMenu
          {...props}
          groups={[]}
          singleEnvironment
          value={selected === undefined ? {} : { machine: selected }}
          onChange={(next) => scope.selectScope({ machine: next.machine })}
        />
      </div>
    );
  }

  if (
    pathname === "/settings/skills" ||
    pathname === "/settings/keybindings" ||
    pathname === "/settings/labs"
  ) {
    return (
      <div className={containerClassName}>
        <EnvironmentScopeMenu
          {...props}
          value={{ machine: props.value.machine }}
          onChange={(next) => scope.selectScope({ machine: next.machine })}
        />
      </div>
    );
  }

  const hasProjectOverride =
    pathname !== "/settings/projects" &&
    (scope.scope.kind === "project" || scope.scope.kind === "checkout");
  return (
    <div className={containerClassName}>
      <EnvironmentScopeMenu {...props} />
      <div className="inline-flex min-w-0 items-center gap-1">
        <ProjectScopeMenu {...props} />
        {hasProjectOverride ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={t("Show all projects")}
                  onClick={() =>
                    scope.selectScope(selectProjectAxis(scope.search, ALL_PROJECTS_VALUE))
                  }
                />
              }
            >
              <XIcon aria-hidden className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="bottom" align="end">
              {t("Show all projects")}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      <CheckoutScopeMenu {...props} />
    </div>
  );
}

interface ScopeOption {
  value: string;
  label: string;
  displayLabel?: ReactNode;
  secondary?: string;
  displaySecondary?: ReactNode;
  icon?: ReactNode;
  offline?: boolean;
  pin?: {
    readonly name: string;
    readonly pinned: boolean;
    readonly onToggle: () => void;
  };
}

const EMPTY_SCOPE_OPTIONS: readonly ScopeOption[] = [];
const EMPTY_SCOPE_OPTION_MAP: ReadonlyMap<string, ScopeOption> = new Map();

function getScopeOptionValue(option: ScopeOption) {
  return option.value;
}

function findPinnedSectionBreakIndex(options: readonly ScopeOption[]): number {
  if (options.length === 0 || options[0]?.pin?.pinned !== true) return -1;
  return options.findIndex((candidate) => candidate.pin?.pinned !== true);
}

function ScopeOptionLabel({
  option,
  pinShortcutLabel,
}: {
  option: ScopeOption;
  pinShortcutLabel: string | null;
}) {
  const t = useUiTranslation();
  return (
    <>
      <PickerRowContent
        icon={option.icon}
        title={
          <span className="truncate" dir={textDirection(option.label)}>
            {option.displayLabel ?? option.label}
          </span>
        }
        description={
          option.displaySecondary || option.secondary ? (
            <span className="truncate text-xs text-muted-foreground">
              {option.displaySecondary ?? option.secondary}
            </span>
          ) : null
        }
      />
      {option.offline ? (
        <span className="shrink-0 text-xs text-muted-foreground">{t("Offline")}</span>
      ) : null}
      {option.pin ? (
        <ProjectPinButton
          name={option.pin.name}
          pinned={option.pin.pinned}
          shortcutLabel={pinShortcutLabel}
          onToggle={option.pin.onToggle}
        />
      ) : null}
    </>
  );
}

function ScopeMenu({
  ariaLabel,
  icon,
  label,
  displayLabel,
  value,
  optionValues,
  getOptions,
  allOption,
  searchLabel,
  header,
  searchable = false,
  onChange,
}: {
  ariaLabel: string;
  icon: ReactNode;
  label: string;
  displayLabel?: ReactNode;
  value: string;
  optionValues: readonly string[];
  getOptions: () => readonly ScopeOption[];
  allOption: ScopeOption | null;
  searchLabel: string;
  header?: ReactNode;
  searchable?: boolean;
  onChange: (next: string) => void;
}) {
  const t = useUiTranslation();
  const [open, setOpen] = useState(false);
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = open || popupMounted;
  const [query, setQuery] = useState("");
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const combobox = useVirtualizedCombobox();
  const rawOptions = hasPopupContent ? getOptions() : EMPTY_SCOPE_OPTIONS;
  const orderedOptions = useOrderWhileOpen(rawOptions, getScopeOptionValue, hasPopupContent);
  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;
  const useCombobox = searchable || optionValues.length > 6;
  const Trigger = useCombobox ? ComboboxTrigger : MenuTrigger;
  const trigger = (
    <Trigger
      aria-label={`${ariaLabel}: ${label}`}
      render={<Button variant="outline" size="sm" />}
      // A percentage max-width is ignored when sizing the wrapping group, so the group would
      // reserve the full label width. A fixed cap plus shrink keeps narrow rows inside the page.
      className="min-w-0 max-w-72 shrink"
    >
      {icon}
      <span className="min-w-0 truncate" dir={textDirection(label)}>
        {displayLabel ?? label}
      </span>
      <ChevronDownIcon
        aria-hidden
        strokeWidth={1.75}
        className="-me-0.5 size-3.5 shrink-0 text-muted-foreground opacity-70"
      />
    </Trigger>
  );
  const choices: readonly ScopeOption[] = hasPopupContent
    ? allOption
      ? [allOption, ...orderedOptions]
      : orderedOptions
    : EMPTY_SCOPE_OPTIONS;

  if (useCombobox) {
    // Keeping string values available while closed lets Base UI track selectedIndex before open
    // without calling getOptions() or building row metadata while closed.
    const choiceValues: readonly string[] = hasPopupContent
      ? choices.map(getScopeOptionValue)
      : allOption
        ? [allOption.value, ...optionValues]
        : optionValues;
    const optionByValue: ReadonlyMap<string, ScopeOption> = hasPopupContent
      ? new Map(choices.map((option) => [option.value, option] as const))
      : EMPTY_SCOPE_OPTION_MAP;
    const pinnedBreakChoiceIndex = hasPopupContent
      ? (() => {
          const breakOptionIndex = findPinnedSectionBreakIndex(orderedOptions);
          if (breakOptionIndex <= 0) return -1;
          return allOption ? breakOptionIndex + 1 : breakOptionIndex;
        })()
      : -1;
    const needle = hasPopupContent ? foldSearchText(query.trim()) : "";
    const filteredValues =
      !hasPopupContent || needle.length === 0
        ? choiceValues
        : choiceValues.filter((choiceValue) => {
            const option = optionByValue.get(choiceValue);
            if (!option) return false;
            return foldSearchText(
              `${option.label} ${option.secondary ?? ""} ${option.value}`,
            ).includes(needle);
          });
    const selectedValue = choiceValues.includes(value) ? value : null;
    const initialSelectedIndex =
      hasPopupContent && selectedValue !== null ? choiceValues.indexOf(selectedValue) : -1;
    const estimatedItemSize =
      hasPopupContent && choices.some((option) => Boolean(option.secondary)) ? 44 : 32;
    const showPinnedBreakAt = (index: number) =>
      needle.length === 0 && pinnedBreakChoiceIndex > 0 && index === pinnedBreakChoiceIndex;
    const commitSelection = (choiceValue: string) => {
      setOpen(false);
      setQuery("");
      combobox.clearHighlight();
      onChange(choiceValue);
    };
    const listExtraData = { value, pinShortcutLabel, pinnedBreakChoiceIndex, needle };
    return (
      <Combobox
        items={choiceValues}
        filteredItems={filteredValues}
        filter={null}
        autoHighlight
        virtualized
        open={open}
        itemToStringLabel={(choiceValue) => optionByValue.get(choiceValue)?.label ?? choiceValue}
        value={selectedValue}
        onItemHighlighted={(choiceValue, eventDetails) => {
          combobox.onItemHighlighted(open, choiceValue, eventDetails);
        }}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (nextOpen) {
            setPopupMounted(true);
          } else {
            setQuery("");
            combobox.clearHighlight();
          }
        }}
        onOpenChangeComplete={(nextOpen) => {
          if (!nextOpen) setPopupMounted(false);
        }}
        onValueChange={(choiceValue) => {
          if (choiceValue) commitSelection(choiceValue);
        }}
      >
        {trigger}
        <ComboboxPopup align="end" className="w-80 overflow-hidden">
          <ComboboxSearchInput
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              const highlightedValue = combobox.getHighlightedKey();
              if (highlightedValue && isProjectPinShortcut(event, keybindings)) {
                const option = optionByValue.get(highlightedValue);
                if (option?.pin) {
                  event.preventDefault();
                  event.stopPropagation();
                  option.pin.onToggle();
                }
              }
            }}
          />
          {header ? <div className="px-2 py-2">{header}</div> : null}
          <ComboboxEmpty>{t("No matches found.")}</ComboboxEmpty>
          <VirtualizedComboboxList
            items={filteredValues}
            controller={combobox}
            estimatedItemSize={estimatedItemSize}
            getItemType={
              needle.length === 0 && pinnedBreakChoiceIndex > 0
                ? (_choiceValue, index) =>
                    index === pinnedBreakChoiceIndex ? "pinned-break" : "row"
                : undefined
            }
            extraData={listExtraData}
            initialSelectedIndex={initialSelectedIndex}
            searchQuery={query}
            renderItem={(choiceValue, index) => {
              const option = optionByValue.get(choiceValue);
              if (!option) return null;
              return (
                <Fragment key={option.value}>
                  {showPinnedBreakAt(index) ? (
                    <div aria-hidden="true" className="mx-2 my-1 h-px bg-border" />
                  ) : null}
                  <ComboboxItem
                    index={index}
                    aria-posinset={index + 1}
                    aria-setsize={filteredValues.length}
                    value={choiceValue}
                    data-pin-item-id={option.pin ? option.value : undefined}
                  >
                    <ScopeOptionLabel option={option} pinShortcutLabel={pinShortcutLabel} />
                    {option.value === value ? (
                      <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                    ) : null}
                  </ComboboxItem>
                </Fragment>
              );
            }}
          />
        </ComboboxPopup>
      </Combobox>
    );
  }
  return (
    <Menu
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) setPopupMounted(true);
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setPopupMounted(false);
      }}
    >
      {trigger}
      <MenuPopup
        align="end"
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedOptions,
            getScopeOptionValue,
            (option) => option.pin?.onToggle(),
          )
        }
      >
        <div className="w-72 max-w-full">
          <MenuRadioGroup
            value={value}
            onValueChange={(next) => {
              if (typeof next === "string") onChange(next);
            }}
          >
            {choices.map((option, index) => {
              const optionIndex = allOption ? index - 1 : index;
              const showPinnedBreak =
                optionIndex > 0 &&
                isPinnedSectionBoundary(
                  orderedOptions,
                  optionIndex,
                  (candidate) => candidate.pin?.pinned === true,
                );
              return (
                <Fragment key={option.value}>
                  {showPinnedBreak ? <MenuSeparator /> : null}
                  <MenuRadioItem
                    value={option.value}
                    data-pin-item-id={option.pin ? option.value : undefined}
                    closeOnClick
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ScopeOptionLabel option={option} pinShortcutLabel={pinShortcutLabel} />
                      <MenuRadioItemIndicator />
                    </span>
                  </MenuRadioItem>
                  {index === 0 && allOption ? <MenuSeparator /> : null}
                </Fragment>
              );
            })}
          </MenuRadioGroup>
        </div>
      </MenuPopup>
    </Menu>
  );
}

function EnvironmentScopeMenu({
  value,
  groups,
  environments,
  onChange,
  singleEnvironment,
}: SettingsScopeMenuProps) {
  const t = useUiTranslation();
  const messages = useMessages();
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const resolved = resolveSettingsScope(value, groups, environments, messages);
  const environmentValue = environmentAxisValue(
    value,
    resolved.kind === "checkout" ? resolved.environmentId : null,
  );
  const selected = environments.find(
    (environment) => environment.environmentId === environmentValue,
  );
  const project = groups.find((group) => group.projectKey === value.project);
  const memberEnvironmentIds = project
    ? new Set(project.memberProjects.map((member) => member.environmentId))
    : null;
  const options = memberEnvironmentIds
    ? environments.filter((environment) => memberEnvironmentIds.has(environment.environmentId))
    : environments;
  return (
    <ScopeMenu
      ariaLabel={t("Environment scope")}
      icon={
        selected ? (
          <EnvironmentMachineIcon
            aria-hidden
            kind={resolveEnvironmentMachineKind(selected.serverConfig)}
            className="size-3.5 shrink-0"
          />
        ) : environmentValue === ALL_ENVIRONMENTS_VALUE && !singleEnvironment ? (
          <LayersIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        ) : null
      }
      label={
        selected
          ? settingsScopeEnvironmentLabel(selected, environments)
          : environmentValue !== ALL_ENVIRONMENTS_VALUE
            ? t("Unavailable environment")
            : singleEnvironment
              ? t("No environments")
              : t("All environments")
      }
      displayLabel={
        selected ? (
          <span data-privacy="project">
            {settingsScopeEnvironmentLabel(selected, environments)}
          </span>
        ) : undefined
      }
      value={environmentValue}
      onChange={(next) => onChange(selectEnvironmentAxis(value, next))}
      searchLabel={t("Search environments")}
      allOption={
        singleEnvironment
          ? null
          : {
              value: ALL_ENVIRONMENTS_VALUE,
              label: t("All environments"),
              icon: <LayersIcon aria-hidden className="size-3.5 shrink-0" />,
            }
      }
      optionValues={options.map((environment) => environment.environmentId)}
      getOptions={() =>
        options.map((environment) => {
          const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
          const secondaryText =
            environments.length <= 1
              ? ""
              : secondary || settingsScopeEnvironmentAddress(environment);
          return {
            value: environment.environmentId,
            label: primary,
            displayLabel: <span data-privacy="project">{primary}</span>,
            secondary: secondaryText,
            displaySecondary: secondaryText ? (
              <span data-privacy="project">{secondaryText}</span>
            ) : undefined,
            icon: (
              <EnvironmentMachineIcon
                aria-hidden
                kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                className="size-3.5 shrink-0"
              />
            ),
            offline: environment.connection.phase !== "connected",
            pin: {
              name: primary,
              pinned: environment.pinned,
              onToggle: () => setEnvironmentPinned(environment.environmentId, !environment.pinned),
            },
          };
        })
      }
    />
  );
}

function CheckoutScopeMenu({ value, groups, onChange }: SettingsScopeMenuProps) {
  const t = useUiTranslation();
  const group = groups.find((candidate) => candidate.projectKey === value.project);
  const checkouts = group ? settingsScopeCheckoutChoices(group, value) : [];
  if (checkouts.length === 0) return null;
  const selected = checkouts.find((member) => member.physicalProjectKey === value.checkout);
  return (
    <ScopeMenu
      ariaLabel={t("Checkout scope")}
      icon={<FolderIcon aria-hidden className="size-3.5 shrink-0" />}
      label={
        selected
          ? settingsScopeCheckoutLabel(selected, checkouts)
          : value.checkout
            ? t("Unavailable checkout")
            : t("All checkouts")
      }
      displayLabel={
        selected ? (
          <span data-privacy="project">{settingsScopeCheckoutLabel(selected, checkouts)}</span>
        ) : undefined
      }
      value={value.checkout ?? ALL_CHECKOUTS_VALUE}
      onChange={(next) =>
        onChange(
          selectCheckoutAxis(
            value,
            checkouts.find((member) => member.physicalProjectKey === next) ?? null,
          ),
        )
      }
      searchLabel={t("Search checkouts")}
      allOption={{ value: ALL_CHECKOUTS_VALUE, label: t("All checkouts") }}
      optionValues={checkouts.map((member) => member.physicalProjectKey)}
      getOptions={() =>
        checkouts.map((member) => {
          const name = fileDisplayName(member.workspaceRoot);
          return {
            value: member.physicalProjectKey,
            label: name,
            displayLabel: <span data-privacy="project">{name}</span>,
            secondary: member.workspaceRoot,
            displaySecondary: <span data-privacy="project">{member.workspaceRoot}</span>,
          };
        })
      }
    />
  );
}

function ProjectScopeMenu({ value, groups, environments, onChange }: SettingsScopeMenuProps) {
  const t = useUiTranslation();
  const { projectTypeFilter } = useSettingsScope();
  const filterLabel = t(
    projectTypeFilter === "repo"
      ? "Projects"
      : projectTypeFilter === "group"
        ? "Groups"
        : "All projects",
  );
  const selected = groups.find((group) => group.projectKey === value.project);
  const filteredGroups = projectScopeMenuGroups(groups, value, projectTypeFilter);
  return (
    <ScopeMenu
      ariaLabel={t("Project scope")}
      icon={
        selected ? (
          <ProjectFavicon project={selected} className="size-3.5 shrink-0" />
        ) : (
          <PanelsTopLeftIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        )
      }
      label={selected?.displayName ?? (value.project ? t("Unavailable project") : filterLabel)}
      displayLabel={
        selected ? <ProjectLabel name={selected.displayName} project={selected} /> : undefined
      }
      value={projectAxisValue(value)}
      onChange={(next) => onChange(selectProjectAxis(value, next))}
      searchLabel={t("Search projects")}
      searchable
      header={<ProjectTypeFilterControl />}
      allOption={{ value: ALL_PROJECTS_VALUE, label: filterLabel }}
      optionValues={filteredGroups.map((group) => group.projectKey)}
      getOptions={() => {
        const projects = filteredGroups.map((group) => ({
          group,
          machines: settingsScopeProjectMachines(group, environments, true).join(", "),
        }));
        const nameCounts = countProjectDisplayNames(filteredGroups);
        const nameMachineCounts = new Map<string, number>();
        for (const { group, machines } of projects) {
          const pairKey = `${group.displayName}\0${machines}`;
          nameMachineCounts.set(pairKey, (nameMachineCounts.get(pairKey) ?? 0) + 1);
        }
        return projects.map(({ group, machines }) => {
          const hasSameName = (nameCounts.get(group.displayName) ?? 0) > 1;
          const hasSameNameAndMachines =
            hasSameName && (nameMachineCounts.get(`${group.displayName}\0${machines}`) ?? 0) > 1;
          const location = !hasSameName
            ? environments.length > 1
              ? group.workspaceRoot
              : ""
            : hasSameNameAndMachines
              ? `${machines} · ${group.workspaceRoot}`
              : machines;
          return {
            value: group.projectKey,
            label: group.displayName,
            displayLabel: <ProjectLabel name={group.displayName} project={group} />,
            secondary: group.archived
              ? [t("Archived"), location].filter(Boolean).join(" · ")
              : location,
            displaySecondary: location ? (
              group.archived ? (
                <>
                  {t("Archived")} · <span data-privacy="project">{location}</span>
                </>
              ) : (
                <span data-privacy="project">{location}</span>
              )
            ) : undefined,
            icon: (
              <ProjectFavicon
                project={group}
                className="size-3.5 shrink-0"
                defer={filteredGroups.length > 6}
              />
            ),
          };
        });
      }}
    />
  );
}
