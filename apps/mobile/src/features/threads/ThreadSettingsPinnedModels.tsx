import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  isReasoningControl,
  type getPromptControlledTraits,
} from "@t3tools/client-runtime/model-traits";
import type {
  ModelSelection,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
} from "@t3tools/contracts";
import type { ModelPin } from "@t3tools/contracts/settings";
import {
  buildProviderOptionSelectionsFromDescriptors,
  createModelSelection,
  getProviderOptionCurrentLabel,
  modelSelectionsEqual,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, TextInput, View } from "react-native";
import { Path, Rect, Svg } from "react-native-svg";

import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useControlTheme } from "../../components/ui/useControlTheme";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
type BooleanDescriptor = Extract<ProviderOptionDescriptor, { type: "boolean" }>;

const NAMED_EFFORT_LEVELS = new Set(["ultracode", "max", "default", "ultra"]);
const OFF_EFFORT_LEVELS = new Set(["off", "none"]);
const MAX_EFFORT_BARS = 7;
const GLYPH_HEIGHT = 14;
const BASELINE_INSET = 2;

export type ResolvedPinnedModel = {
  readonly pin: ModelPin;
  readonly pinKey: string;
  readonly option: ModelOption;
  readonly explicitOptions: ReadonlyArray<ProviderOptionSelection>;
};

function resolveEffortGlyph(descriptor: SelectDescriptor, current: string | null) {
  const special = new Set([...(descriptor.promptInjectedValues ?? []), ...NAMED_EFFORT_LEVELS]);
  const listed = descriptor.options.filter((option) => !special.has(option.id));
  if (listed.length < 2 || listed.length > MAX_EFFORT_BARS || current === null) return null;
  const levels = OFF_EFFORT_LEVELS.has(listed.at(-1)!.id) ? [...listed].reverse() : listed;
  const startsAtOff = OFF_EFFORT_LEVELS.has(levels[0]!.id);
  const count = startsAtOff ? levels.length - 1 : levels.length;
  if (special.has(current)) {
    const label = descriptor.options.find((option) => option.id === current)?.label ?? current;
    return { count, filled: count, special: label, label };
  }
  const index = levels.findIndex((option) => option.id === current);
  if (index < 0) return null;
  return {
    count,
    filled: startsAtOff ? index : index + 1,
    special: null,
    label: levels[index]!.label,
  };
}

function effortBarHeights(count: number, maxBar: number): number[] {
  const step = Math.max(1, Math.round(maxBar / 2 / Math.max(count - 1, 1)));
  return Array.from({ length: count }, (_, index) => maxBar - (count - 1 - index) * step);
}

function EffortGlyph(props: {
  readonly count: number;
  readonly filled: number;
  readonly color: string;
}) {
  const step = 4;
  const width = step * props.count - 2;
  const maxBar = GLYPH_HEIGHT - BASELINE_INSET;
  return (
    <Svg width={width} height={GLYPH_HEIGHT} viewBox={`0 0 ${width} ${GLYPH_HEIGHT}`}>
      {effortBarHeights(props.count, maxBar).map((barHeight, index) => {
        const x = index * step;
        return (
          <Rect
            key={x}
            x={x}
            y={maxBar - barHeight}
            width={2}
            height={barHeight}
            rx={0.5}
            fill={props.color}
            opacity={index < props.filled ? 1 : 0.35}
          />
        );
      })}
    </Svg>
  );
}

const ZAP_PATH =
  "M13 2 4.09 12.69A1 1 0 0 0 4.86 14.3H11l-1 7.7 8.91-10.69a1 1 0 0 0-.77-1.61H12L13 2Z";

function FastBolt(props: {
  readonly ultra: boolean;
  readonly color: string;
  readonly cutoutColor: string;
}) {
  if (!props.ultra) {
    return (
      <Svg width={12} height={12} viewBox="0 0 24 24" fill="none">
        <Path
          d={ZAP_PATH}
          fill={props.color}
          stroke={props.color}
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </Svg>
    );
  }
  return (
    <Svg width={15} height={12} viewBox="0 0 30 24" fill="none">
      <Path
        d={ZAP_PATH}
        transform="translate(5, 0)"
        fill="none"
        stroke={props.color}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d={ZAP_PATH}
        fill={props.color}
        stroke={props.cutoutColor}
        strokeWidth={3.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d={ZAP_PATH}
        fill={props.color}
        stroke={props.color}
        strokeWidth={1.25}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function ContextWindowGlyph(props: { readonly color: string }) {
  return (
    <Svg width={12} height={12} viewBox="0 0 24 24" fill="none">
      <Path
        d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"
        stroke={props.color}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="m2 12 8.58 3.91a2 2 0 0 0 1.66 0L21 12"
        stroke={props.color}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="m2 17 8.58 3.91a2 2 0 0 0 1.66 0L21 17"
        stroke={props.color}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

type PinnedModelTraitsDescription = {
  readonly detail: string | null;
  readonly glyph: { readonly count: number; readonly filled: number } | null;
  readonly reasoningIcon: "workflow" | "brain" | "gauge" | null;
  readonly fast: "none" | "fast" | "ultrafast";
  readonly ultracode: boolean;
  readonly contextWindow: boolean;
};

function describePinnedModelTraits(
  input: {
    readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
    readonly modelSelection: ModelSelection | null;
    readonly reportedModelSelection?: ModelSelection | null | undefined;
    readonly promptTraits?: ReturnType<typeof getPromptControlledTraits> | undefined;
  },
  resolve: MessageResolver,
): PinnedModelTraitsDescription {
  const { descriptors, modelSelection, reportedModelSelection, promptTraits } = input;
  if (descriptors.length === 0) {
    return {
      detail: null,
      glyph: null,
      reasoningIcon: null,
      fast: "none",
      ultracode: false,
      contextWindow: false,
    };
  }
  const selectDescriptors = descriptors.filter(
    (descriptor): descriptor is SelectDescriptor => descriptor.type === "select",
  );
  const booleanDescriptors = descriptors.filter(
    (descriptor): descriptor is BooleanDescriptor => descriptor.type === "boolean",
  );
  const primarySelect =
    promptTraits?.primarySelectDescriptor ??
    selectDescriptors.find((descriptor) => isReasoningControl(descriptor)) ??
    selectDescriptors.find(
      (descriptor) => descriptor.id !== "serviceTier" && descriptor.id !== "contextWindow",
    ) ??
    null;
  const ultrathinkPromptControlled = promptTraits?.ultrathinkPromptControlled === true;
  const display = buildTraitsTriggerDisplay(
    {
      descriptors,
      primarySelectDescriptorId: primarySelect?.id ?? null,
      ultrathinkPromptControlled,
      modelSelection,
      reportedModelSelection,
    },
    resolve,
  );
  const reasoning =
    [
      ...selectDescriptors.filter((descriptor) => descriptor.id !== "serviceTier"),
      ...booleanDescriptors.filter(
        (descriptor) => descriptor.id !== "fastMode" && descriptor.id !== "ultracode",
      ),
    ].find((descriptor) => isReasoningControl(descriptor)) ?? null;
  const ultrathink = ultrathinkPromptControlled && reasoning === primarySelect;
  const resolvedGlyph =
    reasoning?.type === "select"
      ? resolveEffortGlyph(
          reasoning,
          ultrathink
            ? "ultrathink"
            : getDescriptorStringValue(reasoning, modelSelection, reportedModelSelection),
        )
      : null;

  let glyph: { readonly count: number; readonly filled: number } | null = null;
  let reasoningIcon: "workflow" | "brain" | "gauge" | null = null;
  if (resolvedGlyph && !resolvedGlyph.special) {
    if (resolvedGlyph.filled > 0) {
      glyph = { count: resolvedGlyph.count, filled: resolvedGlyph.filled };
    }
  } else if (resolvedGlyph?.special === "Ultracode") {
    reasoningIcon = "workflow";
  } else if (resolvedGlyph?.special || ultrathink) {
    reasoningIcon = "brain";
  } else if (reasoning?.type === "boolean") {
    if (reasoning.currentValue === true) {
      reasoningIcon = "brain";
    }
  } else if (
    reasoning?.type === "select" &&
    getProviderOptionCurrentLabel(reasoning, modelSelection, reportedModelSelection)
  ) {
    reasoningIcon = "gauge";
  }

  const fast =
    display.speedLabel === "Ultrafast"
      ? "ultrafast"
      : display.speedLabel === "Fast"
        ? "fast"
        : "none";
  const contextWindowDescriptor =
    selectDescriptors.find((descriptor) => descriptor.id === "contextWindow") ?? null;
  const contextWindow = Boolean(
    contextWindowDescriptor &&
    getProviderOptionCurrentLabel(contextWindowDescriptor, modelSelection, reportedModelSelection),
  );

  return {
    detail: display.label || null,
    glyph,
    reasoningIcon,
    fast,
    ultracode: display.ultracode,
    contextWindow,
  };
}

function PinnedModelTraitsSuffix(props: {
  readonly traits: PinnedModelTraitsDescription;
  readonly surfaceColor: string;
}) {
  const { colors } = useControlTheme();
  const iconColor = colors["--color-foreground-muted"];
  const { glyph, reasoningIcon, fast, ultracode, contextWindow } = props.traits;
  if (!glyph && !reasoningIcon && fast === "none" && !ultracode && !contextWindow) {
    return null;
  }

  return (
    <View className="shrink-0 flex-row items-center gap-1">
      {glyph ? (
        <EffortGlyph count={glyph.count} filled={glyph.filled} color={iconColor} />
      ) : reasoningIcon === "workflow" ? (
        <SymbolView
          name="flowchart"
          size={12}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      ) : reasoningIcon === "brain" ? (
        <SymbolView
          name="brain"
          size={12}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      ) : reasoningIcon === "gauge" ? (
        <SymbolView
          name="slider.horizontal.3"
          size={12}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      ) : null}
      {fast !== "none" ? (
        <FastBolt ultra={fast === "ultrafast"} color={iconColor} cutoutColor={props.surfaceColor} />
      ) : null}
      {ultracode ? (
        <SymbolView
          name="flowchart"
          size={12}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      ) : null}
      {contextWindow ? <ContextWindowGlyph color={iconColor} /> : null}
    </View>
  );
}

function PinProviderGlyph(props: {
  readonly option: ModelOption;
  readonly surfaceClassName: string;
  readonly monochromeColor?: string;
}) {
  const badge = props.option.providerBadge;
  if (badge?.showBadge) {
    return (
      <ProviderInstanceIcon
        iconUrl={props.option.providerIconUrl}
        provider={props.option.providerDriver}
        displayName={badge.displayName}
        accentColor={badge.accentColor}
        showBadge
        surfaceClassName={props.surfaceClassName}
        monochromeColor={props.monochromeColor}
        size={15}
      />
    );
  }
  return (
    <ProviderIcon
      iconUrl={props.option.providerIconUrl}
      provider={props.option.providerDriver}
      size={15}
      monochromeColor={props.monochromeColor}
    />
  );
}

export function buildEffectivePinOptions(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<ProviderOptionSelection> {
  if (descriptors.length > 0) {
    return buildProviderOptionSelectionsFromDescriptors(descriptors) ?? [];
  }
  return selections && selections.length > 0 ? [...selections] : [];
}

export function resolveVisiblePinnedModels(
  pins: ReadonlyArray<ModelPin>,
  providerGroups: ReadonlyArray<ProviderGroup>,
): ReadonlyArray<ResolvedPinnedModel> {
  if (pins.length === 0) return [];
  const optionsByKey = new Map<string, ModelOption>();
  for (const group of providerGroups) {
    for (const option of group.models) {
      if (!optionsByKey.has(option.key)) {
        optionsByKey.set(option.key, option);
      }
    }
  }
  return pins.flatMap((pin, index) => {
    const option = optionsByKey.get(`${pin.provider}:${pin.model}`);
    if (!option) return [];
    const pinSelections = option.capabilities
      ? withImplicitFastModeDefault(option.capabilities, pin.options)
      : pin.options;
    const descriptors = resolveProviderOptionDescriptors({
      capabilities: option.capabilities,
      selections: pinSelections,
    });
    const explicitOptions = buildEffectivePinOptions(descriptors, pinSelections);
    const pinKey =
      pin.id ?? `${pin.provider}:${pin.model}:${JSON.stringify(pin.options ?? [])}:${index}`;
    return [{ pin, pinKey, option, explicitOptions }];
  });
}

// Alert.prompt cannot preselect its text, so iOS renders its own prompt.
function PinRenamePrompt(props: {
  readonly title: string;
  readonly icon: ReactNode;
  readonly summary: string;
  readonly initialValue: string;
  readonly placeholder: string;
  readonly cancelText: string;
  readonly confirmText: string;
  readonly onCancel: () => void;
  readonly onConfirm: (value: string) => void;
}) {
  const { colors } = useControlTheme();
  const [value, setValue] = useState(props.initialValue);
  // selectTextOnFocus is ignored when the field autofocuses, so the whole name is selected until the user edits.
  const [selection, setSelection] = useState<{ start: number; end: number } | undefined>({
    start: 0,
    end: props.initialValue.length,
  });
  return (
    <Modal transparent animationType="fade" onRequestClose={props.onCancel}>
      <KeyboardAvoidingView behavior="padding" className="flex-1">
        <View className="flex-1 items-center justify-center bg-black/50 px-8">
          <View className="w-full max-w-[340px] gap-3 rounded-3xl border border-border bg-sheet-solid p-5">
            <Text className="text-center text-base font-t3-bold text-foreground">
              {props.title}
            </Text>
            <View className="flex-row flex-wrap items-center justify-center gap-x-1.5 gap-y-1">
              {props.icon}
              <Text className="shrink text-center text-sm text-foreground-muted">
                {props.summary}
              </Text>
            </View>
            <TextInput
              autoFocus
              value={value}
              selection={selection}
              onSelectionChange={(event) => {
                const { start, end } = event.nativeEvent.selection;
                if (start !== 0 || end !== props.initialValue.length) setSelection(undefined);
              }}
              onChangeText={(next) => {
                setSelection(undefined);
                setValue(next);
              }}
              placeholder={props.placeholder}
              placeholderTextColor={colors["--color-foreground-muted"]}
              returnKeyType="done"
              onSubmitEditing={() => props.onConfirm(value)}
              className="min-h-[44px] rounded-full bg-secondary px-4 text-center text-base text-foreground"
            />
            <View className="flex-row gap-3">
              <Pressable
                accessibilityRole="button"
                onPress={props.onCancel}
                className="min-h-[44px] flex-1 items-center justify-center rounded-full bg-secondary active:bg-subtle"
              >
                <Text className="text-base font-t3-medium text-foreground">{props.cancelText}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => props.onConfirm(value)}
                className="min-h-[44px] flex-1 items-center justify-center rounded-full bg-secondary active:bg-subtle"
              >
                <Text className="text-base font-t3-bold text-foreground">{props.confirmText}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function PinnedModelChip(props: {
  readonly item: ResolvedPinnedModel;
  readonly isActive: boolean;
  readonly canEditPins: boolean;
  readonly onSelect: () => void;
  readonly onRename: (label: string | null) => void;
  readonly onUnpin: () => void;
}) {
  const gt = useGT();
  const resolveMessages = useMessages();
  const { colors } = useControlTheme();
  const { pin, option, explicitOptions } = props.item;
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: option.capabilities,
    selections: explicitOptions,
  });
  const pinSelection = createModelSelection(pin.provider, pin.model, explicitOptions);
  const traits = describePinnedModelTraits(
    { descriptors, modelSelection: pinSelection },
    resolveMessages,
  );
  const defaultTitle = option.shortName ?? option.label;
  const title = pin.label ?? defaultTitle;
  const isDisabled = option.isUnavailable === true || option.isHidden === true;
  const surfaceClassName = props.isActive ? "border-secondary" : "border-grouped-card";
  const surfaceColor = props.isActive
    ? colors["--color-secondary"]
    : colors["--color-grouped-card"];
  const [renaming, setRenaming] = useState(false);
  const renameMessage = [
    `${gt`Provider`}: ${option.providerLabel}`,
    `${gt`Model`}: ${option.label}`,
    ...descriptors.flatMap((descriptor) => {
      const label = getProviderOptionCurrentLabel(descriptor, pinSelection);
      if (label === undefined) return [];
      const value =
        descriptor.type === "boolean"
          ? descriptor.currentValue === true
            ? gt`On`
            : gt`Off`
          : label;
      return [`${descriptor.label}: ${value}`];
    }),
  ].join("\n");
  const renameSummary = [
    option.label,
    ...descriptors.flatMap((descriptor) => {
      const label = getProviderOptionCurrentLabel(descriptor, pinSelection);
      if (label === undefined) return [];
      return [
        descriptor.type === "boolean"
          ? `${descriptor.label}: ${descriptor.currentValue === true ? gt`On` : gt`Off`}`
          : label,
      ];
    }),
  ].join(" · ");
  const renameTitle = gt`Rename pinned model`;
  const renameConfirmText = gt({ context: "verb, button" })`Save`;
  const commitRename = (nextValue: string) => {
    const trimmed = nextValue.trim();
    const nextLabel = trimmed.length === 0 || trimmed === defaultTitle ? null : trimmed;
    if ((nextLabel ?? undefined) === pin.label) return;
    props.onRename(nextLabel);
  };
  const accessibilityLabel = [gt`Select pinned model`, title, !pin.label ? traits.detail : null]
    .filter(Boolean)
    .join(", ");

  const chip = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: props.isActive, disabled: isDisabled }}
      disabled={isDisabled}
      onPress={props.onSelect}
      className={cn(
        "min-h-[44px] max-w-full flex-row items-center gap-1.5 rounded-xl border px-3 py-2 active:bg-subtle",
        props.isActive ? "border-primary bg-secondary" : "border-border bg-grouped-card",
        isDisabled && "opacity-45",
      )}
    >
      <View className="shrink-0">
        <PinProviderGlyph option={option} surfaceClassName={surfaceClassName} />
      </View>
      <Text className="shrink text-sm font-t3-medium text-foreground" numberOfLines={1}>
        {title}
      </Text>
      {!pin.label ? <PinnedModelTraitsSuffix traits={traits} surfaceColor={surfaceColor} /> : null}
    </Pressable>
  );

  if (!props.canEditPins) {
    return chip;
  }

  return (
    <>
      <Menu
        shouldOpenOnLongPress
        title={title}
        actions={[
          {
            id: "rename",
            title: gt`Rename`,
            image: "pencil",
          },
          {
            id: "unpin",
            title: gt`Unpin`,
            image: "pin.slash",
            attributes: { destructive: true },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "rename") {
            if (Platform.OS === "ios") {
              setRenaming(true);
              return;
            }
            Dialog.prompt({
              title: renameTitle,
              message: renameMessage,
              initialValue: pin.label ?? defaultTitle,
              placeholder: defaultTitle,
              confirmText: renameConfirmText,
              onConfirm: commitRename,
            });
          } else if (nativeEvent.event === "unpin") {
            props.onUnpin();
          }
        }}
      >
        {chip}
      </Menu>
      {renaming ? (
        <PinRenamePrompt
          title={renameTitle}
          icon={<PinProviderGlyph option={option} surfaceClassName="border-sheet" />}
          summary={renameSummary}
          initialValue={pin.label ?? defaultTitle}
          placeholder={defaultTitle}
          cancelText={gt`Cancel`}
          confirmText={renameConfirmText}
          onCancel={() => setRenaming(false)}
          onConfirm={(value) => {
            setRenaming(false);
            commitRename(value);
          }}
        />
      ) : null}
    </>
  );
}

function CurrentModelPinButton(props: {
  readonly option: ModelOption;
  readonly modelSelection: ModelSelection;
  readonly reportedModelSelection: ModelSelection | null;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly promptTraits: ReturnType<typeof getPromptControlledTraits>;
  readonly disabled: boolean;
  readonly onPin: () => void;
}) {
  const gt = useGT();
  const resolveMessages = useMessages();
  const { colors } = useControlTheme();
  const traits = describePinnedModelTraits(
    {
      descriptors: props.descriptors,
      modelSelection: props.modelSelection,
      reportedModelSelection: props.reportedModelSelection,
      promptTraits: props.promptTraits,
    },
    resolveMessages,
  );
  const title = props.option.shortName ?? props.option.label;
  const pinLabel = [gt`Pin current model`, title, traits.detail].filter(Boolean).join(", ");

  return (
    <View
      className={cn(
        "min-h-[44px] max-w-full flex-row items-center overflow-hidden rounded-xl",
        props.disabled && "opacity-45",
      )}
    >
      <View className="relative min-h-[44px] shrink flex-row items-center gap-1.5 overflow-hidden rounded-l-xl bg-transparent py-2 pl-[13px] pr-3">
        <View className="shrink-0">
          <PinProviderGlyph
            option={props.option}
            surfaceClassName="border-sheet"
            monochromeColor={colors["--color-foreground-muted"]}
          />
        </View>
        <Text className="shrink text-sm font-t3-medium text-foreground-muted" numberOfLines={1}>
          {title}
        </Text>
        <PinnedModelTraitsSuffix traits={traits} surfaceColor={colors["--color-sheet-solid"]} />
        <View pointerEvents="none" className="absolute inset-0">
          <Svg width="100%" height="100%">
            <Rect
              x={0}
              y={0}
              width="120%"
              height="100%"
              rx={12}
              fill="none"
              stroke={colors["--color-foreground-muted"]}
              strokeOpacity={0.32}
              strokeWidth={3}
              strokeDasharray="4 3"
            />
          </Svg>
        </View>
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={pinLabel}
        accessibilityState={{ disabled: props.disabled }}
        disabled={props.disabled}
        onPress={props.onPin}
        className="relative min-h-[44px] min-w-[44px] shrink-0 items-center justify-center overflow-hidden rounded-r-xl bg-grouped-card active:bg-subtle"
      >
        <SymbolView name="pin" size={15} tintColorClassName="accent-icon" type="monochrome" />
        <View
          pointerEvents="none"
          className="absolute inset-y-0 -left-[2px] right-0 rounded-r-xl border border-border"
        />
      </Pressable>
    </View>
  );
}

export function ThreadSettingsPinnedModelsSection(props: {
  readonly resolvedPins: ReadonlyArray<ResolvedPinnedModel>;
  readonly displayedModel: ModelOption | null;
  readonly displayedModelSelection: ModelSelection | null;
  readonly reportedModelSelection: ModelSelection | null;
  readonly displayedDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly promptTraits: ReturnType<typeof getPromptControlledTraits>;
  readonly canEditPins: boolean;
  readonly onSelectPin: (item: ResolvedPinnedModel) => void;
  readonly onPinCurrentModel: () => void;
  readonly onRenamePin: (pin: ModelPin, label: string | null) => void;
  readonly onUnpin: (pin: ModelPin) => void;
}) {
  const activeExplicitOptions = props.displayedModelSelection
    ? buildEffectivePinOptions(props.displayedDescriptors, props.displayedModelSelection.options)
    : [];
  const activeSelection = props.displayedModelSelection
    ? createModelSelection(
        props.displayedModelSelection.instanceId,
        props.displayedModelSelection.model,
        activeExplicitOptions,
      )
    : null;
  const canPinCurrent =
    props.canEditPins &&
    props.displayedModel !== null &&
    props.displayedModelSelection !== null &&
    props.displayedModel.isUnavailable !== true &&
    props.displayedModel.isHidden !== true;
  const resolvedItemsWithActive = props.resolvedPins.map((item) => ({
    item,
    isActive:
      activeSelection !== null &&
      modelSelectionsEqual(
        activeSelection,
        createModelSelection(item.pin.provider, item.pin.model, item.explicitOptions),
      ),
  }));
  const isCurrentSelectionPinned = resolvedItemsWithActive.some((entry) => entry.isActive);

  return (
    <View className="mx-4 mb-2 mt-1 flex-row flex-wrap items-center gap-2">
      {resolvedItemsWithActive.map(({ item, isActive }) => (
        <PinnedModelChip
          key={item.pinKey}
          item={item}
          isActive={isActive}
          canEditPins={props.canEditPins}
          onSelect={() => props.onSelectPin(item)}
          onRename={(nextLabel) => props.onRenamePin(item.pin, nextLabel)}
          onUnpin={() => props.onUnpin(item.pin)}
        />
      ))}
      {props.displayedModel && props.displayedModelSelection && !isCurrentSelectionPinned ? (
        <CurrentModelPinButton
          option={props.displayedModel}
          modelSelection={props.displayedModelSelection}
          reportedModelSelection={props.reportedModelSelection}
          descriptors={props.displayedDescriptors}
          promptTraits={props.promptTraits}
          disabled={!canPinCurrent}
          onPin={props.onPinCurrentModel}
        />
      ) : null}
    </View>
  );
}
