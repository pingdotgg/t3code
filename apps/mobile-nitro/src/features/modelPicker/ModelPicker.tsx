import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import {
  roomSummary,
  roomOptionMember,
  roomFromThread,
  roomActions,
  toggleRoomMember,
  teamModelKey,
  type RoomSettings,
} from "@t3tools/client-runtime/state/team-roster";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  withRememberedModelOptions,
  withStoredModelOptions,
} from "@t3tools/client-runtime/model-option-memory";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import {
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import { textGenerationConfig } from "@t3tools/client-runtime/settings-models";
import { pinnedQueuedEditModel } from "@t3tools/client-runtime/queued-run-edit";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveUnstartedThreadModelSelection } from "@t3tools/client-runtime/state/unstarted-thread-model";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  normalizeSelectionOptions,
} from "@t3tools/shared/model";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import {
  modelFavoriteChanges,
  resolveModelFavoriteSlug,
  resolveModelPreferences,
} from "@t3tools/shared/serverSettings";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Platform } from "nitro-ui-core";
import {
  ListDataSource,
  List,
  type ListRenderers,
  renderRoot,
  Text,
  useRootContext,
  View,
  ViewController,
} from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useViewControllerSize } from "../../navigation/createSheetStackNavigator.tsx";
import type { Preferences } from "../../state/preferences.logic.ts";
import { preferencesAtom, readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  defaultNewThreadModel,
  defaultNewThreadRuntimeMode,
  newChatDraftAtom,
  rememberModelPick,
} from "../../state/newChat.ts";
import { serverEnvironment, environmentSession, sessionHasScope } from "../../state/server.ts";
import {
  isQueuedRunEditSaving,
  selectComposerModel,
  useQueuedRunEdit,
} from "../../state/threadRun.ts";
import {
  type ComposerSettings,
  composerSettingsAtom,
  environmentProjects,
  environmentThreadShells,
  threadEnvironment,
  setComposerRuntimeMode,
} from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuChevron, MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  buildModelOptions,
  findModelOption,
  groupByProvider,
  type ModelOption,
  optionDescriptors,
  withOption,
} from "./modelOptions.ts";
import { ProviderIcon, ProviderInstanceIcon } from "./ProviderIcon.tsx";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
export type DraftModelPickerTarget = {
  readonly kind: "draft";
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly selection: ModelSelection | null;
  /** Leaves out providers the model can't come from. */
  readonly offersProvider?: (provider: ServerProvider) => boolean;
  readonly onSelectModel: (selection: ModelSelection) => void;
  /** Left out where only a model is chosen. */
  readonly runtimeMode?: RuntimeMode;
  readonly onUpdateRuntimeMode?: (runtimeMode: RuntimeMode) => void;
  /** Lists only models that can write text such as titles. */
  readonly textGeneration?: boolean;
  /** A first row for choosing no model. */
  readonly noModel?: {
    readonly label: string;
    readonly selected: boolean;
    readonly onSelect: () => void;
  };
};
type PickerTarget = ThreadRef | DraftModelPickerTarget;
type Rail = "favorites" | string;

function isDraftTarget(target: PickerTarget | null): target is DraftModelPickerTarget {
  return target !== null && "kind" in target && target.kind === "draft";
}

// apps/mobile's RUNTIME_MODE_CHOICES labels.
export const RUNTIME_MODE_CHOICES: ReadonlyArray<{
  readonly mode: RuntimeMode;
  readonly label: string;
}> = [
  { mode: "approval-required", label: msg("Supervised") },
  { mode: "auto-accept-edits", label: msg("Auto-accept edits") },
  { mode: "auto", label: msg("Auto") },
  { mode: "full-access", label: msg("Full access") },
];

// The picker is one native sheet, reused: these say which thread or draft it edits and what it shows.
const targetAtom = Atom.make<PickerTarget | null>(null).pipe(Atom.keepAlive);
const queryAtom = Atom.make("").pipe(Atom.keepAlive);
/** The providers whose older models "Show more" has revealed, until the sheet opens again. */
const expandedLegacyAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);
const railAtom = Atom.make<Rail | null>(null).pipe(Atom.keepAlive);

/**
 * The model and permissions the composer's text runs with: an edited queued message's own model,
 * else the composer's picks, else the thread's.
 */
export function useThreadPicks(ref: ThreadRef | null) {
  const shell = useAtomValue(ref ? environmentThreadShells.threadShellAtom(ref) : NO_SHELL);
  const settings = useAtomValue(ref ? composerSettingsAtom(ref) : NO_SETTINGS);
  const queuedEdit = useQueuedRunEdit(ref);
  const config = useAtomValue(serverEnvironment.configValueAtom(ref?.environmentId ?? null));
  // A new-thread draft has no shell yet: its project and defaults stand in.
  const draft = useAtomValue(newChatDraftAtom);
  const lastModel = useAtomValue(preferencesAtom, lastModelSelectionOf);
  const draftProjectId =
    shell === null && draft !== null && draft.threadId === ref?.threadId ? draft.projectId : null;
  const projectId = shell?.projectId ?? draftProjectId;
  const project = useAtomValue(
    ref && projectId
      ? environmentProjects.projectAtom({ environmentId: ref.environmentId, projectId })
      : NO_PROJECT,
  );
  const selection: ModelSelection | null =
    (queuedEdit
      ? (pinnedQueuedEditModel(queuedEdit) ?? shell?.modelSelection ?? queuedEdit.modelSelection)
      : ((shell ? shell.teamMembers?.[0] : settings.room?.teamMembers[0]) ??
        settings.modelSelection)) ??
    (shell
      ? resolveUnstartedThreadModelSelection(shell, config?.providers ?? [], () =>
          defaultNewThreadModel(config, project, null),
        )
      : null) ??
    (draftProjectId ? defaultNewThreadModel(config, project, lastModel) : null);
  const options = buildModelOptions(config, selection, projectId);
  const current = findModelOption(config, options, selection);
  return {
    shell,
    queuedEdit,
    draftProjectId,
    settings,
    config,
    projectId,
    options,
    selection,
    /** The model saved on the thread, whatever the composer has picked since. */
    stored: shell?.modelSelection ?? null,
    current,
    runtimeMode:
      settings.runtimeMode ??
      shell?.runtimeMode ??
      (draftProjectId ? defaultNewThreadRuntimeMode(config, project) : "full-access"),
  };
}
const lastModelSelectionOf = (preferences: Preferences) => preferences.lastModelSelection;
const NO_SHELL = Atom.make(null);
const NO_PROJECT = Atom.make(null);
const NO_SETTINGS = Atom.make<ComposerSettings>({});

/** What the composer chip shows: the model's short name and its reasoning effort. */
export function useModelSummary(current: ModelOption | null, selection: ModelSelection | null) {
  const m = useMessages();
  const effort = optionDescriptors(current, selection).find(isReasoningSelect);
  return {
    driver: current?.driver ?? null,
    iconUrl: current?.providerIconUrl ?? null,
    badge: current?.providerBadge,
    label: current?.shortName ?? selection?.model ?? m(msg("Model")),
    effortLabel: getProviderOptionCurrentLabel(effort, selection),
  };
}

type RailRowMap = {
  rail: {
    readonly id: Rail;
    readonly title: string;
    readonly driver: string | null;
    readonly iconUrl: string | null;
    readonly badge: ModelOption["providerBadge"];
    readonly selected: boolean;
  };
};

const isSameBadge = (left: ModelOption["providerBadge"], right: ModelOption["providerBadge"]) =>
  left?.showBadge === right?.showBadge &&
  left?.initials === right?.initials &&
  left?.accentColor === right?.accentColor;

type MainRowMap = {
  header: {
    readonly title: string;
    readonly driver: string | null;
    readonly iconUrl: string | null;
    readonly icon: string | null;
  };
  model: {
    readonly option: ModelOption;
    readonly selected: boolean;
    readonly favorite: boolean;
    readonly showProvider: boolean;
    /** Another listed row has an account badge, so every title starts after one. */
    readonly reserveBadge: boolean;
  };
  legacyToggle: {
    readonly providerKey: string;
    readonly expanded: boolean;
  };
  noModel: {
    readonly label: string;
    readonly selected: boolean;
  };
  empty: {
    readonly message: string;
  };
  options: {
    readonly signature: string;
  };
};

type PickerActions = {
  readonly selectRail: (id: Rail) => void;
  readonly selectModel: (key: string) => void;
  readonly selectNoModel: () => void;
  readonly toggleLegacy: (providerKey: string) => void;
  readonly toggleFavorite: (option: ModelOption) => void;
  readonly setOption: (id: string, value: string | boolean) => void;
  readonly setRuntimeMode: (mode: RuntimeMode) => void;
};

type OptionsState = {
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly selection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode | undefined;
  readonly runtimeModes: ReadonlyArray<{ readonly mode: RuntimeMode; readonly label: string }>;
  readonly currentModelLabel: string | null;
  readonly showModelSubtitle: boolean;
};

const ActionsContext = createContext<React.RefObject<PickerActions> | null>(null);
const OptionsContext = createContext<OptionsState | null>(null);
const RAIL_WIDTH = 58;
/** How far the model list fades out above the pinned options. */
const OPTIONS_FADE = 20;
/** How far the lists fade under the grabber or search field. */
const SEARCH_FADE = 12;
/** A row's 20 pt provider icon with the widest usual two-letter account badge. */
const BADGED_ICON_WIDTH = 42;
/** Below this much room (a phone in landscape) the options scroll at the end of the models. */
const PINNED_OPTIONS_MIN_HEIGHT = 400;

function RailItemView(props: RailRowMap["rail"]) {
  const theme = useTheme();
  const actions = useContext(ActionsContext);
  return (
    <View layout={{ alignItems: "center", paddingBottom: 6 }}>
      <Pressable
        onPress={() => actions?.current.selectRail(props.id)}
        accessibilityTitle={props.title}
        layout={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}
        style={{
          background: props.selected ? theme.groupedCard : theme.screenClear,
          cornerRadius: 12,
          cornerCurve: "continuous",
        }}
      >
        {props.driver === null ? (
          <Icon
            name="star.fill"
            size={20}
            color={props.selected ? theme.foreground : theme.secondary}
          />
        ) : (
          // Android clips a faded view to its bounds, and the badge hangs outside the icon's.
          <View
            layout={{
              width: RAIL_WIDTH,
              height: 44,
              justifyContent: "center",
              alignItems: "center",
            }}
            style={{ opacity: props.selected ? 1 : 0.72 }}
          >
            <ProviderInstanceIcon
              driver={props.driver}
              iconUrl={props.iconUrl}
              displayName={props.title}
              accentColor={props.badge?.accentColor}
              badgeText={props.badge?.initials}
              showBadge={props.badge?.showBadge === true}
              surfaceColor={props.selected ? theme.groupedCard : theme.screen}
              size={24}
            />
          </View>
        )}
      </Pressable>
    </View>
  );
}

const railRenderers: ListRenderers<RailRowMap> = {
  rail: ({ item }) => <RailItemView {...item.data} />,
};

function SectionHeaderView(props: MainRowMap["header"]) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      {props.icon !== null ? <Icon name={props.icon} size={13} color={theme.secondary} /> : null}
      {props.driver !== null ? (
        <ProviderIcon driver={props.driver} iconUrl={props.iconUrl} size={15} />
      ) : null}
      <Text
        fontSize={13}
        fontWeight="semibold"
        color={theme.secondary}
        numberOfLines={1}
        iosRenderer="label"
      >
        {props.title}
      </Text>
    </View>
  );
}

function ModelRowView(props: MainRowMap["model"]) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ActionsContext);
  return (
    <View layout={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 2 }}>
      <View
        layout={{ flexDirection: "row", alignItems: "center", paddingRight: 4 }}
        style={{
          background: props.selected ? theme.groupedCard : theme.screenClear,
          cornerRadius: 12,
          cornerCurve: "continuous",
        }}
      >
        <Pressable
          onPress={() => actions?.current.selectModel(props.option.key)}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 8,
            minHeight: 48,
          }}
        >
          {props.showProvider ? (
            <View
              layout={{
                minWidth: props.reserveBadge ? BADGED_ICON_WIDTH : 20,
                alignItems: "flex-start",
              }}
            >
              <ProviderInstanceIcon
                driver={props.option.driver}
                iconUrl={props.option.providerIconUrl}
                displayName={props.option.providerLabel}
                accentColor={props.option.providerBadge?.accentColor}
                badgeText={props.option.providerBadge?.initials}
                showBadge={props.option.providerBadge?.showBadge === true}
                surfaceColor={props.selected ? theme.groupedCard : theme.screen}
                size={20}
              />
            </View>
          ) : null}
          <View layout={{ flex: 1, paddingTop: 6, paddingBottom: 6, gap: 2 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text
                fontSize={16}
                fontWeight={props.selected ? "semibold" : "medium"}
                color={theme.foreground}
                numberOfLines={2}
                iosRenderer="label"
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
                  <Text fontSize={11} fontWeight="semibold" color={theme.muted}>
                    {m(msg({ context: "badge on the default model" })`Default`)}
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
                  <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                    {m(msg({ context: "badge on an older model" })`Legacy`)}
                  </Text>
                </View>
              ) : null}
            </View>
            {props.option.notice ? (
              <Text fontSize={13} color={theme.muted}>
                {props.option.notice}
              </Text>
            ) : null}
          </View>
          {props.selected ? <Icon name="checkmark" size={17} color={theme.icon} /> : null}
        </Pressable>
        <Pressable
          onPress={() => actions?.current.toggleFavorite(props.option)}
          accessibilityTitle={
            props.favorite
              ? m(
                  msg`Remove from favorites: ${{ provider: props.option.providerLabel }}, ${{ model: props.option.label }}`,
                )
              : m(
                  msg`Add to favorites: ${{ provider: props.option.providerLabel }}, ${{ model: props.option.label }}`,
                )
          }
          layout={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}
        >
          <Icon
            name={props.favorite ? "star.fill" : "star"}
            size={18}
            color={props.favorite ? theme.icon : theme.iconSubtle}
          />
        </Pressable>
      </View>
    </View>
  );
}

function NoModelRowView(props: MainRowMap["noModel"]) {
  const theme = useTheme();
  const actions = useContext(ActionsContext);
  return (
    <View layout={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 2 }}>
      <Pressable
        onPress={() => actions?.current.selectNoModel()}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
          minHeight: 48,
        }}
        style={{
          background: props.selected ? theme.groupedCard : theme.screenClear,
          cornerRadius: 12,
          cornerCurve: "continuous",
        }}
      >
        <Text
          fontSize={16}
          fontWeight={props.selected ? "semibold" : "medium"}
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {props.label}
        </Text>
        {props.selected ? <Icon name="checkmark" size={17} color={theme.icon} /> : null}
      </Pressable>
    </View>
  );
}

/** The web picker's "Show more" row: plain muted text in line with the model names. */
function LegacyToggleView(props: MainRowMap["legacyToggle"]) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ActionsContext);
  return (
    <View layout={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 2 }}>
      <Pressable
        onPress={() => actions?.current.toggleLegacy(props.providerKey)}
        layout={{ justifyContent: "center", paddingLeft: 12, paddingRight: 12, minHeight: 44 }}
        style={{ cornerRadius: 12, cornerCurve: "continuous" }}
      >
        <Text fontSize={15} color={theme.secondary} numberOfLines={1} iosRenderer="label">
          {props.expanded
            ? m(msg({ context: "collapses the list of older models" })`Show less`)
            : m(msg({ context: "expands the list of older models" })`Show more`)}
        </Text>
      </Pressable>
    </View>
  );
}

function OptionMenuRow(props: {
  readonly label: string;
  readonly value: string;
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
        minHeight: 48,
        paddingLeft: 16,
        paddingRight: 14,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      <Text fontSize={16} color={theme.foreground} numberOfLines={1} iosRenderer="label">
        {props.label}
      </Text>
      <View layout={{ flexGrow: 1 }} />
      <Text
        fontSize={15}
        color={theme.secondary}
        numberOfLines={1}
        iosRenderer="label"
        ellipsizeMode="tail"
        layout={{ flexShrink: 1 }}
      >
        {props.value}
      </Text>
      <MenuChevron />
      <MenuOverlay
        accessibilityTitle={props.label}
        items={props.items.map((item) => ({ ...item, group: "" }))}
        onSelect={props.onSelect}
      />
    </View>
  );
}

function OptionToggleRow(props: {
  readonly label: string;
  readonly value: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => props.onChange(!props.value)}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 48,
        paddingLeft: 16,
        paddingRight: 14,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <Text
        fontSize={16}
        color={theme.foreground}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flexShrink: 1 }}
      >
        {props.label}
      </Text>
      <View layout={{ flexGrow: 1 }} />
      <Switch
        inRow
        value={props.value}
        trackColor={theme.online}
        accessibilityTitle={props.label}
        onChange={props.onChange}
      />
    </Pressable>
  );
}

function OptionsCardView(props: { readonly state: OptionsState; readonly bottomInset: number }) {
  const theme = useTheme();
  const m = useMessages();
  const actions = useContext(ActionsContext);
  const { state } = props;

  const hairline = themeColorWithAlpha(theme.foreground, theme.appearance === "dark" ? 0.1 : 0.08);
  const runtimeLabel = RUNTIME_MODE_CHOICES.find(
    (choice) => choice.mode === state.runtimeMode,
  )?.label;
  const runtimeTitle = m(msg({ context: "agent permission mode setting" })`Runtime`);

  const rows: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  for (const item of state.descriptors) {
    if (item.type === "select" && item.options.length > 0) {
      const selectedValue = getProviderOptionCurrentValue(item, state.selection) as
        | string
        | undefined;
      const valueLabel =
        item.options.find((option) => option.id === selectedValue)?.label ?? selectedValue ?? "";
      rows.push({
        key: `select:${item.id}`,
        node: (
          <OptionMenuRow
            label={item.label}
            value={valueLabel}
            items={selectableProviderOptionChoices(item).map((option) => ({
              id: option.id,
              title: option.label,
              on: option.id === selectedValue,
            }))}
            onSelect={(id) => actions?.current.setOption(item.id, id)}
          />
        ),
      });
    } else if (item.type === "boolean") {
      const value = getProviderOptionCurrentValue(item, state.selection) === true;
      rows.push({
        key: `bool:${item.id}`,
        node: (
          <OptionToggleRow
            label={item.label}
            value={value}
            onChange={(next) => actions?.current.setOption(item.id, next)}
          />
        ),
      });
    }
  }
  if (state.runtimeMode !== undefined) {
    rows.push({
      key: "runtime",
      node: (
        <OptionMenuRow
          label={runtimeTitle}
          value={runtimeLabel === undefined ? state.runtimeMode : m(runtimeLabel)}
          items={state.runtimeModes.map((choice) => ({
            id: choice.mode,
            title: m(choice.label),
            on: choice.mode === state.runtimeMode,
          }))}
          onSelect={(id) => {
            const choice = state.runtimeModes.find((candidate) => candidate.mode === id);
            if (choice) actions?.current.setRuntimeMode(choice.mode);
          }}
        />
      ),
    });
  }

  return (
    <View
      layout={{
        paddingLeft: 10,
        paddingRight: 10,
        paddingTop: 10,
        paddingBottom: 12 + props.bottomInset,
        gap: 6,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 6 }}>
        <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
          {m(msg("Options"))}
        </Text>
        {state.showModelSubtitle && state.currentModelLabel !== null ? (
          <Text
            fontSize={13}
            color={theme.tertiary}
            numberOfLines={1}
            iosRenderer="label"
            ellipsizeMode="tail"
            layout={{ flexShrink: 1 }}
          >
            {`· ${state.currentModelLabel}`}
          </Text>
        ) : null}
      </View>
      <View
        style={{
          background: theme.groupedCard,
          cornerRadius: 16,
          cornerCurve: "continuous",
        }}
      >
        {rows.map((row, index) => (
          <Fragment key={row.key}>
            {index === 0 ? null : (
              <View layout={{ height: 1, marginLeft: 16 }} style={{ background: hairline }} />
            )}
            {row.node}
          </Fragment>
        ))}
      </View>
    </View>
  );
}

const mainRenderers: ListRenderers<MainRowMap> = {
  header: ({ item }) => <SectionHeaderView {...item.data} />,
  model: ({ item }) => <ModelRowView {...item.data} />,
  legacyToggle: ({ item }) => <LegacyToggleView {...item.data} />,
  noModel: ({ item }) => <NoModelRowView {...item.data} />,
  empty: ({ item }) => <EmptyView message={item.data.message} />,
  options: () => <ListOptionsView />,
};

function ListOptionsView() {
  const state = useContext(OptionsContext);
  return state === null ? null : <OptionsCardView state={state} bottomInset={0} />;
}

function EmptyView(props: { readonly message: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={15} color={theme.secondary} layout={{ padding: 16 }}>
      {props.message}
    </Text>
  );
}

function ModelPickerContent() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  const sheetSize = useViewControllerSize(useRootContext());
  const target = useAtomValue(targetAtom);
  const query = useAtomValue(queryAtom);
  const expandedLegacy = useAtomValue(expandedLegacyAtom);
  const railChoice = useAtomValue(railAtom);
  const threadTarget = isDraftTarget(target) ? null : target;
  const draftTarget = isDraftTarget(target) ? target : null;
  const threadPicks = useThreadPicks(threadTarget);
  const draftEnvironmentConfig = useAtomValue(
    serverEnvironment.configValueAtom(draftTarget?.environmentId ?? null),
  );
  const draftConfig =
    draftTarget?.textGeneration === true && draftEnvironmentConfig !== null
      ? textGenerationConfig(draftEnvironmentConfig)
      : draftEnvironmentConfig;
  const offersProvider = draftTarget?.offersProvider;
  const offeredConfig =
    draftConfig && offersProvider
      ? { ...draftConfig, providers: draftConfig.providers.filter(offersProvider) }
      : draftConfig;
  const draftOptions = draftTarget
    ? buildModelOptions(offeredConfig, draftTarget.selection, draftTarget.projectId)
    : [];
  const draftCurrent = draftTarget
    ? findModelOption(draftConfig, draftOptions, draftTarget.selection)
    : null;
  const config = draftTarget ? draftConfig : threadPicks.config;
  const options = draftTarget ? draftOptions : threadPicks.options;
  const soloSelection = draftTarget ? draftTarget.selection : threadPicks.selection;
  const runtimeMode = draftTarget ? draftTarget.runtimeMode : threadPicks.runtimeMode;
  const { shell, queuedEdit, draftProjectId } = threadPicks;
  const saved = shell ? roomFromThread(shell) : threadPicks.settings.room;
  const [pendingRoom, setPendingRoom] = useState<{ key: string; room: RoomSettings }>();
  const [saving, setSaving] = useState(false);
  const roomKey = JSON.stringify([threadTarget?.environmentId, threadTarget?.threadId, saved]);
  const editing = pendingRoom?.key === roomKey ? pendingRoom.room : undefined;
  const edit = (room: RoomSettings) => setPendingRoom({ key: roomKey, room });
  const [optionKey, setOptionKey] = useState<string>();
  const teams = config?.environment.capabilities.threadTeams === true;
  const optionMember = roomOptionMember(editing ?? saved, optionKey);
  const actions =
    threadTarget &&
    !queuedEdit &&
    (shell
      ? !threadRuntimeIsActive(shell.runtime) &&
        sessionHasScope(
          appAtomRegistry.get(environmentSession.sessionStateAtom(threadTarget.environmentId)),
          AuthOrchestrationOperateScope,
        )
      : draftProjectId !== null)
      ? roomActions({
          saved,
          editing,
          primary: soloSelection,
          teams,
          optionMember,
          selectOptions: setOptionKey,
          turns: config?.environment.capabilities.threadTeamTurns === true,
          edit,
          m,
          apply: async (next) => {
            if (saving) return;
            if (shell) {
              setSaving(true);
              const result = await runAtomCommand(
                appAtomRegistry,
                threadEnvironment.setTeam,
                {
                  environmentId: threadTarget.environmentId,
                  input: { threadId: threadTarget.threadId, ...(next ?? { teamMembers: [] }) },
                },
                { label: "set room", reportFailure: true },
              ).finally(() => setSaving(false));
              if (result._tag === "Failure") return;
            } else {
              const atom = composerSettingsAtom(threadTarget);
              const { room: _previous, ...rest } = appAtomRegistry.get(atom);
              appAtomRegistry.set(atom, next ? { ...rest, room: next } : rest);
            }
            uikit().dismissSheet();
          },
        })
      : [];
  const room = actions.length && teams ? (editing ?? saved) : undefined;
  const selection = room ? (optionMember ?? null) : soloSelection;
  const current = room
    ? findModelOption(config, options, selection)
    : draftTarget
      ? draftCurrent
      : threadPicks.current;

  const favorites = resolveModelPreferences(config?.settings ?? DEFAULT_SERVER_SETTINGS).favorites;
  const providers = config?.providers ?? [];
  // A favorite saved under an alias sits on its catalog row.
  const favoriteKeys = new Set(
    favorites.map(
      (favorite) => `${favorite.provider}:${resolveModelFavoriteSlug(providers, favorite)}`,
    ),
  );
  const groups = groupByProvider(options);
  const validRailChoice =
    railChoice !== null &&
    (railChoice === "favorites" || groups.some((group) => group.providerKey === railChoice))
      ? railChoice
      : null;
  const rail: Rail =
    validRailChoice ??
    (favoriteKeys.size > 0
      ? "favorites"
      : (current?.providerKey ?? groups[0]?.providerKey ?? "favorites"));
  const searching = query.trim().length > 0;
  const inRail = options.filter(
    (option) =>
      searching ||
      (rail === "favorites" ? favoriteKeys.has(option.key) : option.providerKey === rail),
  );
  // As on web, a provider lists its older models last, behind "Show more"; a favorite is never
  // older, the selected model always shows, and search and Favorites stay flat.
  const isOlder = (option: ModelOption) =>
    !searching && option.isLegacy && !favoriteKeys.has(option.key);
  const older = inRail.filter(isOlder);
  const legacyExpanded = expandedLegacy.has(rail);
  const hasFoldedModels = older.some((option) => option.key !== current?.key);
  const filtered = [
    ...inRail.filter((option) => !isOlder(option)),
    ...older.filter((option) => legacyExpanded || option.key === current?.key),
  ];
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
  const runtimeModes = RUNTIME_MODE_CHOICES.filter(
    (choice) =>
      (current?.supportedRuntimeModes === undefined ||
        current.supportedRuntimeModes.includes(choice.mode)) &&
      (managedRuntimeModeDenial(config?.managedPolicy, choice.mode) === undefined ||
        choice.mode === runtimeMode),
  );

  const actionsRef = useRef<PickerActions>({
    selectRail: () => {},
    selectModel: () => {},
    selectNoModel: () => {},
    toggleLegacy: () => {},
    toggleFavorite: () => {},
    setOption: () => {},
    setRuntimeMode: () => {},
  });
  useLayoutEffect(() => {
    const applySelection = (next: ModelSelection) => {
      if (target === null) return;
      if (isDraftTarget(target)) {
        appAtomRegistry.set(targetAtom, { ...target, selection: next });
        target.onSelectModel(next);
      } else {
        rememberModelPick(target.threadId, next);
        selectComposerModel(target, next);
      }
    };
    const restoreOptions = ({ selection: pick, driver, capabilities }: ModelOption) => {
      const { stored } = threadPicks;
      const remembered =
        draftTarget === null
          ? withRememberedModelOptions(readPreferences().modelOptionMemory, pick)
          : pick;
      return normalizeSelectionOptions(
        stored ? withStoredModelOptions(remembered, stored) : remembered,
        driver,
        capabilities,
        selection,
      );
    };
    actionsRef.current = {
      selectRail: (id) => appAtomRegistry.set(railAtom, id),
      selectModel: (key) => {
        const option = options.find((candidate) => candidate.key === key);
        if (!option || target === null) return;
        if (!isDraftTarget(target) && isQueuedRunEditSaving(target)) return;
        if (saving) return;
        if (room) {
          edit(toggleRoomMember(room, restoreOptions(option)));
          return;
        }
        if (key !== current?.key) {
          applySelection(restoreOptions(option));
        }
        uikit().dismissSheet();
      },
      selectNoModel: () => {
        draftTarget?.noModel?.onSelect();
        uikit().dismissSheet();
      },
      toggleLegacy: (providerKey) => {
        const next = new Set(appAtomRegistry.get(expandedLegacyAtom));
        if (!next.delete(providerKey)) next.add(providerKey);
        appAtomRegistry.set(expandedLegacyAtom, next);
      },
      toggleFavorite: (option) => {
        const settings = config?.settings;
        if (target === null || !settings) return;
        void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
          environmentId: target.environmentId,
          input: {
            patch: {
              setModelFavorites: modelFavoriteChanges(
                providers,
                favorites,
                { provider: option.selection.instanceId, model: option.selection.model },
                !favoriteKeys.has(option.key),
              ),
              // A first write claims the list, as apps/mobile's migration does.
              ...(settings.favorites === null ? { migrateModelPreferences: { favorites } } : {}),
            },
          },
        });
      },
      setOption: (id, value) => {
        if (!selection || saving) return;
        const next = withOption(selection, id, value);
        if (room) {
          edit({
            ...room,
            teamMembers: room.teamMembers.map((member) =>
              teamModelKey(member) === teamModelKey(selection) ? next : member,
            ),
          });
        } else applySelection(next);
      },
      setRuntimeMode: (mode) => {
        if (target === null) return;
        if (isDraftTarget(target)) {
          appAtomRegistry.set(targetAtom, { ...target, runtimeMode: mode });
          target.onUpdateRuntimeMode?.(mode);
          return;
        }
        setComposerRuntimeMode(target, mode);
      },
    };
  });

  const [railDataSource] = useState(
    () =>
      new ListDataSource<RailRowMap>({
        isContentEqualByType: {
          rail: (left, right) =>
            left.data.id === right.data.id &&
            left.data.title === right.data.title &&
            left.data.driver === right.data.driver &&
            left.data.iconUrl === right.data.iconUrl &&
            isSameBadge(left.data.badge, right.data.badge) &&
            left.data.selected === right.data.selected,
        },
      }),
  );

  const [mainDataSource] = useState(
    () =>
      new ListDataSource<MainRowMap>({
        isContentEqualByType: {
          header: (left, right) =>
            left.data.title === right.data.title &&
            left.data.driver === right.data.driver &&
            left.data.iconUrl === right.data.iconUrl &&
            left.data.icon === right.data.icon,
          model: (left, right) =>
            left.data.option.key === right.data.option.key &&
            left.data.option.label === right.data.option.label &&
            left.data.option.providerLabel === right.data.option.providerLabel &&
            left.data.option.providerIconUrl === right.data.option.providerIconUrl &&
            isSameBadge(left.data.option.providerBadge, right.data.option.providerBadge) &&
            left.data.option.isDefault === right.data.option.isDefault &&
            left.data.option.isLegacy === right.data.option.isLegacy &&
            left.data.option.notice === right.data.option.notice &&
            left.data.selected === right.data.selected &&
            left.data.favorite === right.data.favorite &&
            left.data.showProvider === right.data.showProvider &&
            left.data.reserveBadge === right.data.reserveBadge,
          legacyToggle: (left, right) =>
            left.data.providerKey === right.data.providerKey &&
            left.data.expanded === right.data.expanded,
          noModel: (left, right) =>
            left.data.label === right.data.label && left.data.selected === right.data.selected,
          empty: (left, right) => left.data.message === right.data.message,
          options: (left, right) => left.data.signature === right.data.signature,
        },
      }),
  );

  const activeGroup =
    rail === "favorites" ? null : (groups.find((group) => group.providerKey === rail) ?? null);
  const showProviderOnRow = searching || rail === "favorites";
  const currentInVisibleRail =
    current !== null && visible.some((option) => option.key === current.key);
  const optionsSignature = [
    current?.key ?? "",
    currentInVisibleRail ? "1" : "0",
    runtimeMode,
    runtimeModes.map((choice) => choice.mode).join(","),
    descriptors
      .map((item) => `${item.id}=${String(getProviderOptionCurrentValue(item, selection) ?? "")}`)
      .join("|"),
  ].join("\0");
  const hasOptions = runtimeMode !== undefined || descriptors.length > 0;
  const pinsOptions =
    hasOptions &&
    !searching &&
    sheetSize.height - insets.top - bottomInset >= PINNED_OPTIONS_MIN_HEIGHT;

  const optionsState: OptionsState = {
    descriptors,
    selection,
    runtimeMode,
    runtimeModes,
    currentModelLabel: current?.shortName ?? selection?.model ?? null,
    showModelSubtitle: Boolean(room) || !currentInVisibleRail,
  };

  const railItems = [
    {
      type: "rail" as const,
      key: "favorites",
      data: {
        id: "favorites" as Rail,
        title: m(msg({ context: "section heading for favorite models" })`Favorites`),
        driver: null,
        iconUrl: null,
        badge: undefined,
        selected: rail === "favorites",
      },
    },
    ...groups.map((group) => ({
      type: "rail" as const,
      key: `provider:${group.providerKey}`,
      data: {
        id: group.providerKey as Rail,
        title: group.providerLabel,
        driver: group.driver as string | null,
        iconUrl: group.providerIconUrl,
        badge: group.providerBadge,
        selected: rail === group.providerKey,
      },
    })),
  ];

  useEffect(() => {
    railDataSource.replaceData(railItems);
  }, [railDataSource, railItems]);

  const mainItems: Array<
    | { readonly type: "header"; readonly key: string; readonly data: MainRowMap["header"] }
    | { readonly type: "model"; readonly key: string; readonly data: MainRowMap["model"] }
    | {
        readonly type: "legacyToggle";
        readonly key: string;
        readonly data: MainRowMap["legacyToggle"];
      }
    | { readonly type: "noModel"; readonly key: string; readonly data: MainRowMap["noModel"] }
    | { readonly type: "empty"; readonly key: string; readonly data: MainRowMap["empty"] }
    | { readonly type: "options"; readonly key: string; readonly data: MainRowMap["options"] }
  > = [];

  if (!searching) {
    if (draftTarget?.noModel !== undefined) {
      const { label, selected } = draftTarget.noModel;
      mainItems.push({ type: "noModel", key: "noModel", data: { label, selected } });
    }
    if (rail === "favorites") {
      mainItems.push({
        type: "header",
        key: "header:favorites",
        data: {
          title: m(msg({ context: "section heading for favorite models" })`Favorites`),
          driver: null,
          iconUrl: null,
          icon: "star.fill",
        },
      });
    } else if (activeGroup !== null) {
      mainItems.push({
        type: "header",
        key: `header:${activeGroup.providerKey}`,
        data: {
          title: activeGroup.providerLabel,
          driver: activeGroup.driver,
          iconUrl: activeGroup.providerIconUrl,
          icon: null,
        },
      });
    }
  }

  if (visible.length === 0 && !hasFoldedModels) {
    mainItems.push({
      type: "empty",
      key: "empty",
      data: {
        message: searching
          ? m(msg("No matching models"))
          : rail === "favorites"
            ? m(msg("No favorite models"))
            : m(msg("No available models")),
      },
    });
  } else {
    const reserveBadge = visible.some((option) => option.providerBadge?.showBadge);
    for (const option of visible) {
      mainItems.push({
        type: "model",
        key: `model:${option.key}`,
        data: {
          option,
          selected: room
            ? room.teamMembers.some((p) => teamModelKey(p) === teamModelKey(option.selection))
            : option.key === current?.key,
          favorite: favoriteKeys.has(option.key),
          showProvider: showProviderOnRow,
          reserveBadge,
        },
      });
    }
    if (hasFoldedModels) {
      mainItems.push({
        type: "legacyToggle",
        key: `legacyToggle:${rail}`,
        data: { providerKey: rail, expanded: legacyExpanded },
      });
    }
  }

  if (hasOptions && !searching && !pinsOptions) {
    mainItems.push({ type: "options", key: "options", data: { signature: optionsSignature } });
  }

  useEffect(() => {
    mainDataSource.replaceData(mainItems);
  }, [mainDataSource, mainItems]);

  if (target === null) return null;

  const dividerColor = themeColorWithAlpha(
    theme.foreground,
    theme.appearance === "dark" ? 0.1 : 0.08,
  );

  // One fade per edge across the whole sheet, in place of UIKit's per-list scroll edge effects:
  // those end at each list's bounds, which shows as a seam at the divider when one list is scrolled.
  const fadeIn = { start: { x: 0.5, y: 0 }, end: { x: 0.5, y: 1 } };

  return (
    <ActionsContext.Provider value={actionsRef}>
      <OptionsContext.Provider value={optionsState}>
        {actions.length ? (
          <View layout={{ paddingLeft: 12, paddingRight: 12 }}>
            <View layout={{ flexDirection: "row", gap: 10, flexWrap: "wrap" }}>
              {actions.map((action) => (
                <Pressable
                  key={action.label}
                  onPress={() => {
                    if (!saving) action.press();
                  }}
                  layout={{ minHeight: 44, justifyContent: "center" }}
                >
                  <Text
                    fontSize={14}
                    fontWeight="medium"
                    color={action.active ? theme.foreground : theme.secondary}
                  >
                    {action.label}
                  </Text>
                </Pressable>
              ))}
            </View>
            {room ? (
              <Text fontSize={12} color={theme.secondary} numberOfLines={2}>
                {roomSummary(room, m)}
              </Text>
            ) : null}
          </View>
        ) : null}
        <View
          layout={{
            flex: 1,
            flexDirection: "row",
            paddingLeft: insets.left,
            paddingRight: insets.right,
          }}
          style={{ background: theme.screen }}
        >
          <View layout={{ width: RAIL_WIDTH }}>
            <List
              dataSource={railDataSource}
              renderers={railRenderers}
              estimatedItemSize={50}
              showsVerticalScrollIndicator={false}
              contentPadding={{ top: 8, bottom: 12, left: 0, right: 0 }}
              layout={{ flex: 1 }}
            />
          </View>
          <View
            layout={{ width: 1, marginTop: insets.top + 8, marginBottom: bottomInset + 8 }}
            style={{ background: dividerColor }}
          />
          {/* The models scroll in their own list; the options sit under it, outside any scroll view. */}
          <View layout={{ flex: 1 }}>
            <View layout={{ flex: 1 }}>
              <List
                dataSource={mainDataSource}
                renderers={mainRenderers}
                estimatedItemSize={50}
                contentPadding={{
                  top: 6,
                  bottom: pinsOptions ? OPTIONS_FADE : 16,
                  left: 0,
                  right: 0,
                }}
                layout={{ flex: 1 }}
              />
              {pinsOptions ? (
                <View
                  isUserInteractionEnabled={false}
                  layout={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: OPTIONS_FADE,
                  }}
                  style={{
                    background: {
                      type: "linear-gradient",
                      colors: [theme.screenClear, theme.screen],
                      ...fadeIn,
                    },
                  }}
                />
              ) : null}
            </View>
            {pinsOptions ? (
              <OptionsCardView state={optionsState} bottomInset={bottomInset} />
            ) : null}
          </View>
          {insets.top > 0 ? (
            <View
              isUserInteractionEnabled={false}
              layout={{ position: "absolute", left: 0, right: 0, top: 0, height: insets.top }}
              style={{
                background: {
                  type: "linear-gradient",
                  colors: [theme.screen, theme.screenClear],
                  locations: [Math.max(0, 1 - SEARCH_FADE / insets.top), 1],
                  ...fadeIn,
                },
              }}
            />
          ) : null}
          {bottomInset > 0 ? (
            <View
              isUserInteractionEnabled={false}
              layout={{ position: "absolute", left: 0, right: 0, bottom: 0, height: bottomInset }}
              style={{
                background: {
                  type: "linear-gradient",
                  colors: [theme.screenClear, theme.screen],
                  locations: [0, 0.8],
                  ...fadeIn,
                },
              }}
            />
          ) : null}
        </View>
      </OptionsContext.Provider>
    </ActionsContext.Provider>
  );
}

let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());
let sheet: ViewController | undefined;

function presentModelSheet(target: PickerTarget): void {
  appAtomRegistry.set(targetAtom, target);
  appAtomRegistry.set(queryAtom, "");
  appAtomRegistry.set(railAtom, null);
  appAtomRegistry.set(expandedLegacyAtom, new Set<string>());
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
    // iOS leads with the search field alone.
    Platform.OS === "android" ? mNow(msg("Model")) : "",
    mNow(msg("Find a model")),
    false,
    (text) => appAtomRegistry.set(queryAtom, text),
    () => appAtomRegistry.set(queryAtom, ""),
  );
}

/** Opens the native model sheet for `ref`. Its React root is created once and reused. */
export function openModelPicker(ref: ThreadRef): void {
  presentModelSheet(ref);
}

/** Opens the native model sheet for an external draft (e.g. a scheduled task). */
export function openModelPickerForDraft(target: Omit<DraftModelPickerTarget, "kind">): void {
  presentModelSheet({ ...target, kind: "draft" });
}
