import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  isReasoningControl,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import { getProviderOptionCurrentLabel } from "@t3tools/shared/model";
import { msg, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, GaugeIcon, WorkflowIcon } from "lucide-react";
import { type KeyboardEvent, use, useRef, useState } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";
import {
  composerFloatingLayerProps,
  useComposerMenuProps,
  focusRequestedEffort,
} from "./composerEventScope";
import { EffortGlyph, resolveEffortGlyph } from "./EffortGlyph";
import { useComposerMenuState } from "./useComposerMenuState";
import { DockedPickerContext } from "./ProviderModelPicker";
import {
  getTraitsSectionVisibility,
  type TraitsSelectionInput,
  TraitsMenuContent,
  isReasoningMenuOption,
  useTraitsSelection,
} from "./TraitsPicker";

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
type BooleanDescriptor = Extract<ProviderOptionDescriptor, { type: "boolean" }>;

/** The reasoning chip keeps the effort display preference, spells out Fast, and marks Ultracode. */
function describeComposerEffort(
  traits: TraitsSelectionInput,
  effortDisplay: EffortDisplay,
  size: ComposerControlSize,
  resolve: MessageResolver,
) {
  const visibility = getTraitsSectionVisibility({ ...traits, resolve });
  const modelSelection =
    traits.instanceId && traits.model
      ? { instanceId: traits.instanceId, model: traits.model, options: traits.modelOptions ?? [] }
      : null;
  const descriptors = visibility.descriptors.filter(isReasoningMenuOption);
  const reasoning = descriptors.find(isReasoningControl);
  if (descriptors.length === 0) return null;
  const display = buildTraitsTriggerDisplay(
    {
      descriptors,
      primarySelectDescriptorId: reasoning?.type === "select" ? reasoning.id : null,
      ultrathinkPromptControlled: visibility.ultrathinkPromptControlled,
      modelSelection,
      reportedModelSelection: traits.reportedModelSelection,
    },
    resolve,
  );
  const ultrathink =
    visibility.ultrathinkPromptControlled && reasoning === visibility.primarySelectDescriptor;
  const glyph =
    reasoning?.type === "select"
      ? resolveEffortGlyph(
          reasoning,
          ultrathink
            ? "ultrathink"
            : getDescriptorStringValue(reasoning, modelSelection, traits.reportedModelSelection),
        )
      : null;
  // Workflow levels such as Ultracode always show their name; the setting names every level.
  const word = glyph
    ? (glyph.special ?? (effortDisplay === "label" ? glyph.label : null))
    : !reasoning
      ? null
      : reasoning.type === "boolean"
        ? reasoning.currentValue === true
          ? resolve(msg`${{ option: reasoning.label }} On`)
          : resolve(msg`${{ option: reasoning.label }} Off`)
        : ultrathink
          ? "Ultrathink"
          : (getProviderOptionCurrentLabel(
              reasoning,
              modelSelection,
              traits.reportedModelSelection,
            ) ?? (reasoning.id === "thinking" ? reasoning.label : null));
  const speed = descriptors.find((descriptor) => descriptor.id === "speed");
  const speedLabel =
    display.speedLabel ??
    (speed
      ? getProviderOptionCurrentLabel(speed, modelSelection, traits.reportedModelSelection)
      : null);
  const fast = speedLabel === "Fast" || speedLabel === "Ultrafast";
  const detail = display.label || reasoning?.label || descriptors[0]!.label;
  return {
    detail,
    content: (
      <>
        {word || !glyph ? (
          <>
            <GaugeIcon aria-hidden="true" className="size-3" />
            <span data-composer-control-label className="max-w-24 truncate">
              {word ?? detail}
            </span>
          </>
        ) : (
          <EffortGlyph count={glyph.count} filled={glyph.filled} size={size} />
        )}
        {fast && (word || glyph) ? <span data-composer-control-label>{speedLabel}</span> : null}
        {display.ultracode ? (
          <WorkflowIcon aria-hidden="true" data-composer-control-icon className="size-3" />
        ) : null}
      </>
    ),
  };
}

/** Model-specific options stay beside the fixed-width model list. */
export function hasComposerModelOptions(input: TraitsSelectionInput) {
  return getTraitsSectionVisibility(input).descriptors.some(
    (descriptor) => !isReasoningMenuOption(descriptor),
  );
}

export function ComposerReasoningPicker(props: {
  traits: TraitsSelectionInput;
  effortDisplay: EffortDisplay;
  size: ComposerControlSize;
  disabled: boolean;
  hidden?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const menuProps = useComposerMenuProps();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const display = describeComposerEffort(props.traits, props.effortDisplay, props.size, messages);
  const [open, setOpen] = useComposerMenuState(props.disabled || props.hidden || !display);
  if (!display) return null;
  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(isOpen) => focusRequestedEffort(isOpen, triggerRef.current)}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <ComposerControl
                  ref={triggerRef}
                  size={props.size}
                  disabled={props.disabled}
                  aria-label={gt`Reasoning: ${{ detail: display.detail }}`}
                  data-composer-shortcut="composer.effort"
                  data-resting-fixed-control
                  className="@max-[220px]/composer-controls:[&_[data-composer-control-label]]:sr-only"
                />
              }
            />
          }
        >
          {display.content}
        </TooltipTrigger>
        <TooltipPopup side="top">{display.detail}</TooltipPopup>
      </Tooltip>
      <MenuPopup side="top" align="end" {...menuProps}>
        <div className="w-58">
          <TraitsMenuContent {...props.traits} reasoningOnly />
        </div>
      </MenuPopup>
    </Menu>
  );
}

const COLUMN_ROW =
  "flex h-8 w-full shrink-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-sm text-foreground outline-none hover:bg-foreground/[0.09] focus-visible:bg-foreground/[0.09] disabled:cursor-not-allowed disabled:opacity-64";
const COLUMN_LABEL = "px-2 pt-1.5 pb-1 font-medium text-muted-foreground text-xs";

function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
  if (
    !arrow &&
    (event.key.length !== 1 ||
      event.key.trim() === "" ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.nativeEvent.isComposing)
  )
    return;
  // An option's side menu is a React child here, but it moves through its own items.
  if (!event.currentTarget.contains(event.target as Node)) return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      "[data-model-option-row]:not(:disabled)",
    ),
  );
  const index = rows.findIndex((row) => row === event.currentTarget.ownerDocument.activeElement);
  const next = arrow
    ? rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)))]
    : [...rows.slice(index + 1), ...rows.slice(0, index + 1)].find((row) =>
        row.getAttribute("aria-label")?.toLowerCase().startsWith(event.key.toLowerCase()),
      );
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
  next.scrollIntoView({ block: "nearest" });
}

type TraitsSelection = ReturnType<typeof useTraitsSelection>;

const OPTION_ROW = cn(COLUMN_ROW, "h-auto py-1");

/** An option's name over its current value. */
function OptionRowText(props: { label: string; value: string }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate text-muted-foreground text-xs">{props.label}</span>
      <span className="truncate">{props.value}</span>
    </span>
  );
}

function OptionMenuRow(props: {
  descriptor: SelectDescriptor;
  traits: TraitsSelection;
  tabStop: boolean;
}) {
  const gt = useGT();
  const { descriptor, traits } = props;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const choices = selectableProviderOptionChoices(descriptor);
  const value = traits.selectValue(descriptor);
  const current = choices.find((choice) => choice.id === value)?.label ?? "";
  return (
    <Menu
      open={open}
      // A modal menu would cover the picker, so the next click there would only close it.
      modal={false}
      onOpenChange={setOpen}
      onOpenChangeComplete={(isOpen) => {
        if (!isOpen) return;
        const checked = popupRef.current?.querySelector<HTMLElement>(
          '[role="menuitemradio"][aria-checked="true"]',
        );
        checked?.focus({ preventScroll: true });
        checked?.scrollIntoView({ block: "nearest" });
      }}
    >
      {/* No hover opening: an opened menu takes focus, which would steal typing from search. */}
      <MenuTrigger
        render={
          <button
            ref={triggerRef}
            type="button"
            data-model-option-row
            tabIndex={props.tabStop ? 0 : -1}
            aria-label={`${descriptor.label}: ${current}`}
            className={cn(OPTION_ROW, "data-popup-open:bg-foreground/[0.09]")}
            onKeyDown={(event) => {
              if (event.key !== "ArrowRight") return;
              event.preventDefault();
              event.stopPropagation();
              setOpen(true);
            }}
          />
        }
      >
        <OptionRowText label={descriptor.label} value={current} />
        <ChevronRightIcon
          aria-hidden="true"
          className="-me-1 size-3.5 shrink-0 text-muted-foreground"
        />
      </MenuTrigger>
      <MenuPopup
        ref={popupRef}
        side="right"
        align="start"
        sideOffset={6}
        // A full-width column on phones leaves no room beside it, so fall below or above.
        collisionAvoidance={{ fallbackAxisSide: "end" }}
        className="max-w-72"
        data-model-picker-option-menu
        {...composerFloatingLayerProps}
        onBlur={(event) => {
          // Base UI skips focus-out dismissal when a shortcut moves focus programmatically.
          // Check the positioner, not the popup, so Tab through its focus guards still works.
          const container = event.currentTarget.parentElement ?? event.currentTarget;
          if (
            event.relatedTarget instanceof Node &&
            !container.contains(event.relatedTarget) &&
            !triggerRef.current?.contains(event.relatedTarget)
          ) {
            setOpen(false);
          }
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft") return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        }}
      >
        <MenuRadioGroup
          aria-label={descriptor.label}
          value={value}
          onValueChange={(next: string) => {
            if (next !== value) traits.changeSelect(descriptor, next);
          }}
        >
          {choices.map((choice) => (
            <MenuRadioItem key={choice.id} value={choice.id} closeOnClick>
              <span className="flex items-center gap-3">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{choice.label}</span>
                  {choice.description ? (
                    <span className="line-clamp-2 text-muted-foreground text-xs">
                      {choice.description}
                    </span>
                  ) : null}
                </span>
                {choice.isDefault ? (
                  <span className="text-muted-foreground/70 text-xs">
                    {gt({ context: "marks the default option" })`Default`}
                  </span>
                ) : null}
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

/** A two-state option toggles in place; a menu would add a click for nothing. */
function OptionSwitchRow(props: {
  descriptor: BooleanDescriptor;
  traits: TraitsSelection;
  tabStop: boolean;
}) {
  const gt = useGT();
  const { descriptor, traits } = props;
  const checked = descriptor.currentValue === true;
  return (
    <label className={cn(OPTION_ROW, "has-focus-visible:bg-foreground/[0.09]")}>
      <OptionRowText
        label={descriptor.label}
        value={checked ? gt({ context: "option state" })`On` : gt({ context: "option state" })`Off`}
      />
      <Switch
        size="sm"
        checked={checked}
        onCheckedChange={(next) => traits.changeBoolean(descriptor.id, next)}
        aria-label={descriptor.label}
        data-model-option-row
        tabIndex={props.tabStop ? 0 : -1}
      />
    </label>
  );
}

export function ComposerModelOptionsColumn(props: { traits: TraitsSelectionInput }) {
  const gt = useGT();
  const picker = use(DockedPickerContext);
  const traits = useTraitsSelection(props.traits);
  const options = traits.descriptors.filter((descriptor) => !isReasoningMenuOption(descriptor));
  return (
    <>
      {/* Matches the search row's box, so one rule runs across the top of the popup. */}
      <div className="shrink-0 px-3 pt-2.5">
        <div className="flex h-8.25 -translate-y-px items-center gap-2 border-b border-border/70 pb-1.5 text-sm">
          <span className="text-muted-foreground">
            {gt({ context: "heading for model options" })`Options`}
          </span>
          <span className="ms-auto min-w-0 truncate text-muted-foreground text-xs">
            {picker.modelLabel}
          </span>
        </div>
      </div>
      <div
        className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-2 pt-2.5 pb-1.5"
        // Capture, so Up and Down on an option row move rows instead of opening its menu.
        onKeyDownCapture={moveBetweenRows}
      >
        {options.map((descriptor, index) => {
          if (traits.modelIsUnavailable) {
            const value = traits.currentLabel(descriptor);
            return value ? (
              <div key={descriptor.id}>
                <div className={COLUMN_LABEL}>{descriptor.label}</div>
                <div className="px-2 pb-1.5 text-muted-foreground/80 text-xs">{value}</div>
              </div>
            ) : null;
          }
          return descriptor.type === "boolean" ? (
            <OptionSwitchRow
              key={descriptor.id}
              descriptor={descriptor}
              traits={traits}
              tabStop={index === 0}
            />
          ) : (
            <OptionMenuRow
              key={descriptor.id}
              descriptor={descriptor}
              traits={traits}
              tabStop={index === 0}
            />
          );
        })}
      </div>
    </>
  );
}
