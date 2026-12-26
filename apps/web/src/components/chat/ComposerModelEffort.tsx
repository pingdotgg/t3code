import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  isReasoningControl,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import { getProviderOptionCurrentLabel } from "@t3tools/shared/model";
import { mSource, msg, T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  type LucideIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ListChecksIcon,
  WorkflowIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, use, useId, useRef, useState } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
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
import type { RuntimeModeOption } from "./ComposerFooterControls";
import { composerFloatingLayerProps } from "./composerEventScope";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  RuntimeModeLimitsTargetContext,
  useProviderRuntimeModeLimits,
} from "../../state/runtimeModeLimits";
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

/** Service tiers, Claude's Fast mode, and Ultracode sit in the footer. */
function splitSpeed(
  selects: ReadonlyArray<SelectDescriptor>,
  toggles: ReadonlyArray<BooleanDescriptor>,
) {
  const speedSelect = selects.find((descriptor) => descriptor.id === "serviceTier") ?? null;
  const fastToggle = toggles.find((descriptor) => descriptor.id === "fastMode") ?? null;
  const ultracodeToggle = toggles.find((descriptor) => descriptor.id === "ultracode") ?? null;
  return {
    speedSelect,
    fastToggle,
    ultracodeToggle,
    columnSelects: selects.filter((descriptor) => descriptor !== speedSelect),
    columnToggles: toggles.filter(
      (descriptor) => descriptor !== fastToggle && descriptor !== ultracodeToggle,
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
 * Appearance setting), a bolt for Fast, a workflow icon for Ultracode, and other traits such as a
 * context window.
 */
export function describeComposerEffort(
  traits: TraitsSelectionInput | null,
  effortDisplay: EffortDisplay,
  size: ComposerControlSize,
  resolve: MessageResolver = mSource,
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
  const fast = display.speedIcon !== null;
  // Agent options such as modes live in the picker; the trigger adds only the context window.
  const contextWindow =
    visibility.contextWindowDescriptor &&
    getProviderOptionCurrentLabel(
      visibility.contextWindowDescriptor,
      modelSelection,
      traits.reportedModelSelection,
    );
  if (!word && !glyph && !fast && !display.ultracode && !contextWindow)
    return { suffix: null, detail: display.label };
  return {
    detail: display.label,
    suffix: (
      <span
        className={cn(
          "flex shrink-0 items-center gap-1.5 text-muted-foreground group-hover/model-trigger:text-foreground group-data-pressed/model-trigger:text-foreground group-data-popup-open/model-trigger:text-foreground",
          // A word space after the model name: the regular trigger's gap is wider than one.
          size === "sm" && "-ms-0.5",
        )}
      >
        {word ? (
          <span data-composer-control-label className="max-w-24 truncate">
            {word}
          </span>
        ) : glyph ? (
          <EffortGlyph count={glyph.count} filled={glyph.filled} size={size} />
        ) : null}
        {display.speedIcon ? <FastBolt ultra={display.speedIcon === "ultrafast"} /> : null}
        {display.ultracode ? (
          <WorkflowIcon aria-hidden="true" data-composer-control-icon className="size-3" />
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

const COLUMN_ROW =
  "flex h-8 w-full shrink-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-sm text-foreground outline-none hover:bg-foreground/[0.09] focus-visible:bg-foreground/[0.09] disabled:cursor-not-allowed disabled:opacity-64";
const COLUMN_LABEL = "px-2 pt-1.5 pb-1 font-medium text-muted-foreground text-xs";

function PickerSlider(props: {
  label: string;
  stops: ReadonlyArray<{
    label: string;
    icon?: LucideIcon;
    disabledReason?: string;
    description?: string | undefined;
  }>;
  index: number;
  onChange: (index: number) => void;
  locked?: boolean;
  permission?: boolean;
  descriptionId?: string;
  onConfirm?: (() => void) | undefined;
}) {
  const sliderRef = useRef<HTMLInputElement>(null);
  const { stops, index, permission } = props;
  const shown = stops[index];
  if (!stops.length) return null;
  const progress = index / Math.max(1, stops.length - 1);
  return (
    <div className={cn("relative", props.locked && "opacity-60")}>
      <div className="relative flex h-7 items-center justify-between rounded-full bg-foreground/[0.055] px-0.5 ring-1 ring-inset ring-border/70 has-focus-visible:ring-2 has-focus-visible:ring-ring">
        {shown ? (
          <span
            aria-hidden="true"
            className={cn(
              "absolute inset-y-0 start-0 rounded-full bg-linear-to-r",
              permission ? "from-warning/5 to-warning/35" : "from-primary/5 to-primary/30",
            )}
            style={{ width: `calc(${progress * 100}% + ${(1 - progress) * 1.75}rem)` }}
          />
        ) : null}
        {stops.map(({ label, icon: Icon, disabledReason }, i) => (
          <span
            key={label}
            aria-hidden="true"
            className={cn(
              "relative flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground",
              index === i && "bg-foreground text-background shadow-sm",
              disabledReason && "opacity-40",
            )}
          >
            {Icon ? (
              <Icon aria-hidden="true" className="size-3.5" />
            ) : index === i ? null : (
              <span className="size-1 rounded-full bg-current opacity-50" />
            )}
          </span>
        ))}
        <input
          ref={sliderRef}
          type="range"
          min={0}
          max={stops.length - 1}
          value={Math.max(0, index)}
          disabled={props.locked || stops.length < 2}
          aria-label={props.label}
          aria-valuetext={shown?.label ?? props.label}
          aria-describedby={props.descriptionId}
          data-effort-row={!permission || undefined}
          data-effort-level={!permission || undefined}
          className="absolute inset-x-0.5 inset-y-0 h-full w-[calc(100%-0.25rem)] cursor-pointer appearance-none opacity-0 disabled:cursor-not-allowed [&::-webkit-slider-thumb]:size-6 [&::-webkit-slider-thumb]:appearance-none [&::-moz-range-thumb]:size-6"
          onChange={(event) => props.onChange(event.currentTarget.valueAsNumber)}
          onKeyDown={(event) => {
            if (
              !permission &&
              event.key.length === 1 &&
              event.key.trim() &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey &&
              !event.nativeEvent.isComposing
            ) {
              const key = event.key.toLowerCase();
              for (let offset = 1; offset <= stops.length; offset++) {
                const next = (index + offset) % stops.length;
                if (stops[next]?.label.toLowerCase().startsWith(key)) {
                  event.preventDefault();
                  event.stopPropagation();
                  props.onChange(next);
                  return;
                }
              }
            }
            if (
              (event.key === "Enter" || event.key === " ") &&
              !event.altKey &&
              !event.ctrlKey &&
              !event.metaKey
            ) {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) props.onConfirm?.();
            }
          }}
        />
      </div>
      {!permission && (
        <div className="mt-1 flex h-4 items-center justify-between gap-1 px-0.5">
          {stops.map((stop, i) => (
            <SharedTooltipTrigger
              key={stop.label}
              label={stop.description ?? stop.label}
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={props.locked}
                  className={cn(
                    "cursor-pointer truncate text-muted-foreground hover:text-foreground disabled:cursor-not-allowed",
                    stops.length > 6 ? "text-2xs" : "text-xs",
                    index === i && "font-medium text-foreground",
                  )}
                  onClick={() => {
                    props.onChange(i);
                    sliderRef.current?.focus({ preventScroll: true });
                  }}
                />
              }
            >
              {stop.label}
            </SharedTooltipTrigger>
          ))}
        </div>
      )}
    </div>
  );
}

function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
  if (
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.nativeEvent.isComposing ||
    (!arrow && (event.key.length !== 1 || event.key === " "))
  )
    return;
  // An option's side menu is a React child here, but it moves through its own items.
  if (!event.currentTarget.contains(event.target as Node)) return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("[data-effort-row]:not(:disabled)"),
  );
  const index = rows.findIndex((row) => row === event.currentTarget.ownerDocument.activeElement);
  if (index < 0 || rows.length < 2) return;
  const nextLevel = (key: string) =>
    [...rows.slice(index + 1), ...rows.slice(0, index + 1)].find((row) =>
      row.dataset.effortLevel?.toLowerCase().startsWith(key.toLowerCase()),
    );
  // The typed letter goes first, so a translated level is found by its own first letter.
  const next = arrow
    ? rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)))]
    : (nextLevel(event.key) ?? nextLevel(surfaceShortcutKey(event.nativeEvent) ?? event.key));
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
  next.scrollIntoView({ block: "nearest" });
}

function EffortLevels(props: { traits: TraitsSelectionInput }) {
  const traits = useTraitsSelection(props.traits);
  const { effort, others } = columnControls(traits.selectDescriptors, traits.booleanDescriptors);
  if (traits.modelIsUnavailable) {
    return (
      <>
        {traits.descriptors.map((descriptor) => {
          const value = traits.currentLabel(descriptor);
          return value ? (
            <div key={descriptor.id}>
              <div className={COLUMN_LABEL}>{descriptor.label}</div>
              <div className="px-2 pb-1.5 text-muted-foreground/80 text-xs">{value}</div>
            </div>
          ) : null;
        })}
      </>
    );
  }
  if (!effort && others.length === 0) return <NoEffortRow />;
  const locked =
    effort?.descriptor.id === traits.primarySelectDescriptor?.id && traits.ultrathinkInBodyText;
  return (
    <>
      {effort ? <EffortSlider control={effort} traits={traits} locked={locked} /> : null}
      {others.length > 0 ? (
        <div
          className={cn("flex flex-col gap-0.5", effort && "mt-1 border-t border-border/70 pt-1")}
        >
          {others.map((control) =>
            control.kind === "boolean" ? (
              <OptionSwitchRow
                key={control.descriptor.id}
                descriptor={control.descriptor}
                traits={traits}
              />
            ) : (
              <OptionMenuRow
                key={control.descriptor.id}
                descriptor={control.descriptor}
                traits={traits}
              />
            ),
          )}
        </div>
      ) : null}
    </>
  );
}

type TraitsSelection = ReturnType<typeof useTraitsSelection>;

function EffortSlider(props: { control: ColumnControl; traits: TraitsSelection; locked: boolean }) {
  const gt = useGT();
  const messages = useMessages();
  const picker = use(DockedPickerContext);
  const { descriptor } = props.control;
  if (descriptor.type === "boolean") {
    return (
      <PickerSlider
        label={descriptor.label}
        stops={[
          { label: gt({ context: "option state" })`Off` },
          { label: gt({ context: "option state" })`On` },
        ]}
        index={descriptor.currentValue === true ? 1 : 0}
        onChange={(index) => props.traits.changeBoolean(descriptor.id, index === 1)}
        onConfirm={picker.onRequestClose}
      />
    );
  }
  const value = props.traits.selectValue(descriptor);
  const choices = selectableProviderOptionChoices(descriptor);
  return (
    <>
      {props.locked ? (
        <div className="mb-1 text-xs text-muted-foreground">
          {messages(ULTRATHINK_IN_BODY_NOTE)}
        </div>
      ) : null}
      <PickerSlider
        label={descriptor.label}
        stops={choices}
        index={choices.findIndex((choice) => choice.id === value)}
        locked={props.locked}
        onChange={(index) => {
          const choice = choices[index];
          if (!props.locked && choice) props.traits.changeSelect(descriptor, choice.id);
        }}
        onConfirm={picker.onRequestClose}
      />
    </>
  );
}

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

/**
 * One select besides reasoning, such as an agent's session mode. It names the current choice and
 * opens the rest beside the column, so any number of options leaves the levels in place.
 */
function OptionMenuRow(props: { descriptor: SelectDescriptor; traits: TraitsSelection }) {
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
            data-effort-row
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
                  <span dir="auto" className="truncate">
                    {choice.label}
                  </span>
                  {choice.description ? (
                    <span dir="auto" className="line-clamp-2 text-muted-foreground text-xs">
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
function OptionSwitchRow(props: { descriptor: BooleanDescriptor; traits: TraitsSelection }) {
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
        data-effort-row
      />
    </label>
  );
}

function NoEffortRow() {
  return (
    <div className="flex h-8 items-center px-2 text-muted-foreground text-sm">
      <T>No effort levels</T>
    </div>
  );
}

/** The model picker's effort column: the selected model's levels and its other options. */
export function ComposerEffortColumn(props: { traits: TraitsSelectionInput | null }) {
  const gt = useGT();
  const messages = useMessages();
  const picker = use(DockedPickerContext);
  const visibility = props.traits
    ? getTraitsSectionVisibility({ ...props.traits, resolve: messages })
    : null;
  const controls =
    props.traits && visibility
      ? columnControls(visibility.selectDescriptors, visibility.booleanDescriptors)
      : null;
  return (
    <>
      <div className="shrink-0 px-3 pt-2">
        <div className="flex flex-row-reverse items-center gap-2 text-xs">
          <span dir="auto" className="shrink-0 text-muted-foreground">
            {controls?.effort?.descriptor.label ??
              (controls?.others.length
                ? gt({ context: "heading for model options" })`Options`
                : gt({ context: "heading for reasoning effort levels" })`Effort`)}
          </span>
          {visibility?.modelIsUnavailable ? null : (
            <span dir="auto" className="me-auto min-w-0 truncate font-medium">
              {picker.modelLabel}
            </span>
          )}
        </div>
      </div>
      <div
        className="flex min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain px-3 py-2"
        // Capture, so Up and Down on an option row move rows instead of opening its menu.
        onKeyDownCapture={moveBetweenRows}
      >
        {props.traits ? <EffortLevels traits={props.traits} /> : <NoEffortRow />}
      </div>
    </>
  );
}

const FOOTER_SEGMENT =
  "flex h-6 cursor-pointer items-center justify-center gap-1 px-2 text-muted-foreground text-xs outline-none first:rounded-l-md last:rounded-r-md hover:text-foreground data-checked:bg-input/72 data-checked:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset forced-colors:data-checked:outline-2 forced-colors:data-checked:outline-solid forced-colors:data-checked:-outline-offset-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:data-checked:focus-visible:outline-4 forced-colors:data-checked:focus-visible:outline-double forced-colors:data-checked:focus-visible:-outline-offset-4";

function SpeedSegment(props: {
  checked: boolean;
  label: string;
  /** The untranslated speed name that picks the bolt, when `label` is translated. */
  speed?: string;
  description?: string | undefined;
  onPick: () => void;
}) {
  const speed = props.speed ?? props.label;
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
      {speed === "Fast" || speed === "Ultrafast" ? (
        <FastBolt ultra={speed === "Ultrafast"} />
      ) : null}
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
  const gt = useGT();
  const traits = useTraitsSelection(props.traits);
  const { speedSelect, fastToggle } = splitSpeed(
    traits.selectDescriptors,
    traits.booleanDescriptors,
  );
  if (traits.modelIsUnavailable || (!speedSelect && !fastToggle)) return null;
  return (
    <div
      role="radiogroup"
      aria-label={speedSelect?.label ?? fastToggle?.label}
      className="flex rounded-lg bg-input/40 p-0.5"
    >
      {speedSelect
        ? selectableProviderOptionChoices(speedSelect).map((option) => (
            <SpeedSegment
              key={option.id}
              checked={option.id === traits.selectValue(speedSelect)}
              label={option.label}
              description={option.description}
              onPick={() => traits.changeSelect(speedSelect, option.id)}
            />
          ))
        : fastToggle
          ? ([false, true] as const).map((value) => (
              <SpeedSegment
                key={String(value)}
                checked={(fastToggle.currentValue === true) === value}
                speed={value ? "Fast" : "Standard"}
                label={
                  value
                    ? gt({ context: "response speed" })`Fast`
                    : gt({ context: "response speed" })`Standard`
                }
                onPick={() => traits.changeBoolean(fastToggle.id, value)}
              />
            ))
          : null}
    </div>
  );
}

function UltracodeControl(props: { traits: TraitsSelectionInput }) {
  const traits = useTraitsSelection(props.traits);
  const { ultracodeToggle } = splitSpeed(traits.selectDescriptors, traits.booleanDescriptors);
  if (traits.modelIsUnavailable || !ultracodeToggle) return null;
  const on = ultracodeToggle.currentValue === true;
  return (
    <div className="flex rounded-lg bg-input/40 p-0.5">
      <button
        type="button"
        aria-pressed={on}
        data-checked={on || undefined}
        className={FOOTER_SEGMENT}
        onClick={() => traits.changeBoolean(ultracodeToggle.id, !on)}
      >
        <WorkflowIcon aria-hidden="true" className="size-3" />
        {ultracodeToggle.label}
      </button>
    </div>
  );
}

/** Permissions change rarely, so the footer names the mode and nests the choice in a menu. */
function PermissionSlider(props: {
  runtimeMode: RuntimeMode;
  options: ReadonlyArray<RuntimeModeOption>;
  onConfirm: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const [preview, setPreview] = useState(props.runtimeMode);
  const descriptionId = useId();
  useProviderRuntimeModeLimits(use(RuntimeModeLimitsTargetContext), "picker");
  // Keep the identity, not the position: a refresh can remove or restrict a mode.
  const shown =
    props.options.find((option) => option.mode === preview) ??
    props.options.find((option) => option.mode === props.runtimeMode);
  if (!shown) return null;
  const canConfirm = shown.mode !== props.runtimeMode && shown.disabledReason === undefined;
  const confirm = () => {
    if (canConfirm) props.onConfirm(shown.mode);
  };
  return (
    <div data-composer-permissions className="grid w-68 max-w-[calc(100vw-4rem)] gap-2">
      <div className="text-xs font-medium text-muted-foreground">
        <T>Permissions</T>
      </div>
      <PickerSlider
        permission
        label={gt`Permissions`}
        stops={props.options}
        index={props.options.indexOf(shown)}
        descriptionId={descriptionId}
        onChange={(index) => {
          const option = props.options[index];
          if (option) setPreview(option.mode);
        }}
        onConfirm={confirm}
      />
      <div className="flex min-h-6 items-center justify-between gap-2">
        <span className="text-sm font-medium">{shown.label}</span>
        {canConfirm ? (
          <button
            type="button"
            className="flex cursor-pointer items-center gap-1 rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={confirm}
          >
            <CheckIcon aria-hidden="true" className="size-3" />
            <T>Confirm</T>
          </button>
        ) : null}
      </div>
      <span id={descriptionId} className="min-h-8 text-xs leading-4 text-muted-foreground">
        {shown.disabledReason ?? shown.description}
      </span>
    </div>
  );
}

function PermissionsMenu(props: {
  runtimeMode: RuntimeMode;
  options: ReadonlyArray<RuntimeModeOption>;
  onChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const [menuOpen, setMenuOpen] = useState(false);
  const current = props.options.find((option) => option.mode === props.runtimeMode);
  if (!current) return null;
  const CurrentIcon = current.icon;
  return (
    <Popover open={menuOpen} onOpenChange={setMenuOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-composer-permissions-trigger
            aria-label={gt`Permissions: ${{ mode: current.label }}`}
            className="ms-auto flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-muted-foreground text-xs outline-none hover:bg-foreground/[0.09] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-foreground/[0.09] data-popup-open:text-foreground"
          />
        }
      >
        <CurrentIcon
          aria-hidden="true"
          className={cn(
            "size-3.5",
            current.mode === "full-access"
              ? "text-warning"
              : current.mode === "approval-required" && "text-success",
          )}
        />
        {current.label}
        <ChevronUpIcon aria-hidden="true" className="size-3" />
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" padding="compact" {...composerFloatingLayerProps}>
        <PermissionSlider
          key={props.runtimeMode}
          runtimeMode={props.runtimeMode}
          options={props.options}
          onConfirm={(mode) => {
            setMenuOpen(false);
            props.onChange(mode);
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}

/** The model picker's footer: speed stays one click away, permissions sit one menu deeper. */
export function ComposerPickerFooter(props: {
  traits: TraitsSelectionInput | null;
  planMode?: boolean | null;
  onPlanModeChange?: (enabled: boolean) => void;
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border/70 bg-muted/40 px-3 py-2">
      {props.traits ? <SpeedControl traits={props.traits} /> : null}
      {props.planMode != null && props.onPlanModeChange ? (
        <div className="flex rounded-lg bg-input/40 p-0.5">
          <button
            type="button"
            aria-pressed={props.planMode}
            data-checked={props.planMode || undefined}
            className={FOOTER_SEGMENT}
            onClick={() => props.onPlanModeChange?.(!props.planMode)}
          >
            <ListChecksIcon aria-hidden="true" className="size-3" />
            {gt`Plan`}
          </button>
        </div>
      ) : null}
      {props.traits ? <UltracodeControl traits={props.traits} /> : null}
      <PermissionsMenu
        runtimeMode={props.runtimeMode}
        options={props.runtimeModeOptions}
        onChange={props.onRuntimeModeChange}
      />
    </div>
  );
}
