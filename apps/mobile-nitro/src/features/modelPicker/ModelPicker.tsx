import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ModelSelection,
  type ProviderOptionDescriptor,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import { T3UIKit } from "app-t3uikit";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  defaultNewThreadModel,
  defaultNewThreadRuntimeMode,
  newChatDraftAtom,
} from "../../state/newChat.ts";
import { serverEnvironment } from "../../state/server.ts";
import {
  type ComposerSettings,
  composerSettingsAtom,
  environmentProjects,
  environmentThreadShells,
  selectThreadModel,
  setComposerRuntimeMode,
} from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import {
  buildModelOptions,
  groupByProvider,
  type ModelOption,
  optionDescriptors,
  withOption,
} from "./modelOptions.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
type Rail = "favorites" | "all" | string;
type Filters = { readonly favoritesOnly: boolean; readonly showLegacy: boolean };

// apps/mobile's RUNTIME_MODE_CHOICES labels.
const RUNTIME_MODES: ReadonlyArray<{ readonly mode: RuntimeMode; readonly label: string }> = [
  { mode: "approval-required", label: msg("Supervised") },
  { mode: "auto-accept-edits", label: msg("Auto-accept edits") },
  { mode: "auto", label: msg("Auto") },
  { mode: "full-access", label: msg("Full access") },
];

const MAX_INLINE_SEGMENTS = 6;

// The picker is one native sheet, reused: these say which thread it edits and how it filters.
const targetAtom = Atom.make<ThreadRef | null>(null).pipe(Atom.keepAlive);
const queryAtom = Atom.make("").pipe(Atom.keepAlive);
const filtersAtom = Atom.make<Filters>({ favoritesOnly: false, showLegacy: false }).pipe(
  Atom.keepAlive,
);
const railAtom = Atom.make<Rail | null>(null).pipe(Atom.keepAlive);

/** The thread's model and permissions as the next message uses them: the composer's picks first. */
export function useThreadPicks(ref: ThreadRef | null) {
  const shell = useAtomValue(ref ? environmentThreadShells.threadShellAtom(ref) : NO_SHELL);
  const settings = useAtomValue(ref ? composerSettingsAtom(ref) : NO_SETTINGS);
  const config = useAtomValue(serverEnvironment.configValueAtom(ref?.environmentId ?? null));
  // A new-thread draft has no shell yet: its project and defaults stand in.
  const draft = useAtomValue(newChatDraftAtom);
  const draftProjectId =
    shell === null && draft !== null && draft.threadId === ref?.threadId ? draft.projectId : null;
  const draftProject = useAtomValue(
    ref && draftProjectId
      ? environmentProjects.projectAtom({
          environmentId: ref.environmentId,
          projectId: draftProjectId,
        })
      : NO_PROJECT,
  );
  const projectId = shell?.projectId ?? draftProjectId;
  const selection: ModelSelection | null =
    settings.modelSelection ??
    shell?.modelSelection ??
    (draftProjectId ? defaultNewThreadModel(config, draftProject) : null);
  const options = buildModelOptions(config, selection, projectId);
  const current =
    options.find(
      (option) =>
        option.selection.instanceId === selection?.instanceId &&
        option.selection.model === selection.model,
    ) ?? null;
  return {
    config,
    projectId,
    options,
    selection,
    current,
    runtimeMode:
      settings.runtimeMode ??
      shell?.runtimeMode ??
      (draftProjectId ? defaultNewThreadRuntimeMode(config, draftProject) : "full-access"),
  };
}
const NO_SHELL = Atom.make(null);
const NO_PROJECT = Atom.make(null);
const NO_SETTINGS = Atom.make<ComposerSettings>({});

function descriptor(descriptors: ReadonlyArray<ProviderOptionDescriptor>, id: string) {
  return descriptors.find((candidate) => candidate.id === id);
}

/** What the composer chip shows: the model's short name and its reasoning effort. */
export function useModelSummary(ref: ThreadRef) {
  const m = useMessages();
  const { current, selection } = useThreadPicks(ref);
  const effort = descriptor(optionDescriptors(current, selection), "effort");
  const effortValue = getProviderOptionCurrentValue(effort, selection);
  const effortLabel =
    effort?.type === "select"
      ? effort.options.find((option) => option.id === effortValue)?.label
      : undefined;
  return {
    driver: current?.driver ?? null,
    label: current?.shortName ?? selection?.model ?? m(msg("Model")),
    effortLabel,
  };
}

function RailButton(props: {
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}
      style={{
        background: props.selected ? theme.groupedCard : theme.screenClear,
        cornerRadius: 12,
      }}
    >
      {props.children}
    </Pressable>
  );
}

function ModelRow(props: {
  readonly option: ModelOption;
  readonly selected: boolean;
  readonly favorite: boolean;
  readonly onSelect: () => void;
  readonly onToggleFavorite: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      onPress={props.onSelect}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 10,
        paddingRight: 2,
        minHeight: 48,
      }}
      style={{
        background: props.selected ? theme.groupedCard : theme.screenClear,
        cornerRadius: 12,
      }}
    >
      <ProviderIcon driver={props.option.driver} size={20} />
      <Text
        fontSize={16}
        fontWeight={props.selected ? "semibold" : "medium"}
        color={theme.foreground}
        numberOfLines={1}
        ellipsizeMode="tail"
        layout={{ flexShrink: 1 }}
      >
        {props.option.label}
      </Text>
      {props.option.isDefault ? (
        <View
          layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
          style={{
            background: themeColorWithAlpha(
              theme.foreground,
              theme.appearance === "dark" ? 0.09 : 0.07,
            ),
            cornerRadius: 6,
          }}
        >
          <Text fontSize={11} fontWeight="semibold" color={theme.secondary}>
            {m(msg("Default", { $context: "badge on the default model" }))}
          </Text>
        </View>
      ) : null}
      {props.option.isLegacy ? (
        <View
          layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
          style={{
            background: themeColorWithAlpha(
              theme.foreground,
              theme.appearance === "dark" ? 0.08 : 0.05,
            ),
            cornerRadius: 6,
          }}
        >
          <Text fontSize={11} fontWeight="medium" color={theme.secondary}>
            {m(msg("Legacy", { $context: "badge on an older model" }))}
          </Text>
        </View>
      ) : null}
      <View layout={{ flexGrow: 1 }} />
      {props.selected ? <Icon name="checkmark" size={17} color={theme.primary} /> : null}
      <Pressable
        onPress={props.onToggleFavorite}
        layout={{ width: 40, height: 44, justifyContent: "center", alignItems: "center" }}
      >
        <Icon
          name={props.favorite ? "star.fill" : "star"}
          size={19}
          color={props.favorite ? theme.warning : theme.tertiary}
        />
      </Pressable>
    </Pressable>
  );
}

function MenuSelectorRow(props: {
  readonly icon?: string;
  readonly label: string;
  readonly value: string;
  readonly accessibilityTitle: string;
  readonly items: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly on: boolean;
  }>;
  readonly onSelect: (id: string) => void;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        height: 44,
        paddingLeft: 14,
        paddingRight: 14,
      }}
      style={{ background: theme.groupedCard, cornerRadius: 12 }}
    >
      {props.icon === undefined ? null : (
        <Icon name={props.icon} size={16} color={theme.secondary} />
      )}
      <Text fontSize={15} color={theme.secondary} numberOfLines={1}>
        {props.label}
      </Text>
      <View layout={{ flexGrow: 1 }} />
      <Text
        fontSize={15}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        ellipsizeMode="tail"
        layout={{ flexShrink: 1 }}
      >
        {props.value}
      </Text>
      <Icon name="chevron.up.chevron.down" size={13} color={theme.secondary} />
      <MenuOverlay
        accessibilityTitle={props.accessibilityTitle}
        items={props.items.map((item) => ({ ...item, group: "" }))}
        onSelect={props.onSelect}
      />
    </View>
  );
}

function BooleanOptionPill(props: {
  readonly label: string;
  readonly active: boolean;
  readonly onToggle: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onToggle}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingLeft: 14,
        paddingRight: 14,
        height: 38,
      }}
      style={{
        background: props.active ? theme.primary : theme.groupedCard,
        cornerRadius: 19,
      }}
    >
      <Icon
        name={props.active ? "checkmark.circle.fill" : "sparkles"}
        size={15}
        color={props.active ? theme.primaryForeground : theme.secondary}
      />
      <Text
        fontSize={14}
        fontWeight="semibold"
        color={props.active ? theme.primaryForeground : theme.foreground}
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function ModelPickerContent() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("bottom", "left", "right", "top");
  const target = useAtomValue(targetAtom);
  const query = useAtomValue(queryAtom);
  const filters = useAtomValue(filtersAtom);
  const railChoice = useAtomValue(railAtom);
  const { config, options, selection, current, runtimeMode } = useThreadPicks(target);
  if (target === null) return null;

  const favorites = resolveModelPreferences(config?.settings ?? DEFAULT_SERVER_SETTINGS).favorites;
  const favoriteKeys = new Set(
    favorites.map((favorite) => `${favorite.provider}:${favorite.model}`),
  );
  const groups = groupByProvider(options);
  const rail: Rail =
    railChoice ?? (favoriteKeys.size > 0 ? "favorites" : (current?.providerKey ?? "all"));
  const searching = query.trim().length > 0;
  const inRail = options.filter(
    (option) =>
      searching ||
      rail === "all" ||
      (rail === "favorites" ? favoriteKeys.has(option.key) : option.providerKey === rail),
  );
  const filtered = inRail.filter(
    (option) =>
      (!filters.favoritesOnly || favoriteKeys.has(option.key)) &&
      (filters.showLegacy ||
        searching ||
        !option.isLegacy ||
        option.key === current?.key ||
        favoriteKeys.has(option.key)),
  );
  const visible = searching
    ? rankModelPickerSearch(filtered, query, (option) => ({
        driverKind: option.driver,
        providerDisplayName: option.providerLabel,
        name: option.label,
        slug: option.selection.model,
        shortName: option.shortName,
        isFavorite: favoriteKeys.has(option.key),
      }))
    : filtered;

  const descriptors = optionDescriptors(current, selection);
  const selectDescriptors = descriptors.filter(
    (item): item is Extract<ProviderOptionDescriptor, { readonly type: "select" }> =>
      item.type === "select" && item.options.length > 0,
  );
  const fast = descriptor(descriptors, "fastMode");
  const extraBooleans = descriptors.filter(
    (item): item is Extract<ProviderOptionDescriptor, { readonly type: "boolean" }> =>
      item.type === "boolean" && item.id !== "fastMode",
  );
  const setOption = (id: string, value: string | boolean) => {
    if (selection) selectThreadModel(target, withOption(selection, id, value));
  };
  const select = (option: ModelOption) => {
    // The same model keeps its options; another model starts from its own defaults.
    selectThreadModel(
      target,
      option.key === current?.key && selection ? selection : option.selection,
    );
  };
  const toggleFavorite = (option: ModelOption) => {
    const settings = config?.settings;
    if (!settings) return;
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId: target.environmentId,
      input: {
        patch: {
          setModelFavorites: [
            {
              provider: option.selection.instanceId,
              model: option.selection.model,
              favorite: !favoriteKeys.has(option.key),
            },
          ],
          // A first write claims the list, as apps/mobile's migration does.
          ...(settings.favorites === null ? { migrateModelPreferences: { favorites } } : {}),
        },
      },
    });
  };
  const runtimeModes = RUNTIME_MODES.filter(
    (choice) =>
      current?.supportedRuntimeModes === undefined ||
      current.supportedRuntimeModes.includes(choice.mode),
  );
  const runtimeModeLabel = RUNTIME_MODES.find((choice) => choice.mode === runtimeMode)?.label;
  const runtimeTitle = m(msg("Runtime", { $context: "agent permission mode setting" }));
  const hasSpeedOrBooleans = fast?.type === "boolean" || extraBooleans.length > 0;

  return (
    <View
      layout={{
        flex: 1,
        paddingTop: insets.top,
        paddingBottom: Math.max(insets.bottom, 12),
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
      style={{ background: theme.screen }}
    >
      <View layout={{ flex: 1, flexDirection: "row" }}>
        <View layout={{ width: 58 }}>
          <ScrollPage safeArea={false} gap={6} paddingTop={8} paddingBottom={8}>
            <View key="favorites" layout={{ alignItems: "center" }}>
              <RailButton
                selected={rail === "favorites"}
                onPress={() => appAtomRegistry.set(railAtom, "favorites")}
              >
                <Icon
                  name="star.fill"
                  size={20}
                  color={rail === "favorites" ? theme.foreground : theme.secondary}
                />
              </RailButton>
            </View>
            <View key="all" layout={{ alignItems: "center" }}>
              <RailButton
                selected={rail === "all"}
                onPress={() => appAtomRegistry.set(railAtom, "all")}
              >
                <Icon
                  name="square.grid.2x2"
                  size={20}
                  color={rail === "all" ? theme.foreground : theme.secondary}
                />
              </RailButton>
            </View>
            {groups.map((group) => (
              <View key={group.providerKey} layout={{ alignItems: "center" }}>
                <RailButton
                  selected={rail === group.providerKey}
                  onPress={() => appAtomRegistry.set(railAtom, group.providerKey)}
                >
                  <ProviderIcon
                    driver={group.driver}
                    size={24}
                    opacity={rail === group.providerKey ? 1 : 0.72}
                  />
                </RailButton>
              </View>
            ))}
          </ScrollPage>
        </View>
        <View
          layout={{ width: 1 }}
          style={{
            background: themeColorWithAlpha(
              theme.foreground,
              theme.appearance === "dark" ? 0.1 : 0.08,
            ),
          }}
        />
        <View layout={{ flex: 1 }}>
          <ScrollPage
            safeArea={false}
            gap={2}
            paddingTop={8}
            paddingBottom={8}
            paddingHorizontal={6}
          >
            {visible.length === 0 ? (
              <Text fontSize={15} color={theme.secondary} layout={{ padding: 16 }}>
                {searching
                  ? m(msg("No matching models"))
                  : rail === "favorites"
                    ? m(msg("No favorite models"))
                    : m(msg("No available models"))}
              </Text>
            ) : (
              visible.map((option) => (
                <ModelRow
                  key={option.key}
                  option={option}
                  selected={option.key === current?.key}
                  favorite={favoriteKeys.has(option.key)}
                  onSelect={() => select(option)}
                  onToggleFavorite={() => toggleFavorite(option)}
                />
              ))
            )}
          </ScrollPage>
        </View>
      </View>
      <View
        layout={{ height: 1 }}
        style={{
          background: themeColorWithAlpha(
            theme.foreground,
            theme.appearance === "dark" ? 0.1 : 0.08,
          ),
        }}
      />
      <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, gap: 10 }}>
        {selectDescriptors.map((item) => {
          const selectedValue = getProviderOptionCurrentValue(item, selection) as
            | string
            | undefined;
          if (item.options.length > MAX_INLINE_SEGMENTS) {
            const currentLabel =
              item.options.find((option) => option.id === selectedValue)?.label ??
              selectedValue ??
              "";
            return (
              <MenuSelectorRow
                key={item.id}
                label={item.label}
                value={currentLabel}
                accessibilityTitle={item.label}
                items={item.options.map((option) => ({
                  id: option.id,
                  title: option.label,
                  on: option.id === selectedValue,
                }))}
                onSelect={(id) => setOption(item.id, id)}
              />
            );
          }
          return (
            <View key={item.id} layout={{ gap: 6 }}>
              <Text
                fontSize={13}
                fontWeight="semibold"
                color={theme.secondary}
                layout={{ paddingLeft: 2 }}
              >
                {item.label}
              </Text>
              <SegmentedControl
                options={item.options.map((option) => ({
                  value: option.id,
                  label: option.label,
                }))}
                selected={selectedValue}
                onSelect={(id) => setOption(item.id, id)}
              />
            </View>
          );
        })}
        {hasSpeedOrBooleans ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            {fast?.type === "boolean" ? (
              <SegmentedControl
                flex={1}
                options={[
                  {
                    value: "standard",
                    label: m(msg("Standard", { $context: "model speed tier" })),
                  },
                  { value: "fast", label: m(msg("Fast", { $context: "model speed tier" })) },
                ]}
                selected={
                  getProviderOptionCurrentValue(fast, selection) === true ? "fast" : "standard"
                }
                onSelect={(id) => setOption(fast.id, id === "fast")}
              />
            ) : null}
            {extraBooleans.map((item) => {
              const active = getProviderOptionCurrentValue(item, selection) === true;
              return (
                <BooleanOptionPill
                  key={item.id}
                  label={item.label}
                  active={active}
                  onToggle={() => setOption(item.id, !active)}
                />
              );
            })}
          </View>
        ) : null}
        <MenuSelectorRow
          icon={runtimeMode === "full-access" ? "lock.open" : "lock"}
          label={runtimeTitle}
          value={runtimeModeLabel === undefined ? runtimeMode : m(runtimeModeLabel)}
          accessibilityTitle={runtimeTitle}
          items={runtimeModes.map((choice) => ({
            id: choice.mode,
            title: m(choice.label),
            on: choice.mode === runtimeMode,
          }))}
          onSelect={(id) => {
            const choice = runtimeModes.find((candidate) => candidate.mode === id);
            if (choice) setComposerRuntimeMode(target, choice.mode);
          }}
        />
      </View>
    </View>
  );
}

let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());
let sheet: ViewController | undefined;

const filterItems = (filters: Filters) => [
  { id: "favoritesOnly", title: mNow(msg("Favorites only")), on: filters.favoritesOnly },
  { id: "showLegacy", title: mNow(msg("Show legacy models")), on: filters.showLegacy },
];

/** Opens the native model sheet for `ref`. Its React root is created once and reused. */
export function openModelPicker(ref: ThreadRef): void {
  appAtomRegistry.set(targetAtom, ref);
  appAtomRegistry.set(queryAtom, "");
  appAtomRegistry.set(railAtom, null);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ModelPickerContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg("Model")),
    mNow(msg("Find a model")),
    filterItems(appAtomRegistry.get(filtersAtom)),
    (text) => appAtomRegistry.set(queryAtom, text),
    (id, on) => {
      const next = { ...appAtomRegistry.get(filtersAtom), [id]: on };
      appAtomRegistry.set(filtersAtom, next);
      uikit().setSheetFilters(filterItems(next));
    },
    () => appAtomRegistry.set(queryAtom, ""),
  );
}
