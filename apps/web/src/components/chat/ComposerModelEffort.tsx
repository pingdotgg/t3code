import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getServiceTierSpeed,
  isReasoningControl,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type { ProviderOptionDescriptor, RuntimeMode } from "@t3tools/contracts";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import { getProviderOptionCurrentLabel } from "@t3tools/shared/model";
import { msg, useGT, useMessages, mSource } from "gt-react";
import { ChevronRightIcon, ChevronUpIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, use, useRef, useState } from "react";

import { useUiTranslation } from "../../hooks/useUiTranslation";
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
import type { ComposerControlSize } from "./ComposerControl";
import { ComposerPermissionsSection, type RuntimeModeOption } from "./ComposerFooterControls";
import { composerFloatingLayerProps, focusCheckedPermission } from "./composerEventScope";
import { EffortGlyph, FastBolt, resolveEffortGlyph } from "./EffortGlyph";
import { DockedPickerContext } from "./ProviderModelPicker";
import {
  getTraitsSectionVisibility,
  type TraitsSelectionInput,
  ULTRATHINK_IN_BODY_NOTE,
  useTraitsSelection,
} from "./TraitsPicker";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
type BooleanDescriptor = Extract<ProviderOptionDescriptor, { type: "boolean" }>;

function compactEffortLabel(label: string) {
  return label.replaceAll("Extra High", "xhigh");
}

function translateOptionText(label: string, translate: (text: string) => string): string {
  const translated = translate(label);
  if (translated !== label) return translated;
  // Handle mixed-case server option values like "priority" or "Extra high".
  const capitalized = label.length > 0 ? label[0]!.toUpperCase() + label.slice(1) : label;
  const translatedCap = translate(capitalized);
  return translatedCap !== capitalized ? translatedCap : label;
}

/** Service tiers and Claude's speed options sit in the footer. */
function splitSpeed(
  selects: ReadonlyArray<SelectDescriptor>,
  toggles: ReadonlyArray<BooleanDescriptor>,
) {
  const speedSelect = selects.find((descriptor) => descriptor.id === "serviceTier") ?? null;
  const fastToggle = toggles.find((descriptor) => descriptor.id === "fastMode") ?? null;
  const ultraToggle = toggles.find((descriptor) => descriptor.id === "ultracode") ?? null;
  return {
    speedSelect,
    fastToggle,
    ultraToggle,
    columnSelects: selects.filter((descriptor) => descriptor !== speedSelect),
    columnToggles: toggles.filter(
      (descriptor) => descriptor !== fastToggle && descriptor !== ultraToggle,
    ),
  };
}

type ColumnControl =
  | { kind: "select"; descriptor: SelectDescriptor }
  | { kind: "boolean"; descriptor: BooleanDescriptor };

/**
 * The column lists the model's reasoning levels under the header that names it. Other options,
 * such as an agent's session mode, sit below as one row each.
 */
function columnControls(
  selects: ReadonlyArray<SelectDescriptor>,
  toggles: ReadonlyArray<BooleanDescriptor>,
) {
  const { columnSelects, columnToggles } = splitSpeed(selects, toggles);
  const controls: ReadonlyArray<ColumnControl> = [
    ...columnSelects.map((descriptor) => ({ kind: "select" as const, descriptor })),
    ...columnToggles.map((descriptor) => ({ kind: "boolean" as const, descriptor })),
  ];
  const effort = controls.find((control) => isReasoningControl(control.descriptor)) ?? null;
  return { effort, others: controls.filter((control) => control !== effort) };
}

/**
 * What the model trigger shows after the model name: the effort word (or bars, per the
 * Appearance setting), a bolt for the selected speed, and other traits such as a
 * context window.
 */
export function describeComposerEffort(
  traits: TraitsSelectionInput | null,
  effortDisplay: EffortDisplay,
  size: ComposerControlSize,
  resolve: MessageResolver = mSource,
  translate: (text: string) => string = (text) => text,
): { suffix: ReactNode; detail: string | null } {
  if (!traits) return { suffix: null, detail: null };
  const visibility = getTraitsSectionVisibility({ ...traits, resolve });
  if (!visibility.hasAnyControls) return { suffix: null, detail: null };
  const modelSelection =
    traits.instanceId && traits.model
      ? { instanceId: traits.instanceId, model: traits.model, options: traits.modelOptions ?? [] }
      : null;
  const primary = visibility.primarySelectDescriptor;
  const display = buildTraitsTriggerDisplay(
    {
      descriptors: visibility.descriptors,
      primarySelectDescriptorId: primary?.id ?? null,
      ultrathinkPromptControlled: visibility.ultrathinkPromptControlled,
      modelSelection,
      reportedModelSelection: traits.reportedModelSelection,
    },
    resolve,
  );
  // The same reasoning control the column lists, wherever the agent put it among its options.
  const reasoning =
    columnControls(visibility.selectDescriptors, visibility.booleanDescriptors).effort
      ?.descriptor ?? null;
  const ultrathink = visibility.ultrathinkPromptControlled && reasoning === primary;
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
  const fast = display.speedLabel !== null;
  // Agent options such as modes live in the picker; the trigger adds only the context window.
  const contextWindow =
    visibility.contextWindowDescriptor &&
    getProviderOptionCurrentLabel(
      visibility.contextWindowDescriptor,
      modelSelection,
      traits.reportedModelSelection,
    );
  const localizedDetail = display.label
    ? display.label
        .split(" · ")
        .map((part) => compactEffortLabel(translateOptionText(part, translate)))
        .join(" · ")
    : null;
  const localizedWord = word ? compactEffortLabel(translateOptionText(word, translate)) : null;
  if (!localizedWord && !glyph && !fast && !display.ultracode && !contextWindow)
    return { suffix: null, detail: localizedDetail };
  return {
    detail: localizedDetail,
    suffix: (
      <span
        className={cn(
          "flex shrink-0 items-center gap-1.5 text-muted-foreground group-hover/model-trigger:text-foreground group-data-pressed/model-trigger:text-foreground group-data-popup-open/model-trigger:text-foreground",
          // A word space after the model name: the regular trigger's gap is wider than one.
          size === "sm" && "-ms-0.5",
        )}
      >
        {localizedWord ? (
          <span data-composer-control-label className="max-w-24 truncate">
            {localizedWord}
          </span>
        ) : glyph ? (
          <EffortGlyph count={glyph.count} filled={glyph.filled} size={size} />
        ) : null}
        {fast || display.ultracode ? (
          <FastBolt ultra={display.ultracode || display.speedLabel === "Ultrafast"} />
        ) : null}
        {contextWindow ? (
          <span
            // A label, so icon-only footers drop it; compacted rows drop it before the model.
            data-composer-control-label
            data-composer-secondary-trait
            className="max-w-24 truncate text-xs"
          >
            {contextWindow}
          </span>
        ) : null}
      </span>
    ),
  };
}

// Row hover fills match the 8px outer rail while px-2 aligns labels with the 16px content rail.
const COLUMN_ROW =
  "flex h-8 w-full shrink-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.075] hover:text-foreground focus-visible:bg-foreground/[0.075] focus-visible:text-foreground disabled:cursor-not-allowed disabled:opacity-64";

/** The levels share one line, so Up and Down step over the group instead of through it. */
function rowOnAdjacentLine(
  rows: ReadonlyArray<HTMLButtonElement>,
  index: number,
  direction: 1 | -1,
): HTMLButtonElement | undefined {
  const groupOf = (row: HTMLButtonElement) => row.closest('[role="radiogroup"]');
  const group = groupOf(rows[index]!);
  for (let i = index + direction; i >= 0 && i < rows.length; i += direction) {
    const row = rows[i]!;
    if (group && groupOf(row) === group) continue;
    const targetGroup = groupOf(row);
    // Up from an option lands on the level that holds the tab stop.
    return (
      (direction === -1 && targetGroup
        ? [...rows].filter((candidate) => groupOf(candidate) === targetGroup)
        : [row]
      ).find((candidate) => candidate.tabIndex === 0) ?? row
    );
  }
  return undefined;
}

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
    event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-effort-row]:not(:disabled)"),
  );
  const index = rows.findIndex((row) => row === event.currentTarget.ownerDocument.activeElement);
  const direction = event.key === "ArrowDown" ? 1 : -1;
  const next = arrow
    ? index === -1
      ? rows[Math.min(rows.length - 1, Math.max(0, index + direction))]
      : rowOnAdjacentLine(rows, index, direction)
    : [...rows.slice(index + 1), ...rows.slice(0, index + 1)].find((row) =>
        row.dataset.effortLevel?.toLowerCase().startsWith(event.key.toLowerCase()),
      );
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
  next.scrollIntoView({ block: "nearest" });
}

const LEVEL_SEGMENT =
  "flex min-h-7 min-w-0 cursor-pointer items-center justify-center rounded-md px-1.5 text-xs whitespace-nowrap text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground aria-checked:bg-popover dark:aria-checked:bg-foreground/[0.14] aria-checked:font-medium aria-checked:text-foreground aria-checked:shadow-xs not-focus-visible:aria-checked:ring-1 not-focus-visible:aria-checked:ring-inset not-focus-visible:aria-checked:ring-border/60 dark:not-focus-visible:aria-checked:ring-white/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50 pointer-coarse:min-h-11";

type EffortChoice = {
  id: string;
  label: string;
  description?: string | undefined;
  isDefault?: boolean | undefined;
};

function EffortSegments(props: {
  control: ColumnControl;
  traits: TraitsSelection;
  locked: boolean;
  disabled?: boolean;
}) {
  const t = useUiTranslation();
  const messages = useMessages();
  const { control, traits, locked, disabled = false } = props;
  const isDisabled = locked || disabled;
  const { descriptor } = control;
  const descriptorLabel = translateOptionText(descriptor.label, t);
  const choices: ReadonlyArray<EffortChoice> =
    control.kind === "boolean"
      ? [
          { id: "off", label: t("Off") },
          { id: "on", label: t("On") },
        ]
      : selectableProviderOptionChoices(control.descriptor).map((choice) => ({
          ...choice,
          label: compactEffortLabel(translateOptionText(choice.label, t)),
        }));
  const value =
    control.kind === "boolean"
      ? control.descriptor.currentValue === true
        ? "on"
        : "off"
      : traits.selectValue(control.descriptor);
  // An "Ultrathink:" prefix selects a level the bar does not offer.
  const selectedIndex = choices.findIndex((choice) => choice.id === value);
  const pick = (id: string) => {
    if (control.kind === "boolean") traits.changeBoolean(descriptor.id, id === "on");
    else traits.changeSelect(control.descriptor, id);
  };
  const equalColumns = choices.length <= 4 && choices.every((choice) => choice.label.length <= 8);
  const selectedChoice = selectedIndex >= 0 ? choices[selectedIndex] : null;
  const radioGroup = (
    <div
      role="radiogroup"
      aria-label={descriptorLabel}
      className={cn(
        "grid gap-0.5 rounded-lg bg-foreground/[0.055] p-0.5",
        control.kind === "boolean" && "shrink-0",
      )}
      style={{
        gridTemplateColumns: equalColumns
          ? `repeat(${choices.length}, minmax(0, 1fr))`
          : choices
              .map((choice) => `minmax(0, ${Math.max(1, choice.label.length / 4)}fr)`)
              .join(" "),
      }}
      onKeyDown={(event) => {
        if (isDisabled || event.altKey || event.ctrlKey || event.metaKey) return;
        const levels = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(
            "[data-effort-level]:not(:disabled)",
          ),
        );
        const index = levels.findIndex(
          (level) => level === event.currentTarget.ownerDocument.activeElement,
        );
        if (index === -1) return;
        // Left off the first level falls through to the picker, which returns to its search.
        const target = {
          ArrowLeft: index > 0 ? index - 1 : undefined,
          ArrowRight: index < levels.length - 1 ? index + 1 : undefined,
          Home: 0,
          End: levels.length - 1,
        }[event.key];
        if (target === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        levels[target]?.focus();
      }}
    >
      {locked ? (
        <p className={cn("col-span-full text-muted-foreground/80 text-xs")} role="presentation">
          {messages(ULTRATHINK_IN_BODY_NOTE)}
        </p>
      ) : null}
      {choices.map((choice, index) => {
        const selected = choice.id === value;
        const hint = choice.description ?? (choice.isDefault ? t("Default") : null);
        const content = (
          <>
            {choice.label}
            {selected && choice.isDefault ? <span className="sr-only">{t("Default")}</span> : null}
          </>
        );
        const button = (
          <button
            key={choice.id}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={isDisabled}
            data-effort-row
            data-effort-level={choice.label}
            // Up and Down move between rows.
            tabIndex={(selectedIndex >= 0 ? selected : index === 0) ? 0 : -1}
            className={cn(LEVEL_SEGMENT, control.kind === "boolean" && "min-h-6.5 px-2.5")}
            onClick={() => pick(choice.id)}
          >
            {content}
          </button>
        );
        return hint ? (
          <SharedTooltipTrigger
            key={choice.id}
            render={button}
            label={hint}
            side="top"
            className="max-w-56"
          />
        ) : (
          button
        );
      })}
    </div>
  );
  if (control.kind === "boolean") {
    return (
      <div className="flex min-h-8 items-center justify-between gap-2 ps-2">
        <span className="min-w-0 truncate text-xs text-muted-foreground">{descriptorLabel}</span>
        {radioGroup}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 px-2 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate font-medium">{descriptorLabel}</span>
        {selectedChoice ? (
          <span className="shrink-0 tabular-nums opacity-80">{selectedChoice.label}</span>
        ) : null}
      </div>
      {radioGroup}
    </div>
  );
}

function EffortLevels(props: { traits: TraitsSelectionInput }) {
  const t = useUiTranslation();
  const traits = useTraitsSelection(props.traits);
  const { effort, others } = columnControls(traits.selectDescriptors, traits.booleanDescriptors);
  if (traits.modelIsUnavailable) {
    return (
      <>
        {traits.descriptors.map((descriptor) => {
          const value = traits.currentLabel(descriptor);
          return value ? (
            <div key={descriptor.id} className="flex h-7 items-center gap-2 px-2 text-xs">
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {translateOptionText(descriptor.label, t)}
              </span>
              <span className="shrink-0 text-muted-foreground">
                {translateOptionText(value, t)}
              </span>
            </div>
          ) : null;
        })}
      </>
    );
  }
  if (!effort && others.length === 0) return null;
  const thinkingToggleOff = others.some(
    (control) =>
      control.kind === "boolean" &&
      control.descriptor.id.toLowerCase().includes("thinking") &&
      control.descriptor.currentValue === false,
  );
  // Ultrathink in the prompt locks the levels; the first option then holds the tab stop.
  const locked =
    effort?.descriptor.id === traits.primarySelectDescriptor?.id && traits.ultrathinkInBodyText;
  return (
    <>
      {effort ? (
        <EffortSegments
          control={effort}
          traits={traits}
          locked={locked}
          disabled={thinkingToggleOff}
        />
      ) : null}
      {others.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          {others.map((control, index) =>
            control.kind === "boolean" ? (
              <OptionSwitchRow
                key={control.descriptor.id}
                descriptor={control.descriptor}
                traits={traits}
                tabStop={(!effort || locked || thinkingToggleOff) && index === 0}
              />
            ) : (
              <OptionMenuRow
                key={control.descriptor.id}
                descriptor={control.descriptor}
                traits={traits}
                tabStop={(!effort || locked || thinkingToggleOff) && index === 0}
              />
            ),
          )}
        </div>
      ) : null}
    </>
  );
}

type TraitsSelection = ReturnType<typeof useTraitsSelection>;

const OPTION_ROW = cn(COLUMN_ROW, "py-1");

/** An option's name, then the choice it opens. */
function OptionRowText(props: { label: string; value: string }) {
  return (
    <>
      <span className="min-w-0 flex-1 truncate">{props.label}</span>
      <span className="min-w-0 max-w-1/2 shrink truncate text-muted-foreground text-xs">
        {props.value}
      </span>
    </>
  );
}

/**
 * One select besides reasoning, such as an agent's session mode. It names the current choice and
 * opens the rest above the row.
 */
function OptionMenuRow(props: {
  descriptor: SelectDescriptor;
  traits: TraitsSelection;
  /** Holds the column's tab stop when the model has no levels. */
  tabStop: boolean;
}) {
  const t = useUiTranslation();
  const { descriptor, traits } = props;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const descriptorLabel = translateOptionText(descriptor.label, t);
  const choices = selectableProviderOptionChoices(descriptor).map((choice) => ({
    ...choice,
    label: translateOptionText(choice.label, t),
  }));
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
            data-effort-row
            tabIndex={props.tabStop ? 0 : -1}
            aria-label={`${descriptorLabel}: ${current}`}
            className={cn(OPTION_ROW, "data-popup-open:bg-foreground/[0.075]")}
            onKeyDown={(event) => {
              if (event.key !== "ArrowRight") return;
              event.preventDefault();
              event.stopPropagation();
              setOpen(true);
            }}
          />
        }
      >
        <OptionRowText label={descriptorLabel} value={current} />
        <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup
        ref={popupRef}
        side="top"
        align="start"
        sideOffset={6}
        // A full-width popup on phones leaves no room above it, so fall below it.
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
                  <span className="text-muted-foreground/70 text-xs">{t("Default")}</span>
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
  const t = useUiTranslation();
  const gt = useGT();
  const { descriptor, traits } = props;
  const descriptorLabel = translateOptionText(descriptor.label, t);
  const checked = descriptor.currentValue === true;
  return (
    <label className={cn(OPTION_ROW, "has-focus-visible:bg-foreground/[0.075]")}>
      <OptionRowText
        label={descriptorLabel}
        value={checked ? gt({ context: "option state" })`On` : gt({ context: "option state" })`Off`}
      />
      <Switch
        size="sm"
        checked={checked}
        onCheckedChange={(next) => traits.changeBoolean(descriptor.id, next)}
        aria-label={descriptorLabel}
        data-effort-row
        tabIndex={props.tabStop ? 0 : -1}
      />
    </label>
  );
}

/**
 * The model picker's settings: the selected model's reasoning levels, then its other options,
 * such as an agent's session mode, one row each.
 */
export function ComposerEffortColumn(props: { traits: TraitsSelectionInput | null }) {
  return (
    <div
      className="flex max-h-64 flex-col gap-1.5 overflow-y-auto overscroll-contain p-2 empty:hidden"
      // Capture, so Up and Down on an option row move rows instead of opening its menu.
      onKeyDownCapture={moveBetweenRows}
    >
      {props.traits ? <EffortLevels traits={props.traits} /> : null}
    </div>
  );
}

const FOOTER_SEGMENT =
  "flex min-h-6.5 cursor-pointer items-center justify-center gap-1 rounded-md px-2 pointer-coarse:min-h-11 text-muted-foreground text-xs outline-none transition-colors duration-150 hover:text-foreground data-checked:bg-popover dark:data-checked:bg-foreground/[0.14] data-checked:font-medium data-checked:text-foreground not-focus-visible:data-checked:ring-1 not-focus-visible:data-checked:ring-inset not-focus-visible:data-checked:ring-border/60 dark:not-focus-visible:data-checked:ring-white/10 data-checked:shadow-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset forced-colors:data-checked:outline-2 forced-colors:data-checked:outline-solid forced-colors:data-checked:-outline-offset-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:data-checked:focus-visible:outline-4 forced-colors:data-checked:focus-visible:outline-double forced-colors:data-checked:focus-visible:-outline-offset-4";

function SpeedSegment(props: {
  checked: boolean;
  label: string;
  speed: ReturnType<typeof getServiceTierSpeed>;
  description?: string | undefined;
  onPick: () => void;
}) {
  const buttonProps = {
    type: "button",
    role: "radio",
    "aria-checked": props.checked,
    "data-checked": props.checked || undefined,
    className: FOOTER_SEGMENT,
    onClick: props.onPick,
  } as const;
  const content = (
    <>
      {props.speed ? <FastBolt ultra={props.speed === "Ultrafast"} /> : null}
      {props.label}
    </>
  );
  if (!props.description) return <button {...buttonProps}>{content}</button>;
  return (
    <SharedTooltipTrigger render={<button {...buttonProps} />} label={props.description}>
      {content}
    </SharedTooltipTrigger>
  );
}

function SpeedControl(props: { traits: TraitsSelectionInput }) {
  const t = useUiTranslation();
  const messages = useMessages();
  const traits = useTraitsSelection(props.traits);
  const { speedSelect, fastToggle, ultraToggle } = splitSpeed(
    traits.selectDescriptors,
    traits.booleanDescriptors,
  );
  if (traits.modelIsUnavailable || (!speedSelect && !fastToggle && !ultraToggle)) return null;
  const { effort, others } = columnControls(traits.selectDescriptors, traits.booleanDescriptors);
  const hasEffortAbove = effort !== null || others.length > 0;
  const ultra = ultraToggle?.currentValue === true;
  const resetUltra = ultraToggle ? [{ id: ultraToggle.id, value: false }] : [];
  const standardTier =
    speedSelect?.options.find((option) => option.isDefault) ?? speedSelect?.options[0];
  const rawLabel = speedSelect?.label ?? fastToggle?.label ?? ultraToggle?.label;
  const label = rawLabel ? translateOptionText(rawLabel, t) : undefined;
  return (
    // A labelled row, like the other option rows above it; owns the top border when no effort rows sit above.
    <div className={cn("px-2 pb-2", !hasEffortAbove && "border-t border-border/60 pt-2")}>
      <div className="flex min-h-8 items-center justify-between gap-2 ps-2">
        {label ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground">{label}</span>
        ) : null}
        <div
          role="radiogroup"
          aria-label={label}
          className="flex shrink-0 gap-0.5 rounded-lg bg-foreground/[0.055] p-0.5"
        >
          {speedSelect
            ? selectableProviderOptionChoices(speedSelect).map((option) => (
                <SpeedSegment
                  key={option.id}
                  checked={!ultra && option.id === traits.selectValue(speedSelect)}
                  label={translateOptionText(option.label, t)}
                  speed={getServiceTierSpeed(option.id)}
                  description={option.description}
                  onPick={() =>
                    traits.changeOptions([{ id: speedSelect.id, value: option.id }, ...resetUltra])
                  }
                />
              ))
            : (fastToggle ? [false, true] : [false]).map((value) => (
                <SpeedSegment
                  key={String(value)}
                  checked={!ultra && (fastToggle?.currentValue === true) === value}
                  speed={value ? "Fast" : null}
                  label={t(value ? "Fast" : "Standard")}
                  onPick={() =>
                    traits.changeOptions([
                      ...(fastToggle ? [{ id: fastToggle.id, value }] : []),
                      ...resetUltra,
                    ])
                  }
                />
              ))}
          {ultraToggle ? (
            <SpeedSegment
              checked={ultra}
              speed="Ultrafast"
              label={messages(msg("Ultrafast"))}
              description={ultraToggle.label}
              onPick={() =>
                traits.changeOptions([
                  { id: ultraToggle.id, value: true },
                  ...(fastToggle ? [{ id: fastToggle.id, value: false }] : []),
                  ...(speedSelect && standardTier
                    ? [
                        {
                          id: speedSelect.id,
                          value: standardTier.id,
                        },
                      ]
                    : []),
                ])
              }
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Permissions change rarely, so the footer names the mode and nests the choice in a menu. */
function PermissionsMenu(props: {
  runtimeMode: RuntimeMode;
  options: ReadonlyArray<RuntimeModeOption>;
  onChange: (mode: RuntimeMode) => void;
}) {
  const t = useUiTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const current = props.options.find((option) => option.mode === props.runtimeMode);
  if (!current) return null;
  const CurrentIcon = current.icon;
  return (
    <Menu
      open={menuOpen}
      onOpenChange={setMenuOpen}
      onOpenChangeComplete={(open) => {
        if (open) focusCheckedPermission(triggerRef.current);
      }}
    >
      <MenuTrigger
        render={
          <button
            ref={triggerRef}
            type="button"
            data-composer-permissions-trigger
            aria-label={t("Permissions: {name}", { name: t(current.label) })}
            className="flex min-h-6.5 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-muted-foreground text-xs pointer-coarse:min-h-11 outline-none transition-colors hover:bg-foreground/[0.075] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-foreground/[0.075] data-popup-open:text-foreground"
          />
        }
      >
        <CurrentIcon aria-hidden="true" className="size-3.5" />
        {t(current.label)}
        <ChevronUpIcon aria-hidden="true" className="size-3 opacity-70" />
      </MenuTrigger>
      <MenuPopup
        side="top"
        align="end"
        {...composerFloatingLayerProps}
        onBlur={(event) => {
          // Base UI skips focus-out dismissal when focus returns to the pre-open trigger.
          if (
            event.relatedTarget instanceof Node &&
            !event.currentTarget.contains(event.relatedTarget) &&
            !triggerRef.current?.contains(event.relatedTarget)
          ) {
            setMenuOpen(false);
          }
        }}
        onKeyDown={(event) => {
          const modified = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
          if (event.key !== "Tab" || modified) return;
          // Tab past the last footer item hits the popover's guard and focuses its trigger.
          event.preventDefault();
          setMenuOpen(false);
          triggerRef.current?.focus();
        }}
      >
        <ComposerPermissionsSection
          runtimeMode={props.runtimeMode}
          runtimeModeOptions={props.options}
          onRuntimeModeChange={props.onChange}
        />
      </MenuPopup>
    </Menu>
  );
}

/**
 * The model picker's footer: speed keeps its own row when the model has it, and the status bar
 * below pairs remaining usage on the left with permissions on the right.
 */
export function ComposerPickerFooter(
  props: { traits: TraitsSelectionInput | null } & (
    | {
        runtimeMode: RuntimeMode;
        runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
        onRuntimeModeChange: (mode: RuntimeMode) => void;
      }
    | {
        runtimeMode?: never;
        runtimeModeOptions?: never;
        onRuntimeModeChange?: never;
      }
  ),
) {
  const picker = use(DockedPickerContext);
  const showStatusRow = Boolean(picker.usage) || props.runtimeMode !== undefined;
  return (
    <div className="flex shrink-0 flex-col empty:hidden">
      {props.traits ? <SpeedControl traits={props.traits} /> : null}
      {showStatusRow ? (
        <div className="hidden min-h-9 items-center justify-between gap-2 border-t border-border/50 bg-foreground/[0.02] px-2 py-1.5 has-[>*:not(:empty)]:flex">
          <div className="min-w-0 empty:hidden">{picker.usage}</div>
          {props.runtimeMode === undefined ? null : (
            <div className="ms-auto flex min-w-0 shrink-0 items-center empty:hidden">
              <PermissionsMenu
                runtimeMode={props.runtimeMode}
                options={props.runtimeModeOptions}
                onChange={props.onRuntimeModeChange}
              />
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
