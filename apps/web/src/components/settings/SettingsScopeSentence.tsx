import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { fileDisplayName, foldSearchText } from "@t3tools/shared/path";
import { CheckIcon, ChevronDownIcon, FolderIcon, LayersIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { T, useGT, useMessages } from "gt-react";

import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { shortcutLabelForCommand } from "../../keybindings";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { textDirection } from "../../textDirection";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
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
import { PickerRowContent } from "../ui/picker-row-content";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import {
  resolveSettingsScope,
  type ResolvedSettingsScope,
  type SettingsScopeSearch,
} from "./settingsScope";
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
import { SETTINGS_TARGET_SUPPORT } from "./settingsTargetSupport";
import { useRenderedSettingsPathname } from "./useRenderedSettingsPathname";

export const SETTINGS_DEVICE_ONLY_PATHS: ReadonlySet<string> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/sidebar",
  "/settings/chat",
  "/settings/diffs",
  "/settings/snap-shot",
  "/settings/connections",
  "/settings/access",
  "/settings/about",
  "/settings/open-source-licenses",
]);

/** Pages with settings of this device among those of the picked machine. */
const MIXED_PATHS: ReadonlySet<string> = new Set([
  "/settings/voice",
  "/settings/browser",
  "/settings/devices",
  "/settings/labs",
]);

/** Pages where every setting of a machine is the same for all its projects. */
const SHARED_BY_PROJECTS_PATHS: ReadonlySet<string> = new Set([
  "/settings/maintenance",
  "/settings/labs",
]);

interface SettingsScopeMenuProps {
  readonly value: SettingsScopeSearch;
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly environments: readonly EnvironmentPresentation[];
  readonly onChange: (next: SettingsScopeSearch) => void;
}

/** Which project and machine the page's settings apply to, under its title. */
export function SettingsScopeControls() {
  const pathname = useRenderedSettingsPathname();
  if (pathname === "/settings/access") return <AccessScopeControls />;
  // The list on Projects is how a project is picked.
  if (pathname === "/settings/projects") return null;
  if (/^\/settings\/?$/.test(pathname) || SETTINGS_DEVICE_ONLY_PATHS.has(pathname)) return null;
  return <SettingsScopePicker />;
}

/** Pages that list things instead of holding settings, so the picker filters them. */
const LIST_PATHS: ReadonlySet<string> = new Set([
  "/settings/archived",
  "/settings/scheduled-tasks",
  "/settings/diagnostics",
]);

/** The same picker for one section, on a page that is otherwise about this device. */
export function SettingsScopePicker({
  sharedByProjects = false,
}: {
  /** Whether nothing in the section can differ for a project. */
  readonly sharedByProjects?: boolean;
}) {
  const scope = useOptionalSettingsScope();
  const { environments } = useEnvironments();
  const pathname = useRenderedSettingsPathname();
  if (scope === null) return null;
  const props: SettingsScopeMenuProps = {
    value: scope.search,
    groups: scope.groups,
    environments,
    onChange: scope.selectScope,
  };
  return (
    <ScopeGroup label={LIST_PATHS.has(pathname) ? <T>Showing</T> : <T>Applies to</T>}>
      <ProjectScopeMenu {...props} />
      <EnvironmentScopeMenu {...props} />
      <CheckoutScopeMenu {...props} />
      <ScopeEffect scope={scope.scope} sharedByProjects={sharedByProjects} />
    </ScopeGroup>
  );
}

/** What a narrowed scope means for the values on the page. */
function ScopeEffect({
  scope,
  sharedByProjects,
}: {
  readonly scope: ResolvedSettingsScope;
  readonly sharedByProjects: boolean;
}) {
  const gt = useGT();
  const { connectedEnvironments } = useSettingsScope();
  const sharesTextGenerators = connectedEnvironments.some(
    SETTINGS_TARGET_SUPPORT["text-generators"].on,
  );
  const { kind } = scope;
  const pathname = useRenderedSettingsPathname();
  const projectScoped = kind === "project" || kind === "checkout";
  if (LIST_PATHS.has(pathname)) return null;
  // These say it in a note of their own.
  if (projectScoped && (pathname === "/settings/keybindings" || pathname === "/settings/secrets"))
    return null;
  if (!projectScoped && kind !== "environment") return null;
  return (
    <span className="min-w-0 basis-full text-xs text-muted-foreground">
      {projectScoped && pathname === "/settings/providers" ? (
        <T>Only turning a provider on or off is kept for this project.</T>
      ) : projectScoped && pathname === "/settings/tools" ? (
        <T>Only servers added for this project can be changed here.</T>
      ) : projectScoped && pathname === "/settings/browser" ? (
        <T>
          Only agent browser access is kept for this project. Every project shares the profiles.
        </T>
      ) : projectScoped && pathname === "/settings/devices" ? (
        <T>Only agent device access is kept for this project.</T>
      ) : projectScoped && pathname === "/settings/voice" ? (
        <T>Only the project dictionary is kept for this project.</T>
      ) : projectScoped && pathname === "/settings/threads" && sharesTextGenerators ? (
        <T>Changes here apply only to this project, except text generators.</T>
      ) : projectScoped && (sharedByProjects || SHARED_BY_PROJECTS_PATHS.has(pathname)) ? (
        <T>Nothing here is kept per project. Choose All projects to change locked settings.</T>
      ) : projectScoped ? (
        <T>Changes here apply only to this project.</T>
      ) : (
        <>
          {gt`Changes here apply only to ${{ environment: scope.label }}.`}
          {MIXED_PATHS.has(pathname) ? (
            <>
              {" "}
              <T>Rows marked “This device” are saved on the device you are using.</T>
            </>
          ) : null}
        </>
      )}
    </span>
  );
}

/** Only the environment, for a section on a page that is otherwise about this device. */
export function SettingsEnvironmentPicker() {
  const { search, availableEnvironments: environments, selectScope } = useSettingsScope();
  if (
    environments.length < 2 &&
    (!search.machine || search.machine === environments[0]?.environmentId)
  )
    return null;
  return (
    <EnvironmentScopeMenu
      value={{ machine: search.machine }}
      groups={[]}
      environments={environments}
      onChange={selectScope}
    />
  );
}

function ScopeGroup({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-1">
      <span className="shrink-0 pe-1 text-xs text-muted-foreground @max-lg/settings-page:sr-only">
        {label}
      </span>
      {children}
    </div>
  );
}

/** Access has no projects, so a picked one is left alone and not shown. */
function AccessScopeControls() {
  const { search, selectScope } = useSettingsScope();
  const machine = search.machine === undefined ? null : EnvironmentId.make(search.machine);
  const { candidates } = useAccessEnvironment(machine);
  if (candidates.length < 2) return null;
  return (
    <ScopeGroup label={<T>Showing access for</T>}>
      <EnvironmentScopeMenu
        value={{ machine: search.machine }}
        groups={[]}
        environments={candidates}
        onChange={(next) => selectScope({ ...search, machine: next.machine })}
      />
    </ScopeGroup>
  );
}

interface ScopeOption {
  value: string;
  label: string;
  secondary?: string;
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
  return (
    <>
      <PickerRowContent
        icon={option.icon}
        title={
          <span className="truncate" dir={textDirection(option.label)}>
            {option.label}
          </span>
        }
        description={
          option.secondary ? (
            <span dir="ltr" className="truncate text-xs text-muted-foreground">
              {option.secondary}
            </span>
          ) : null
        }
      />
      {option.offline ? (
        <span className="shrink-0 text-xs text-muted-foreground">
          <T>Offline</T>
        </span>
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
  axisLabel,
  icon,
  label,
  value,
  optionValues,
  getOptions,
  allOption,
  searchLabel,
  onChange,
}: {
  ariaLabel: string;
  /** Names the axis once it is narrowed, when the label is only a name. */
  axisLabel: string;
  icon: ReactNode;
  label: string;
  value: string;
  optionValues: readonly string[];
  getOptions: () => readonly ScopeOption[];
  allOption: ScopeOption | null;
  searchLabel: string;
  onChange: (next: string) => void;
}) {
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
  const useCombobox = optionValues.length > 6;
  const narrowed = allOption !== null && value !== allOption.value;
  const inherited = allOption !== null && !narrowed;
  const Trigger = useCombobox ? ComboboxTrigger : MenuTrigger;
  const trigger = (
    <Trigger
      aria-label={`${ariaLabel}: ${label}`}
      render={<Button variant={inherited ? "ghost-muted" : "outline"} size="xs" />}
      // A percentage max-width is ignored when sizing the wrapping group, so the group would
      // reserve the full label width. A fixed cap plus shrink keeps narrow rows inside the page.
      className="min-w-0 max-w-80 shrink"
    >
      {narrowed ? (
        <span className="shrink-0 font-normal text-muted-foreground">{axisLabel}</span>
      ) : null}
      {icon}
      <span className="min-w-0 truncate" dir={textDirection(label)}>
        {label}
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
        <ComboboxPopup align="start" className="w-80 overflow-hidden">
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
          <ComboboxEmpty>
            <T>No matches found.</T>
          </ComboboxEmpty>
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
        align="start"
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

function EnvironmentScopeMenu({ value, groups, environments, onChange }: SettingsScopeMenuProps) {
  const messages = useMessages();
  const gt = useGT();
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
      ariaLabel={gt`Environment scope`}
      axisLabel={gt`Environment`}
      icon={
        selected ? (
          <EnvironmentMachineIcon
            aria-hidden
            kind={resolveEnvironmentMachineKind(selected.serverConfig)}
            className="size-3.5 shrink-0"
          />
        ) : null
      }
      label={
        selected
          ? settingsScopeEnvironmentLabel(selected, environments)
          : environmentValue !== ALL_ENVIRONMENTS_VALUE
            ? gt`Unavailable environment`
            : gt`All environments`
      }
      value={environmentValue}
      onChange={(next) => onChange(selectEnvironmentAxis(value, next))}
      searchLabel={gt`Search environments`}
      allOption={{
        value: ALL_ENVIRONMENTS_VALUE,
        label: gt`All environments`,
        icon: <LayersIcon aria-hidden className="size-3.5 shrink-0" />,
      }}
      optionValues={options.map((environment) => environment.environmentId)}
      getOptions={() =>
        options.map((environment) => {
          const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
          return {
            value: environment.environmentId,
            label: primary,
            secondary:
              environments.length <= 1
                ? ""
                : secondary || settingsScopeEnvironmentAddress(environment),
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
  const gt = useGT();
  const group = groups.find((candidate) => candidate.projectKey === value.project);
  const checkouts = group ? settingsScopeCheckoutChoices(group, value) : [];
  if (checkouts.length === 0) return null;
  const selected = checkouts.find((member) => member.physicalProjectKey === value.checkout);
  return (
    <ScopeMenu
      ariaLabel={gt`Checkout scope`}
      axisLabel={gt`Checkout`}
      icon={<FolderIcon aria-hidden className="size-3.5 shrink-0" />}
      label={
        selected
          ? settingsScopeCheckoutLabel(selected, checkouts)
          : value.checkout
            ? gt`Unavailable checkout`
            : gt`All checkouts`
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
      searchLabel={gt`Search checkouts`}
      allOption={{ value: ALL_CHECKOUTS_VALUE, label: gt`All checkouts` }}
      optionValues={checkouts.map((member) => member.physicalProjectKey)}
      getOptions={() =>
        checkouts.map((member) => ({
          value: member.physicalProjectKey,
          label: fileDisplayName(member.workspaceRoot),
          secondary: member.workspaceRoot,
        }))
      }
    />
  );
}

function ProjectScopeMenu({ value, groups, environments, onChange }: SettingsScopeMenuProps) {
  const gt = useGT();
  const selected = groups.find((group) => group.projectKey === value.project);
  const filteredGroups = projectScopeMenuGroups(groups, value);
  return (
    <ScopeMenu
      ariaLabel={gt`Project scope`}
      axisLabel={gt`Project`}
      icon={selected ? <ProjectFavicon project={selected} className="size-3.5 shrink-0" /> : null}
      label={selected?.displayName ?? (value.project ? gt`Unavailable project` : gt`All projects`)}
      value={projectAxisValue(value)}
      onChange={(next) => onChange(selectProjectAxis(value, next))}
      searchLabel={gt`Search projects`}
      allOption={{ value: ALL_PROJECTS_VALUE, label: gt`All projects` }}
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
              ? `${machines}, ${group.workspaceRoot}`
              : machines;
          return {
            value: group.projectKey,
            label: group.displayName,
            secondary: group.archived
              ? [gt({ context: "project state" })`Archived`, location].filter(Boolean).join(", ")
              : location,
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
