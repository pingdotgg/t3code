import { useAtomValue } from "@effect/atom-react";
import type { LegendListRef } from "@legendapp/list/react";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { fileDisplayName } from "@t3tools/shared/path";
import { CheckIcon, ChevronDownIcon, FolderIcon, LayersIcon } from "lucide-react";
import { Fragment, useRef, useState, type ReactNode } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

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
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectPinButton } from "../ProjectPinButton";
import {
  scrollVirtualizedComboboxRowIntoView,
  VirtualizedComboboxList,
} from "../VirtualizedComboboxList";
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
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import {
  ALL_CHECKOUTS_VALUE,
  ALL_ENVIRONMENTS_VALUE,
  ALL_PROJECTS_VALUE,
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
import { useRenderedSettingsPathname } from "./useRenderedSettingsPathname";

export const SETTINGS_DEVICE_ONLY_PATHS: ReadonlySet<string> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/chat",
  "/settings/diffs",
  "/settings/snap-shot",
  "/settings/connections",
  // Access picks its environment on the page itself.
  "/settings/access",
  "/settings/about",
]);

interface SettingsScopeMenuProps {
  readonly value: SettingsScopeSearch;
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly environments: readonly EnvironmentPresentation[];
  readonly singleEnvironment: boolean;
  readonly onChange: (next: SettingsScopeSearch) => void;
}

export function SettingsScopeSentence() {
  const scope = useOptionalSettingsScope();
  const pathname = useRenderedSettingsPathname();
  const { environments } = useEnvironments();
  if (scope === null || SETTINGS_DEVICE_ONLY_PATHS.has(pathname)) return null;
  const props: SettingsScopeMenuProps = {
    value: scope.search,
    singleEnvironment: scope.singleEnvironment,
    groups: scope.groups,
    environments,
    onChange: scope.selectScope,
  };
  const group = scope.groups.find((candidate) => candidate.projectKey === scope.search.project);
  const hasCheckouts = group ? settingsScopeCheckoutChoices(group, scope.search).length > 0 : false;
  const project = <ProjectScopeMenu {...props} />;
  const environment = <EnvironmentScopeMenu {...props} />;
  const checkout = <CheckoutScopeMenu {...props} />;
  const onEnvironment = scope.search.machine || scope.scope.kind === "checkout";
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-3 text-sm text-muted-foreground sm:px-4">
      {onEnvironment && hasCheckouts ? (
        <T context="settings scope sentence; each variable is a menu">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">Applying settings for</span>
            <Var>{project}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">on</span>
            <Var>{environment}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">in</span>
            <Var>{checkout}</Var>
          </span>
        </T>
      ) : onEnvironment ? (
        <T context="settings scope sentence; each variable is a menu">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">Applying settings for</span>
            <Var>{project}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">on</span>
            <Var>{environment}</Var>
          </span>
        </T>
      ) : hasCheckouts ? (
        <T context="settings scope sentence; each variable is a menu">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">Applying settings for</span>
            <Var>{project}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">across</span>
            <Var>{environment}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">in</span>
            <Var>{checkout}</Var>
          </span>
        </T>
      ) : (
        <T context="settings scope sentence; each variable is a menu">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">Applying settings for</span>
            <Var>{project}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">across</span>
            <Var>{environment}</Var>
          </span>
        </T>
      )}
    </p>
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
        title={<span className="truncate">{option.label}</span>}
        description={
          option.secondary ? (
            <span className="truncate text-xs text-muted-foreground">{option.secondary}</span>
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

const SCOPE_MENU_ROW_HEIGHT = 28;
const SCOPE_MENU_MAX_HEIGHT = 316;

function ScopeMenu({
  ariaLabel,
  icon,
  label,
  value,
  options,
  allOption,
  searchLabel,
  onChange,
}: {
  ariaLabel: string;
  icon: ReactNode;
  label: string;
  value: string;
  options: ScopeOption[];
  allOption: ScopeOption | null;
  searchLabel: string;
  onChange: (next: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const listRef = useRef<LegendListRef | null>(null);
  const highlightedValueRef = useRef<string | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedOptions = useOrderWhileOpen(options, (option) => option.value, open);
  const Trigger = orderedOptions.length > 6 ? ComboboxTrigger : MenuTrigger;
  const trigger = (
    <Trigger
      aria-label={`${ariaLabel}: ${label}`}
      render={<Button variant="outline" size="sm" />}
      className="min-w-0 max-w-[min(100%,18rem)]"
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      <ChevronDownIcon
        aria-hidden
        strokeWidth={1.75}
        className="-me-0.5 size-3.5 shrink-0 text-muted-foreground opacity-70"
      />
    </Trigger>
  );
  const choices = allOption ? [allOption, ...orderedOptions] : orderedOptions;
  if (orderedOptions.length > 6) {
    const needle = query.trim().normalize("NFD").toLowerCase();
    const filteredItems = choices.filter((option) =>
      `${option.label} ${option.secondary ?? ""} ${option.value}`
        .normalize("NFD")
        .toLowerCase()
        .includes(needle),
    );
    const renderScopeOption = (option: ScopeOption, index: number) => {
      const optionIndex = needle.length === 0 ? (allOption ? index - 1 : index) : -1;
      const showPinnedBreak =
        optionIndex > 0 &&
        isPinnedSectionBoundary(
          orderedOptions,
          optionIndex,
          (candidate) => candidate.pin?.pinned === true,
        );
      return (
        <div key={option.value}>
          {showPinnedBreak ? <div aria-hidden="true" className="mx-2 my-1 h-px bg-border" /> : null}
          <ComboboxItem
            index={index}
            aria-posinset={index + 1}
            aria-setsize={filteredItems.length}
            value={option}
            data-pin-item-id={option.pin ? option.value : undefined}
          >
            <ScopeOptionLabel option={option} pinShortcutLabel={pinShortcutLabel} />
            {option.value === value ? (
              <CheckIcon aria-hidden className="size-3.5 shrink-0" />
            ) : null}
          </ComboboxItem>
        </div>
      );
    };
    const extraData = { filteredItems, value, pinShortcutLabel, needle };
    return (
      <Combobox
        items={choices}
        filteredItems={filteredItems}
        filter={null}
        autoHighlight
        virtualized
        open={open}
        itemToStringLabel={(option) => option.label}
        isItemEqualToValue={(a, b) => a.value === b.value}
        value={choices.find((option) => option.value === value) ?? null}
        onItemHighlighted={(option, eventDetails) => {
          highlightedValueRef.current = option?.value ?? null;
          if (!open || eventDetails.index < 0 || eventDetails.reason === "pointer") return;
          scrollVirtualizedComboboxRowIntoView(listRef.current, eventDetails.index);
        }}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) {
            setQuery("");
            highlightedValueRef.current = null;
          }
        }}
        onValueChange={(option) => {
          if (option) onChange(option.value);
        }}
      >
        {trigger}
        <ComboboxPopup
          align="start"
          className="w-80"
          onKeyDown={(event) =>
            handleHighlightedPinKeyDown(
              event,
              keybindings,
              orderedOptions,
              (option) => option.value,
              (option) => option.pin?.onToggle(),
            )
          }
        >
          <ComboboxSearchInput
            aria-label={searchLabel}
            placeholder={searchLabel}
            value={query}
            onChange={(event) => {
              const nextQuery = event.target.value;
              setQuery(nextQuery);
              if (nextQuery.trim().length > 0) {
                void listRef.current?.scrollToOffset?.({ offset: 0, animated: false });
              }
            }}
            onKeyDown={(event) => {
              if (
                event.defaultPrevented ||
                event.nativeEvent.isComposing ||
                event.keyCode === 229 ||
                event.key !== "Enter" ||
                event.shiftKey ||
                event.ctrlKey ||
                event.altKey ||
                event.metaKey
              ) {
                return;
              }
              const highlighted = highlightedValueRef.current;
              const match =
                highlighted === null
                  ? null
                  : (filteredItems.find((candidate) => candidate.value === highlighted) ?? null);
              if (!match) return;
              (
                event as typeof event & { preventBaseUIHandler?: () => void }
              ).preventBaseUIHandler?.();
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
              setQuery("");
              onChange(match.value);
            }}
          />
          <ComboboxEmpty>
            <T>No matches found.</T>
          </ComboboxEmpty>
          <VirtualizedComboboxList
            listRef={listRef}
            items={filteredItems}
            keyExtractor={(option) => option.value}
            renderItem={renderScopeOption}
            estimatedItemSize={SCOPE_MENU_ROW_HEIGHT}
            maxHeight={SCOPE_MENU_MAX_HEIGHT}
            initialSelectedIndex={
              needle.length === 0
                ? filteredItems.findIndex((option) => option.value === value)
                : undefined
            }
            extraData={extraData}
          />
        </ComboboxPopup>
      </Combobox>
    );
  }
  return (
    <Menu open={open} onOpenChange={setOpen}>
      {trigger}
      <MenuPopup
        align="start"
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedOptions,
            (option) => option.value,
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
            : singleEnvironment
              ? gt`No environments`
              : gt`All environments`
      }
      value={environmentValue}
      onChange={(next) => onChange(selectEnvironmentAxis(value, next))}
      searchLabel={gt`Search environments`}
      allOption={
        singleEnvironment
          ? null
          : {
              value: ALL_ENVIRONMENTS_VALUE,
              label: gt`All environments`,
              icon: <LayersIcon aria-hidden className="size-3.5 shrink-0" />,
            }
      }
      options={options.map((environment) => {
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
      })}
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
      options={checkouts.map((member) => ({
        value: member.physicalProjectKey,
        label: fileDisplayName(member.workspaceRoot),
        secondary: member.workspaceRoot,
      }))}
    />
  );
}

function ProjectScopeMenu({ value, groups, environments, onChange }: SettingsScopeMenuProps) {
  const gt = useGT();
  const selected = groups.find((group) => group.projectKey === value.project);
  const projects = projectScopeMenuGroups(groups, value).map((group) => ({
    group,
    machines: settingsScopeProjectMachines(group, environments, true).join(", "),
  }));
  return (
    <ScopeMenu
      ariaLabel={gt`Project scope`}
      icon={selected ? <ProjectFavicon project={selected} className="size-3.5 shrink-0" /> : null}
      label={selected?.displayName ?? (value.project ? gt`Unavailable project` : gt`All projects`)}
      value={projectAxisValue(value)}
      onChange={(next) => onChange(selectProjectAxis(value, next))}
      searchLabel={gt`Search projects`}
      allOption={{ value: ALL_PROJECTS_VALUE, label: gt`All projects` }}
      options={projects.map(({ group, machines }) => {
        const sameName = projects.filter(
          (other) =>
            other.group.projectKey !== group.projectKey &&
            other.group.displayName === group.displayName,
        );
        const location =
          sameName.length === 0
            ? environments.length > 1
              ? group.workspaceRoot
              : ""
            : sameName.some((other) => other.machines === machines)
              ? `${machines} · ${group.workspaceRoot}`
              : machines;
        return {
          value: group.projectKey,
          label: group.displayName,
          secondary: group.archived
            ? [gt({ context: "project state" })`Archived`, location].filter(Boolean).join(" · ")
            : location,
          icon: <ProjectFavicon project={group} className="size-3.5 shrink-0" />,
        };
      })}
    />
  );
}
