import type { ChatComposerProps } from "./ChatComposer";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { shouldShowInstanceBadge } from "../../providerInstances";
import type { AppModelOption } from "../../modelSelection";
import { T, useGT, useMessages } from "gt-react";
import { PinIcon } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useRef,
  useState,
} from "react";
import type {
  ContextMenuItem,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import type { ModelPin } from "@t3tools/contracts/settings";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";
import { modelPinsEqual } from "@t3tools/shared/serverSettings";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AsyncResult } from "effect/reactivity";
import {
  useAddEnvironmentModelPin,
  useEnvironmentModelPreferences,
  useRenameEnvironmentModelPin,
  useReorderEnvironmentModelPins,
  useToggleEnvironmentModelPin,
} from "~/hooks/useSettings";
import { observeResize } from "~/lib/observeResize";
import { cn, randomUUID } from "~/lib/utils";
import { readLocalApi } from "../../localApi";
import { getProviderModelCapabilities } from "../../providerModels";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl } from "./ComposerControl";
import { describePinnedModelEffort } from "./ComposerModelEffort";
import { resolveModelPickerSelectedModel } from "./ModelPickerContent";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { getDisplayModelName, getTriggerDisplayModelName } from "./providerIconUtils";
import type { resolveComposerTraitsInput } from "./composerProviderState";

type PinnedModelContextMenuAction = "rename" | "unpin";

const PINNED_MODEL_STATES = "aria-pressed:bg-accent aria-pressed:text-foreground";

const buildPinnedModelContextMenuItems = (
  gt: ReturnType<typeof useGT>,
): ReadonlyArray<ContextMenuItem<PinnedModelContextMenuAction>> => [
  { id: "rename", label: gt`Rename`, icon: "pencil" },
  { id: "unpin", label: gt`Unpin`, icon: "pin-off" },
];

// Mounted only while renaming, so each rename starts uncommitted.
function PinnedModelRenameInput(props: {
  initialValue: string;
  placeholder: string;
  onCommit: (nextLabel: string) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const settledRef = useRef(false);
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit(event.currentTarget.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      dir="auto"
      aria-label={gt`Pinned model nickname`}
      defaultValue={props.initialValue}
      placeholder={props.placeholder}
      ref={(element) => {
        element?.focus();
        element?.select();
      }}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={(event) => {
        if (!settledRef.current) props.onCommit(event.currentTarget.value);
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className="w-28 min-w-0 rounded-sm bg-background px-1 text-foreground outline-none ring-1 ring-inset ring-ring"
    />
  );
}

export function resolveVisiblePinnedModels(input: {
  pins: ReadonlyArray<ModelPin>;
  pendingPinnedModel?: {
    pin: ModelPin;
    phase: "waiting" | "entering";
  } | null;
  filter?: "all" | "custom-label" | "default-label";
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
}) {
  const {
    pins,
    pendingPinnedModel = null,
    filter = "all",
    providerInstanceEntries,
    modelOptionsByInstance,
  } = input;
  const indexedPins: Array<{ pin: ModelPin; sourceIndex: number }> = [];
  for (let index = 0; index < pins.length; index += 1) {
    const pin = pins[index]!;
    if (filter === "custom-label" && !pin.label) continue;
    if (filter === "default-label" && pin.label) continue;
    if (pendingPinnedModel?.phase === "waiting" && modelPinsEqual(pin, pendingPinnedModel.pin)) {
      continue;
    }
    indexedPins.push({ pin, sourceIndex: index });
  }
  if (
    pendingPinnedModel?.phase === "entering" &&
    !indexedPins.some(({ pin }) => modelPinsEqual(pin, pendingPinnedModel.pin)) &&
    (filter === "all" ||
      (filter === "custom-label" && Boolean(pendingPinnedModel.pin.label)) ||
      (filter === "default-label" && !pendingPinnedModel.pin.label))
  ) {
    indexedPins.push({ pin: pendingPinnedModel.pin, sourceIndex: -1 });
  }

  return indexedPins.flatMap(({ pin, sourceIndex }, pinIndex) => {
    const entry = providerInstanceEntries.find(
      (candidate) => candidate.instanceId === pin.provider,
    );
    if (!entry) return [];
    const instanceOptions = modelOptionsByInstance.get(pin.provider) ?? [];
    const resolvedModelOption = resolveModelPickerSelectedModel({
      driverKind: entry.driverKind,
      model: pin.model,
      options: instanceOptions,
    });
    const resolvedSlug = resolvedModelOption?.slug ?? pin.model;
    const pinKey =
      pin.id ?? `${pin.provider}:${pin.model}:${JSON.stringify(pin.options ?? [])}:${pinIndex}`;
    return [{ pin, pinKey, sourceIndex, entry, resolvedModelOption, resolvedSlug }];
  });
}

function SortablePinnedModelSlot(props: { id: string; disabled: boolean; children: ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.id,
    disabled: props.disabled,
    animateLayoutChanges: () => false,
  });
  return (
    <span
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: isDragging ? undefined : transition,
      }}
      className={cn(
        "inline-flex shrink-0",
        isDragging ? "relative z-20 cursor-grabbing opacity-85" : !props.disabled && "cursor-grab",
      )}
      {...attributes}
      {...listeners}
    >
      {props.children}
    </span>
  );
}

export function ComposerPinnedModelPicker(props: {
  environmentId: EnvironmentId;
  controlSize: "xs" | "sm";
  selectedProvider: ProviderDriverKind;
  selectedInstanceId: ProviderInstanceId;
  selectedModel: string;
  selectedProviderModels: ServerProvider["models"];
  traitsInput: ReturnType<typeof resolveComposerTraitsInput>;
  multipleModelSelections: ChatComposerProps["multipleModelSelections"];
  providerCatalogPending: boolean;
  isSendBusy: boolean;
  onPinModel?: (pin: ModelPin) => void;
  children: ReactNode;
}) {
  const {
    environmentId,
    controlSize,
    selectedProvider,
    selectedInstanceId,
    selectedModel,
    selectedProviderModels,
    traitsInput,
    multipleModelSelections,
    providerCatalogPending,
    isSendBusy,
    onPinModel,
    children,
  } = props;
  const gt = useGT();
  const addPin = useAddEnvironmentModelPin(environmentId);
  const activeDescriptors = traitsInput
    ? getProviderOptionDescriptors({
        caps: getProviderModelCapabilities(selectedProviderModels, selectedModel, selectedProvider),
        selections: traitsInput.modelOptions,
      })
    : [];
  const activePinOptions =
    activeDescriptors.length > 0
      ? buildExplicitProviderOptionSelectionsFromDescriptors(
          activeDescriptors,
          traitsInput?.modelOptions,
        )
      : traitsInput?.modelOptions && traitsInput.modelOptions.length > 0
        ? traitsInput.modelOptions
        : undefined;
  const currentPinCandidate: ModelPin | null =
    multipleModelSelections === null && selectedInstanceId && selectedModel
      ? {
          provider: selectedInstanceId,
          model: selectedModel,
          ...(activePinOptions && activePinOptions.length > 0 ? { options: activePinOptions } : {}),
        }
      : null;
  const pinTriggerDisabled = providerCatalogPending || isSendBusy || currentPinCandidate === null;
  const pinTooltipLabel = gt`Pin model`;

  return (
    <div
      data-chat-provider-model-segmented="true"
      className={cn(
        "flex min-w-0 shrink items-center overflow-hidden rounded-(--control-radius) border border-input bg-popover shadow-xs/5 dark:bg-input/32",
        controlSize === "xs" ? "h-7 sm:h-6" : "h-8 sm:h-7",
      )}
    >
      {children}
      <Tooltip>
        <TooltipTrigger
          render={
            <ComposerControl
              type="button"
              size={controlSize}
              aria-label={pinTooltipLabel}
              data-chat-provider-model-pin-button="true"
              disabled={pinTriggerDisabled}
              onClick={() => {
                if (!currentPinCandidate) return;
                const nextPin: ModelPin = {
                  ...currentPinCandidate,
                  id: randomUUID(),
                };
                onPinModel?.(nextPin);
                void addPin(nextPin);
              }}
              className={cn(
                "h-full shrink-0 rounded-none border-0 border-s border-input px-1.5",
                PINNED_MODEL_STATES,
              )}
            />
          }
        >
          <PinIcon aria-hidden="true" className="size-3.5 sm:size-3" />
        </TooltipTrigger>
        <TooltipPopup side="top">{pinTooltipLabel}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

export function ComposerPinnedModelsRow(props: {
  environmentId: EnvironmentId;
  showProviderUnavailable: boolean;
  providerCatalogPending: boolean;
  disabled?: boolean;
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  getModelDisabledReason: ChatComposerProps["getModelDisabledReason"];
  onSelectPin: (pin: ModelPin, resolvedSlug: string) => void;
  pendingPinnedModel?: {
    pin: ModelPin;
    phase: "waiting" | "entering";
  } | null;
  onPendingPinnedModelEntered?: () => void;
  filter?: "all" | "custom-label" | "default-label";
  inline?: boolean;
  trailingAccessory?: ReactNode;
  className?: string;
}) {
  const {
    environmentId,
    showProviderUnavailable,
    providerCatalogPending,
    disabled = false,
    providerInstanceEntries,
    modelOptionsByInstance,
    getModelDisabledReason,
    onSelectPin,
    pendingPinnedModel = null,
    onPendingPinnedModelEntered,
    filter = "all",
    inline = false,
    trailingAccessory,
  } = props;
  const gt = useGT();
  const resolveMessages = useMessages();
  const { pins } = useEnvironmentModelPreferences(environmentId);
  const togglePin = useToggleEnvironmentModelPin(environmentId);
  const renamePin = useRenameEnvironmentModelPin(environmentId);
  const reorderPins = useReorderEnvironmentModelPins(environmentId);
  const [renamingPinKey, setRenamingPinKey] = useState<string | null>(null);
  const [activeDragPinKey, setActiveDragPinKey] = useState<string | null>(null);
  const [optimisticOrder, setOptimisticOrder] = useState<{
    basePins: ReadonlyArray<ModelPin>;
    orderedPins: ReadonlyArray<ModelPin>;
  } | null>(null);
  const suppressClickAfterDragRef = useRef(false);
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 5 },
    }),
  );

  const activePins =
    optimisticOrder && optimisticOrder.basePins === pins ? optimisticOrder.orderedPins : pins;

  if (showProviderUnavailable || (activePins.length === 0 && !pendingPinnedModel)) {
    return null;
  }

  const openPinContextMenu = (
    pin: ModelPin,
    pinKey: string,
    position: { x: number; y: number },
  ) => {
    void (async () => {
      const api = readLocalApi();
      if (!api) return;
      const action = await api.contextMenu.show(buildPinnedModelContextMenuItems(gt), position);
      if (action === "rename") {
        setRenamingPinKey(pinKey);
      } else if (action === "unpin") {
        if (pendingPinnedModel && modelPinsEqual(pin, pendingPinnedModel.pin)) {
          onPendingPinnedModelEntered?.();
        }
        void togglePin(pin.provider, pin.model, pin.options, pin.id);
      }
    })();
  };

  const resolvedPins = resolveVisiblePinnedModels({
    pins: activePins,
    pendingPinnedModel,
    filter,
    providerInstanceEntries,
    modelOptionsByInstance,
  });
  const canReorder =
    !disabled && !providerCatalogPending && renamingPinKey === null && resolvedPins.length > 1;
  const sortableIds = resolvedPins.map((item) => item.pinKey);

  const handleDragStart = (event: DragStartEvent) => {
    setActiveDragPinKey(String(event.active.id));
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveDragPinKey(null);
    suppressClickAfterDragRef.current = true;
    window.requestAnimationFrame(() => {
      suppressClickAfterDragRef.current = false;
    });
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const activeItem = resolvedPins.find((item) => item.pinKey === String(active.id));
    const overItem = resolvedPins.find((item) => item.pinKey === String(over.id));
    if (!activeItem || !overItem || activeItem.sourceIndex < 0 || overItem.sourceIndex < 0) {
      return;
    }
    if (activeItem.sourceIndex === overItem.sourceIndex) return;
    const nextPins = arrayMove([...activePins], activeItem.sourceIndex, overItem.sourceIndex);
    setOptimisticOrder({ basePins: pins, orderedPins: nextPins });
    void reorderPins(nextPins).then((result) => {
      if (!result || AsyncResult.isFailure(result)) {
        setOptimisticOrder((current) => (current?.orderedPins === nextPins ? null : current));
      }
    });
  };

  const handleDragCancel = () => {
    setActiveDragPinKey(null);
    suppressClickAfterDragRef.current = false;
  };

  const pinnedModelButtons = resolvedPins.map((resolved) => {
    const { pin, pinKey, entry, resolvedModelOption, resolvedSlug } = resolved;
    const disabledReason = getModelDisabledReason(pin.provider, resolvedSlug);
    const pinCaps = getProviderModelCapabilities(
      entry.snapshot.models,
      resolvedSlug,
      entry.driverKind,
    );
    const pinSelections = withImplicitFastModeDefault(pinCaps, pin.options);
    const pinTraitsInput = {
      provider: entry.driverKind,
      instanceId: pin.provider,
      model: resolvedSlug,
      models: entry.snapshot.models,
      modelOptions: pinSelections,
      promptUltrathink: "none" as const,
      onModelOptionsChange: () => {},
    };
    const pinEffort = describePinnedModelEffort(pinTraitsInput, "sm", resolveMessages);
    const defaultTriggerTitle = resolvedModelOption
      ? getTriggerDisplayModelName(resolvedModelOption, entry.driverKind)
      : pin.model;
    const hasCustomName = Boolean(pin.label);
    const triggerTitle = pin.label ?? defaultTriggerTitle;
    const triggerLabel = resolvedModelOption
      ? getDisplayModelName(resolvedModelOption)
      : defaultTriggerTitle;
    const showInstanceBadge = shouldShowInstanceBadge(entry, providerInstanceEntries);
    const isRenaming = renamingPinKey === pinKey;
    const selectTargetLabel = [triggerLabel, pinEffort.detail].filter(Boolean).join(" \u00b7 ");
    const tooltipSuffix = [`\u00b7 ${selectTargetLabel}`, disabledReason]
      .filter(Boolean)
      .join(" \u00b7 ");
    const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      const bounds = event.currentTarget.getBoundingClientRect();
      openPinContextMenu(
        pin,
        pinKey,
        event.clientX === 0 && event.clientY === 0
          ? { x: bounds.left, y: bounds.bottom }
          : { x: event.clientX, y: event.clientY },
      );
    };
    const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
      if (
        event.defaultPrevented ||
        isRenaming ||
        !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const bounds = event.currentTarget.getBoundingClientRect();
      openPinContextMenu(pin, pinKey, { x: bounds.left, y: bounds.bottom });
    };
    const pinIconElement = (
      <ProviderInstanceIcon
        driverKind={entry.driverKind}
        displayName={entry.displayName}
        accentColor={entry.accentColor}
        acpRegistryAgentId={entry.acpRegistryAgentId}
        acpRegistryIconUrl={entry.acpRegistryIconUrl}
        showBadge={showInstanceBadge}
        className="size-3.5 shrink-0"
        iconClassName="size-3.5"
        indicatorBackground="var(--popover)"
        badgeClassName="right-[-0.125rem] bottom-[-0.125rem] h-2.5 min-w-2.5 px-0.5 text-5xs"
      />
    );
    if (isRenaming) {
      return (
        <SortablePinnedModelSlot key={pinKey} id={pinKey} disabled>
          <div
            data-chat-model-pin="true"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-(--control-radius) border border-input bg-popover px-2 text-sm font-medium text-foreground shadow-xs/5 sm:h-7 dark:bg-input/32"
          >
            {pinIconElement}
            <PinnedModelRenameInput
              initialValue={pin.label ?? defaultTriggerTitle}
              placeholder={defaultTriggerTitle}
              onCommit={(nextValue) => {
                setRenamingPinKey(null);
                const trimmed = nextValue.trim();
                const nextLabel =
                  trimmed.length === 0 || trimmed === defaultTriggerTitle ? null : trimmed;
                if ((nextLabel ?? undefined) === pin.label) return;
                void renamePin(pin.provider, pin.model, pin.options, nextLabel, pin.id);
              }}
              onCancel={() => setRenamingPinKey(null)}
            />
          </div>
        </SortablePinnedModelSlot>
      );
    }
    const isDisabled = providerCatalogPending || disabled || Boolean(disabledReason);
    const isEntering =
      pendingPinnedModel?.phase === "entering" && modelPinsEqual(pin, pendingPinnedModel.pin);
    const button = (
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={gt`Select ${{ model: selectTargetLabel }}`}
        data-chat-model-pin="true"
        disabled={isDisabled}
        onClick={() => {
          if (isDisabled || suppressClickAfterDragRef.current) return;
          onSelectPin(pin, resolvedSlug);
        }}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
      >
        {pinIconElement}
        <span className="max-w-40 min-w-0 truncate">{triggerTitle}</span>
        {!hasCustomName ? pinEffort.suffix : null}
      </Button>
    );
    const wrappedButton = isEntering ? (
      <span
        onTransitionEnd={() => onPendingPinnedModelEntered?.()}
        style={{ transitionTimingFunction: "cubic-bezier(0.215, 0.61, 0.355, 1)" }}
        className="inline-flex origin-center transition-all duration-200 ease-out starting:scale-80 starting:opacity-0 motion-reduce:transition-none motion-reduce:starting:scale-100 motion-reduce:starting:opacity-100"
      >
        {button}
      </span>
    ) : (
      button
    );
    return (
      <SortablePinnedModelSlot
        key={pinKey}
        id={pinKey}
        disabled={!canReorder || resolved.sourceIndex < 0}
      >
        <Tooltip open={activeDragPinKey !== null ? false : undefined}>
          <TooltipTrigger render={wrappedButton} />
          <TooltipPopup side="top">
            <span className="inline-flex flex-wrap items-center gap-1">
              <T>Select</T>
              {pinIconElement}
              <span>{tooltipSuffix}</span>
            </span>
          </TooltipPopup>
        </Tooltip>
      </SortablePinnedModelSlot>
    );
  });

  if (pinnedModelButtons.length === 0 && !pendingPinnedModel) {
    return null;
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <SortableContext items={sortableIds} strategy={rectSortingStrategy}>
        <div
          ref={inline ? observePinnedModelsRowWrap : undefined}
          data-chat-model-pins="true"
          className={cn(
            "flex min-h-9 min-w-0 flex-wrap items-center justify-start gap-1.5 sm:min-h-8",
            props.className,
          )}
        >
          {pinnedModelButtons}
          {trailingAccessory}
        </div>
      </SortableContext>
    </DndContext>
  );
}

function observePinnedModelsRowWrap(pinsRow: HTMLDivElement | null) {
  if (!pinsRow) return;
  const footer = pinsRow.closest<HTMLElement>('[data-chat-composer-footer="true"]');
  const leftActions = footer?.querySelector<HTMLElement>(
    '[data-chat-composer-left-actions="true"]',
  );
  const divider = footer?.querySelector<HTMLElement>('[data-chat-composer-pins-divider="true"]');
  if (!footer || !leftActions) return;
  const syncWrapped = () => {
    const wrapped = pinsRow.offsetTop >= leftActions.offsetTop + leftActions.offsetHeight / 2;
    if (wrapped) {
      footer.dataset.pinnedModelsWrapped = "true";
      if (divider) {
        divider.style.top = `${leftActions.offsetTop + leftActions.offsetHeight + 6}px`;
      }
    } else {
      delete footer.dataset.pinnedModelsWrapped;
      if (divider) {
        divider.style.removeProperty("top");
      }
    }
  };
  syncWrapped();
  const stopFooter = observeResize(footer, syncWrapped);
  const stopLeftActions = observeResize(leftActions, syncWrapped);
  const stopPins = observeResize(pinsRow, syncWrapped);
  return () => {
    stopFooter();
    stopLeftActions();
    stopPins();
    delete footer.dataset.pinnedModelsWrapped;
    if (divider) {
      divider.style.removeProperty("top");
    }
  };
}
