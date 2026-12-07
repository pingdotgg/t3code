// Halo's additions to ThreadComposer: the model preset rail, the runtime shortcut, the
// viewport-aware editor, and upload retry. ThreadComposer.tsx keeps only thin hook-ups so the
// daily upstream sync merges cleanly.
import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ServerConfig as T3ServerConfig,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import { Platform, Pressable, View, type ViewInstance } from "react-native";
import Animated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

import type { ComposerEditorHandle } from "../../components/ComposerEditor";
import {
  ComposerSurface,
  EXPANDED_COMPOSER_MIN_VIEWPORT_HEIGHT,
} from "../../components/ComposerSurface";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { composerAttachmentUploadKey } from "../../lib/composerAttachmentUploadQueue";
import type { DraftComposerFileAttachment } from "../../lib/composerImages";
import { MOBILE_MOTION } from "../../lib/designTokens";
import type { RemoteClientConnectionState } from "../../lib/connection";
import { buildModelOptions, serverConfigForCwd, type ModelOption } from "../../lib/modelOptions";
import {
  describeModelPresetEffort,
  presetSelectionKey,
  resolveModelPreset,
} from "../../lib/modelPresets";
import {
  composerAttachmentUploadsAtom,
  retryComposerAttachmentUpload,
} from "../../state/composer-attachment-uploads";
import { mobilePreferencesAtom } from "../../state/preferences";
import { readEnvironmentScopeDenied } from "../../state/session";
import { selectThreadModel } from "../../state/thread-model-selection";
import { dispatchHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { useComposerPopoverHost } from "./ComposerPopoverHost";
import { resolveComposerEditorLineLimit } from "./composerEditorLineLimit.halo";
import {
  ModelPresetRail,
  resolveAndroidPresetRailBounds,
  type ModelPresetChoice,
  type ModelPresetRailHandle,
} from "./ModelPresetRail";
import {
  modelFamilyAccent,
  modelSupportsPresetRuntime,
  suggestedModelPresets,
} from "./model-preset-switcher";
import { RUNTIME_MODE_CHOICES } from "./thread-settings-options";
import { useInterruptedComposerFocus } from "./use-interrupted-composer-focus";

export interface HaloThreadComposerProps {
  readonly viewportHeight: number;
  readonly onSelectDraftModelPreset?: (selection: ModelSelection) => void;
  readonly modelSwitcherOpen: boolean;
  readonly registerModelPresetRailActions: (actions: ModelPresetRailHandle | null) => void;
  readonly onConfirmModelSwitcher: () => void;
  readonly onModelSwitcherOpenChange: (open: boolean) => void;
}

/** Sizes the editor to the viewport and keeps focus through iOS interruptions. */
export function useHaloComposerEditorFocus(input: {
  readonly draftKey: string;
  readonly viewportHeight: number;
  readonly lineHeight: number;
  readonly isFocused: boolean;
  readonly hasQueuedAttachments: boolean;
  readonly hasDraftAttachments: boolean;
  readonly hidden: boolean;
  readonly editorRef: RefObject<ComposerEditorHandle | null>;
  readonly onBlur: () => void;
}) {
  const [animatedDraftKey, setAnimatedDraftKey] = useState<string | null>(null);
  const interruptedFocus = useInterruptedComposerFocus({
    editorRef: input.editorRef,
    draftKey: input.draftKey,
    hidden: input.hidden,
    onBlur: input.onBlur,
  });
  const hasRoomForExpandedEditor = input.viewportHeight >= EXPANDED_COMPOSER_MIN_VIEWPORT_HEIGHT;
  const attachmentViewportReserve =
    (input.hasQueuedAttachments ? 48 : 0) + (input.hasDraftAttachments ? 82 : 0);
  const focusedLineLimit = hasRoomForExpandedEditor
    ? Math.max(
        4,
        Math.min(
          8,
          Math.floor((input.viewportHeight - 120 - attachmentViewportReserve) / input.lineHeight),
        ),
      )
    : Math.max(
        2,
        Math.min(
          4,
          Math.floor((input.viewportHeight - 80 - attachmentViewportReserve) / input.lineHeight),
        ),
      );
  return {
    // Animate focus/blur and typing on the active draft; a thread switch or restored draft lands in place.
    animate: Platform.OS === "ios" && animatedDraftKey === input.draftKey,
    compactEditorOptions: {
      // Open or closed, the composer keeps one shape: editor above, model and controls below.
      keepExpanded: hasRoomForExpandedEditor,
      lineLimit: resolveComposerEditorLineLimit(input.isFocused, focusedLineLimit),
      collapsed: !input.isFocused,
    },
    onFocus: () => {
      interruptedFocus.onFocus();
      setAnimatedDraftKey(input.draftKey);
    },
    onBlur: interruptedFocus.onBlur,
  };
}

/** Shows a send block only when it explains why the current draft cannot go out. */
export function visibleComposerSendBlockedReason(input: {
  readonly sendBlockedReason: string | null;
  readonly attachmentBlockReason: string | null;
  readonly pendingPastedTextAttachmentCount: number;
  readonly hasContent: boolean;
  readonly savingQueuedEdit: boolean;
}) {
  return input.sendBlockedReason !== null &&
    (input.attachmentBlockReason !== null ||
      input.pendingPastedTextAttachmentCount > 0 ||
      input.hasContent ||
      input.savingQueuedEdit)
    ? input.sendBlockedReason
    : null;
}

export function ComposerRetryFailedUploads(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<{ readonly id: string }>;
}) {
  const gt = useGT();
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const failedAttachmentIds = props.attachments
    .filter(
      (attachment) =>
        uploadStates[composerAttachmentUploadKey(props.environmentId, attachment.id)]?.status ===
        "failed",
    )
    .map((attachment) => attachment.id);
  if (failedAttachmentIds.length === 0) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Retry upload`}
      hitSlop={8}
      onPress={() => {
        for (const id of failedAttachmentIds) {
          retryComposerAttachmentUpload(props.environmentId, id);
        }
      }}
      className="min-h-7 shrink-0 items-center justify-center rounded-full bg-subtle px-2.5 active:opacity-70"
    >
      <Text className="text-xs font-t3-semibold text-foreground">{gt`Retry`}</Text>
    </Pressable>
  );
}

export function draftFileDocument(file: DraftComposerFileAttachment) {
  return {
    attachmentId: file.id,
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
  };
}

export function ComposerRuntimeButton(props: {
  readonly runtimeMode: EnvironmentThreadShell["runtimeMode"];
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const runtimeChoice = RUNTIME_MODE_CHOICES.find((choice) => choice.mode === props.runtimeMode);
  const runtimeLabel = gt({ context: "agent permission mode setting" })`Runtime`;
  return (
    <Pressable
      accessibilityLabel={
        runtimeChoice ? `${runtimeLabel}, ${messages(runtimeChoice.label)}` : runtimeLabel
      }
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:bg-subtle"
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <SymbolView
        name="exclamationmark.shield"
        size={19}
        tintColorClassName={
          props.runtimeMode === "full-access" ? "accent-warning-foreground" : "accent-icon"
        }
        type="monochrome"
      />
    </Pressable>
  );
}

function underPresetRailProps(railVisible: boolean) {
  return {
    pointerEvents: railVisible ? ("none" as const) : ("auto" as const),
    accessibilityElementsHidden: railVisible,
    importantForAccessibility: railVisible ? ("no-hide-descendants" as const) : ("auto" as const),
  };
}

/** Hides content under the open preset rail from touch and screen readers. */
export function UnderPresetRail(props: {
  readonly railVisible: boolean;
  readonly children: ReactNode;
}) {
  return <View {...underPresetRailProps(props.railVisible)}>{props.children}</View>;
}

/** The composer pill, faded out under the open preset rail. */
export function PresetRailComposerSurface(
  props: ComponentProps<typeof ComposerSurface> & { readonly railVisible: boolean },
) {
  const { railVisible, style, ...surfaceProps } = props;
  const dimTiming = { duration: MOBILE_MOTION.enter, reduceMotion: ReduceMotion.System };
  const dimStyle = useAnimatedStyle(() => ({
    opacity: withTiming(railVisible ? 0 : 1, dimTiming),
    transform: [{ scale: withTiming(railVisible ? 0.96 : 1, dimTiming) }],
  }));
  return (
    <Animated.View style={dimStyle}>
      <ComposerSurface
        {...surfaceProps}
        accessibilityHidden={railVisible}
        // Halo's pill keeps its continuous curve whatever upstream sets at the call site.
        style={{ ...style, borderCurve: "continuous" }}
      />
    </Animated.View>
  );
}

function DimmedDraftControls(props: {
  readonly railVisible: boolean;
  readonly children: ReactNode;
}) {
  const railVisible = props.railVisible;
  const dimTiming = { duration: MOBILE_MOTION.enter, reduceMotion: ReduceMotion.System };
  const dimStyle = useAnimatedStyle(() => ({
    opacity: withTiming(railVisible ? 0.25 : 1, dimTiming),
  }));
  return (
    <Animated.View {...underPresetRailProps(railVisible)} style={dimStyle}>
      {props.children}
    </Animated.View>
  );
}

function AndroidModelPresetRailPortal(props: { readonly children: ReactNode }) {
  const host = useComposerPopoverHost();
  const anchorRef = useRef<ViewInstance>(null);
  const [frame, setFrame] = useState<{
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const setHostContent = host?.setContent;

  const measure = () => {
    const hostView = host?.hostRef.current;
    if (!hostView) return;
    anchorRef.current?.measureLayout(hostView, (x, y, width, height) => {
      setFrame((current) =>
        current?.x === x && current.y === y && current.width === width && current.height === height
          ? current
          : { x, y, width, height },
      );
    });
  };
  const measureAnchor = useEffectEvent(measure);

  const hostLayoutVersion = host?.layoutVersion;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measures the composer anchor when the popover host resizes
  useEffect(() => {
    if (hostLayoutVersion === undefined) return;
    measureAnchor();
  }, [hostLayoutVersion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- portals the preset rail into the full-height host so Android does not clip touches above a collapsed composer
  useEffect(() => {
    measureAnchor();
    setHostContent?.(
      frame === null ? null : (
        <View
          pointerEvents="box-none"
          className="absolute top-0 z-20 justify-end"
          style={resolveAndroidPresetRailBounds(frame)}
        >
          {props.children}
        </View>
      ),
    );
  }, [frame, props.children, setHostContent]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the portaled preset rail when the switcher closes
  useEffect(
    () => () => {
      setHostContent?.(null);
    },
    [setHostContent],
  );

  if (host === null) {
    return (
      <View pointerEvents="box-none" className="absolute inset-x-0 bottom-0 z-20">
        {props.children}
      </View>
    );
  }

  return (
    <View
      ref={anchorRef}
      collapsable={false}
      pointerEvents="none"
      className="absolute inset-0"
      onLayout={measure}
    />
  );
}

/** The model preset rail that replaces the composer while the model switcher is open. */
export function useModelPresetRail(
  props: HaloThreadComposerProps & {
    readonly isDraft?: boolean;
    readonly environmentId: EnvironmentId;
    readonly selectedThread: EnvironmentThreadShell;
    readonly reportedModelSelection?: ModelSelection | null;
    readonly hidden: boolean;
    readonly connectionState: RemoteClientConnectionState;
    readonly serverConfig: T3ServerConfig | null;
    readonly projectCwd: string | null;
    readonly canOperateThread: boolean;
    readonly redirectsApproval: boolean;
    readonly draftControls?: ReactNode;
  },
  composer: {
    readonly draftKey: string;
    readonly lockedProviderInstanceId: ModelSelection["instanceId"] | undefined;
    readonly modelOptions: ReadonlyArray<ModelOption>;
    readonly currentModelOption: ModelOption | null;
    readonly selectedProviderStatus: T3ServerConfig["providers"][number] | null;
    readonly operateDenied: boolean;
    readonly isSubmissionLocked: boolean;
    readonly openSettings: () => void;
  },
) {
  const gt = useGT();
  const currentModelSelection = props.selectedThread.modelSelection;
  const { currentModelOption, selectedProviderStatus, modelOptions, openSettings } = composer;
  const composerServerConfig = serverConfigForCwd(props.serverConfig, props.projectCwd);
  const modelPreferences = useAtomValue(mobilePreferencesAtom);
  const savedPresets = AsyncResult.isSuccess(modelPreferences)
    ? modelPreferences.value.modelPresets?.filter(
        (preset) => preset.environmentId === props.environmentId,
      )
    : undefined;
  const showPresetRail = props.modelSwitcherOpen && !props.hidden;
  const presetCatalog =
    showPresetRail && props.connectionState === "connected"
      ? buildModelOptions(
          composerServerConfig,
          null,
          composer.lockedProviderInstanceId,
          props.selectedThread.projectId,
        )
      : [];
  const runtimeMode = props.selectedThread.runtimeMode;
  const currentPresetOption = presetCatalog.find(
    (option) =>
      option.selection.instanceId === currentModelSelection.instanceId &&
      option.selection.model === currentModelSelection.model,
  );
  const modelSelectionKey = showPresetRail
    ? presetSelectionKey(currentModelSelection, currentPresetOption, props.reportedModelSelection)
    : null;
  const presets =
    showPresetRail && AsyncResult.isSuccess(modelPreferences)
      ? savedPresets?.length
        ? savedPresets
        : suggestedModelPresets(
            props.environmentId,
            currentModelSelection,
            presetCatalog.filter((option) => modelSupportsPresetRuntime(option, runtimeMode)),
          )
      : [];
  const canApplyPreset =
    props.canOperateThread &&
    !composer.operateDenied &&
    !composer.isSubmissionLocked &&
    !props.redirectsApproval;
  const stops = presets.map((preset) => {
    const option = resolveModelPreset(preset, presetCatalog);
    const displayOption =
      option ??
      modelOptions.find(
        (candidate) =>
          candidate.selection.instanceId === preset.selection.instanceId &&
          candidate.selection.model === preset.selection.model,
      );
    const provider = composerServerConfig?.providers.find(
      (candidate) => candidate.instanceId === preset.selection.instanceId,
    );
    return {
      id: preset.id,
      isDefault: preset.isDefault === true,
      selectionKey: presetSelectionKey(preset.selection),
      matchesCurrent:
        presetSelectionKey(preset.selection, option ?? currentPresetOption) === modelSelectionKey,
      label:
        preset.label?.trim() ||
        displayOption?.shortName ||
        displayOption?.label ||
        preset.selection.model,
      effort: displayOption ? describeModelPresetEffort(displayOption, preset.selection) : "",
      model: preset.selection.model,
      driver: displayOption?.providerDriver ?? provider?.driver,
      iconUrl: displayOption?.providerIconUrl ?? provider?.iconUrl,
      accentColor:
        modelFamilyAccent(
          preset.selection.model,
          displayOption?.providerDriver ?? provider?.driver,
        ) ?? displayOption?.providerBadge?.accentColor,
      available:
        canApplyPreset && option !== null && modelSupportsPresetRuntime(option, runtimeMode),
    };
  });
  const currentPresetId =
    stops.find((stop) => stop.matchesCurrent && stop.isDefault)?.id ??
    stops.find((stop) => stop.matchesCurrent)?.id;
  const applyModelPreset = (choice: ModelPresetChoice) => {
    const preset = presets.find(
      (candidate) =>
        candidate.id === choice.id &&
        presetSelectionKey(candidate.selection) === choice.selectionKey,
    );
    const option = preset && resolveModelPreset(preset, presetCatalog);
    if (
      !showPresetRail ||
      !canApplyPreset ||
      readEnvironmentScopeDenied(props.environmentId, AuthOrchestrationOperateScope) ||
      !preset ||
      !option ||
      !modelSupportsPresetRuntime(option, runtimeMode)
    )
      return;
    if (modelSelectionsEqual(currentModelSelection, preset.selection)) return;
    if (props.isDraft) {
      props.onSelectDraftModelPreset?.(preset.selection);
    } else {
      selectThreadModel(
        {
          environmentId: props.environmentId,
          threadId: props.selectedThread.id,
          draftKey: composer.draftKey,
        },
        preset.selection,
      );
    }
  };

  const modelPresetRail = showPresetRail ? (
    <ModelPresetRail
      key={composer.draftKey}
      registerActions={props.registerModelPresetRailActions}
      activeModel={{
        label:
          currentModelOption?.shortName ?? currentModelOption?.label ?? currentModelSelection.model,
        effort: currentModelOption
          ? describeModelPresetEffort(
              currentModelOption,
              currentModelSelection,
              props.reportedModelSelection,
            )
          : "",
        model: currentModelSelection.model,
        driver: currentModelOption?.providerDriver ?? selectedProviderStatus?.driver,
        iconUrl: currentModelOption?.providerIconUrl ?? selectedProviderStatus?.iconUrl,
        accentColor:
          modelFamilyAccent(
            currentModelSelection.model,
            currentModelOption?.providerDriver ?? selectedProviderStatus?.driver,
          ) ?? currentModelOption?.providerBadge?.accentColor,
      }}
      currentPresetId={currentPresetId}
      stops={stops}
      onApply={applyModelPreset}
      onDismiss={() => props.onModelSwitcherOpenChange(false)}
      onOpenSettings={openSettings}
    />
  ) : null;

  return {
    visible: showPresetRail,
    draftControls: props.draftControls ? (
      <DimmedDraftControls railVisible={showPresetRail}>{props.draftControls}</DimmedDraftControls>
    ) : null,
    onPressModel: () => {
      if (props.viewportHeight < EXPANDED_COMPOSER_MIN_VIEWPORT_HEIGHT || props.redirectsApproval)
        openSettings();
      else props.onModelSwitcherOpenChange(!showPresetRail);
    },
    editorAnchorProps: {
      collapsable: false,
      nativeID:
        Platform.OS === "android" && showPresetRail ? "model-preset-rail-composer" : undefined,
    },
    // While the rail is open, Return confirms the highlighted preset instead of sending.
    editorSubmitProps: showPresetRail
      ? {
          enterBehavior: "send" as const,
          onSubmit: () => {
            dispatchHardwareKeyboardCommand("modelPresetConfirm");
          },
          submitTitle: gt`Select`,
          alternateSubmitTitle: gt`Select`,
        }
      : {},
    layer: (
      <>
        {showPresetRail ? (
          <Pressable
            accessible={false}
            focusable={false}
            importantForAccessibility="no-hide-descendants"
            className="absolute inset-0"
            onPress={props.onConfirmModelSwitcher}
          />
        ) : null}
        {Platform.OS === "android" ? (
          showPresetRail ? (
            <AndroidModelPresetRailPortal>{modelPresetRail}</AndroidModelPresetRailPortal>
          ) : null
        ) : (
          /* Always mounted so the rail can play its exit animation. */
          <View pointerEvents="box-none" className="absolute inset-x-0 bottom-0 z-20">
            {modelPresetRail}
          </View>
        )}
      </>
    ),
  };
}
