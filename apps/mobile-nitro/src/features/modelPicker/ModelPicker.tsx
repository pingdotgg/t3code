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
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import { T3UIKit } from "app-t3uikit";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { renderRoot, Text, View, ViewController } from "react-nitro-renderer";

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
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  buildModelOptions,
  groupByProvider,
  type ModelOption,
  optionDescriptors,
  withOption,
} from "./modelOptions.ts";
import { ProviderIcon } from "./ProviderIcon.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";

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

function Segmented<T extends string>(props: {
  readonly options: ReadonlyArray<{ readonly id: T; readonly label: string }>;
  readonly selected: T | undefined;
  readonly onSelect: (id: T) => void;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{ flexDirection: "row", padding: 3, gap: 2 }}
      style={{ background: theme.groupedCard, cornerRadius: 10 }}
    >
      {props.options.map((option) => (
        <Pressable
          key={option.id}
          onPress={() => props.onSelect(option.id)}
          layout={{
            flexGrow: 1,
            paddingTop: 6,
            paddingBottom: 6,
            paddingLeft: 8,
            paddingRight: 8,
            alignItems: "center",
          }}
          style={{
            background: option.id === props.selected ? theme.card : theme.screenClear,
            cornerRadius: 8,
          }}
        >
          <Text
            fontSize={13}
            fontWeight={option.id === props.selected ? "semibold" : "regular"}
            color={option.id === props.selected ? theme.foreground : theme.secondary}
            numberOfLines={1}
          >
            {option.label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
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
      layout={{ width: 40, height: 40, justifyContent: "center", alignItems: "center" }}
      style={{
        background: props.selected ? theme.groupedCard : theme.screenClear,
        cornerRadius: 10,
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
        gap: 10,
        paddingLeft: 12,
        paddingRight: 6,
        height: 46,
      }}
      style={{
        background: props.selected ? theme.groupedCard : theme.screenClear,
        cornerRadius: 10,
      }}
    >
      <ProviderIcon driver={props.option.driver} size={18} />
      <Text
        fontSize={16}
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
          style={{ background: theme.groupedCard, cornerRadius: 5 }}
        >
          <Text fontSize={11} fontWeight="semibold" color={theme.secondary}>
            {m(msg("Default", { $context: "badge on the default model" }))}
          </Text>
        </View>
      ) : null}
      <View layout={{ flexGrow: 1 }} />
      {props.selected ? <Icon name="checkmark" size={15} color={theme.primary} /> : null}
      <Pressable
        onPress={props.onToggleFavorite}
        layout={{ width: 34, height: 34, justifyContent: "center", alignItems: "center" }}
      >
        <Icon
          name={props.favorite ? "star.fill" : "star"}
          size={16}
          color={props.favorite ? theme.warning : theme.tertiary}
        />
      </Pressable>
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
  const effort = descriptor(descriptors, "effort");
  const fast = descriptor(descriptors, "fastMode");
  const ultracode = descriptor(descriptors, "ultracode");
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
  const chooseRuntimeMode = () => {
    void uikit()
      .chooseOption(
        m(msg("Runtime", { $context: "agent permission mode setting" })),
        runtimeModes.map((choice) => ({
          title: m(choice.label),
          selected: choice.mode === runtimeMode,
        })),
      )
      .then((index) => {
        const choice = runtimeModes[index];
        if (choice) setComposerRuntimeMode(target, choice.mode);
      });
  };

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
        <View layout={{ width: 56 }}>
          <ScrollPage safeArea={false} gap={6} paddingTop={8} paddingBottom={8}>
            <View key="favorites" layout={{ alignItems: "center" }}>
              <RailButton
                selected={rail === "favorites"}
                onPress={() => appAtomRegistry.set(railAtom, "favorites")}
              >
                <Icon name="star.fill" size={17} color={theme.foreground} />
              </RailButton>
            </View>
            <View key="all" layout={{ alignItems: "center" }}>
              <RailButton
                selected={rail === "all"}
                onPress={() => appAtomRegistry.set(railAtom, "all")}
              >
                <Icon name="square.grid.2x2" size={17} color={theme.foreground} />
              </RailButton>
            </View>
            {groups.map((group) => (
              <View key={group.providerKey} layout={{ alignItems: "center" }}>
                <RailButton
                  selected={rail === group.providerKey}
                  onPress={() => appAtomRegistry.set(railAtom, group.providerKey)}
                >
                  <ProviderIcon driver={group.driver} size={20} />
                </RailButton>
              </View>
            ))}
          </ScrollPage>
        </View>
        <View layout={{ width: 1 }} style={{ background: theme.separator }} />
        <View layout={{ flex: 1 }}>
          <ScrollPage
            safeArea={false}
            gap={2}
            paddingTop={8}
            paddingBottom={8}
            paddingHorizontal={8}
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
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, gap: 12 }}>
        {effort?.type === "select" && effort.options.length > 0 ? (
          <View layout={{ gap: 6 }}>
            <Text fontSize={13} color={theme.secondary}>
              {effort.label}
            </Text>
            <Segmented
              options={effort.options.map((option) => ({ id: option.id, label: option.label }))}
              selected={getProviderOptionCurrentValue(effort, selection) as string | undefined}
              onSelect={(id) => setOption(effort.id, id)}
            />
          </View>
        ) : null}
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {fast?.type === "boolean" ? (
            <Segmented
              options={[
                { id: "standard", label: m(msg("Standard", { $context: "model speed tier" })) },
                { id: "fast", label: m(msg("Fast", { $context: "model speed tier" })) },
              ]}
              selected={
                getProviderOptionCurrentValue(fast, selection) === true ? "fast" : "standard"
              }
              onSelect={(id) => setOption(fast.id, id === "fast")}
            />
          ) : null}
          {ultracode?.type === "boolean" ? (
            <Pressable
              onPress={() =>
                setOption(
                  ultracode.id,
                  getProviderOptionCurrentValue(ultracode, selection) !== true,
                )
              }
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingLeft: 10,
                paddingRight: 10,
                height: 34,
              }}
              style={{
                background:
                  getProviderOptionCurrentValue(ultracode, selection) === true
                    ? theme.primary
                    : theme.groupedCard,
                cornerRadius: 10,
              }}
            >
              <Text
                fontSize={13}
                color={
                  getProviderOptionCurrentValue(ultracode, selection) === true
                    ? theme.primaryForeground
                    : theme.foreground
                }
              >
                {ultracode.label}
              </Text>
            </Pressable>
          ) : null}
          <View layout={{ flexGrow: 1 }} />
          <Pressable
            onPress={chooseRuntimeMode}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              height: 34,
              paddingLeft: 6,
            }}
          >
            <Icon name="lock.open" size={14} color={theme.secondary} />
            <Text fontSize={13} color={theme.foreground}>
              {runtimeModeLabel === undefined ? runtimeMode : m(runtimeModeLabel)}
            </Text>
            <Icon name="chevron.up.chevron.down" size={11} color={theme.secondary} />
          </Pressable>
        </View>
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
