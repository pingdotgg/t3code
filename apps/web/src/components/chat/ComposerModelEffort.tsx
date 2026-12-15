import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  isReasoningControl,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import type { ProviderOptionDescriptor, RuntimeMode } from "@t3tools/contracts";
import type { EffortDisplay } from "@t3tools/contracts/settings";
import { getProviderOptionCurrentLabel } from "@t3tools/shared/model";
import { mSource, msg, T, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, ChevronUpIcon, WorkflowIcon } from "~/lib/appIcons";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";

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
    optionSelects: selects.filter((descriptor) => descriptor !== speedSelect),
    optionToggles: toggles.filter(
      (descriptor) => descriptor !== fastToggle && descriptor !== ultracodeToggle,
    ),
  };
}

type EffortControl =
  | { kind: "select"; descriptor: SelectDescriptor }
  | { kind: "boolean"; descriptor: BooleanDescriptor };

function effortControls(
  selects: ReadonlyArray<SelectDescriptor>,
  toggles: ReadonlyArray<BooleanDescriptor>,
) {
  const { optionSelects, optionToggles } = splitSpeed(selects, toggles);
  const controls: ReadonlyArray<EffortControl> = [
    ...optionSelects.map((descriptor) => ({ kind: "select" as const, descriptor })),
    ...optionToggles.map((descriptor) => ({ kind: "boolean" as const, descriptor })),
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
  const reasoning =
    effortControls(visibility.selectDescriptors, visibility.booleanDescriptors).effort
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
  const fast = display.speedLabel === "Fast" || display.speedLabel === "Ultrafast";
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
        {fast ? <FastBolt ultra={display.speedLabel === "Ultrafast"} /> : null}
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

const OPTION_ROW =
  "flex w-full shrink-0 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-sm text-foreground outline-none hover:bg-foreground/[0.09] focus-visible:bg-foreground/[0.09]";

function handleEffortKeyDown(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
  // Leave the slider and portaled menus to their own keyboard navigation.
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("[data-effort-row]:not(:disabled)"),
  );
  const activeElement = event.currentTarget.ownerDocument.activeElement;
  const index = rows.findIndex((row) => row === activeElement || row === event.target);
  if (index < 0 || rows[index]?.hasAttribute("data-effort-level")) return;
  const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
  next.scrollIntoView({ block: "nearest" });
}

function EffortOptions(props: { traits: TraitsSelectionInput }) {
  const gt = useGT();
  const traits = useTraitsSelection(props.traits);
  const { effort, others } = effortControls(traits.selectDescriptors, traits.booleanDescriptors);
  if (traits.modelIsUnavailable) {
    return (
      <>
        {traits.descriptors.map((descriptor) => {
          const value = traits.currentLabel(descriptor);
          return value ? (
            <div key={descriptor.id}>
              <div className="text-xs font-medium text-muted-foreground">{descriptor.label}</div>
              <div className="pb-1.5 text-xs">{value}</div>
            </div>
          ) : null;
        })}
      </>
    );
  }
  if (!effort && others.length === 0) return <NoEffortRow />;
  // When prompt text owns Ultrathink, the first other option becomes the tab stop.
  const locked =
    effort?.descriptor.id === traits.primarySelectDescriptor?.id && traits.ultrathinkInBodyText;
  return (
    <>
      {effort ? (
        <ReasoningLevels
          key={`${props.traits.provider}:${props.traits.instanceId ?? ""}:${props.traits.model ?? ""}:${effort.descriptor.id}`}
          control={effort}
          traits={traits}
          locked={locked}
        />
      ) : null}
      {others.length > 0 ? (
        <div
          className={cn(
            "-mx-1.5 flex flex-col gap-0.5",
            effort && "mt-2.5 border-t border-track pt-2",
          )}
        >
          {effort ? null : (
            <div className="px-2 pb-0.5 text-xs font-medium text-muted-foreground">
              {gt({ context: "heading for model options" })`Options`}
            </div>
          )}
          {others.map((control, index) =>
            control.kind === "boolean" ? (
              <OptionSwitchRow
                key={control.descriptor.id}
                descriptor={control.descriptor}
                traits={traits}
                tabStop={index === 0}
              />
            ) : (
              <OptionMenuRow
                key={control.descriptor.id}
                descriptor={control.descriptor}
                traits={traits}
                tabStop={index === 0}
              />
            ),
          )}
        </div>
      ) : null}
    </>
  );
}

type TraitsSelection = ReturnType<typeof useTraitsSelection>;

const HEAT_HANDLE_HALF_PX = 16;

const FLAME_OUTER_PATH =
  "M6.2.6c.5 2.3 2.1 3.6 3.3 5.2 1 1.3 1.6 2.6 1.6 4.2 0 3-2.3 5.4-5.1 5.4S.9 13 .9 10.1c0-1.9.9-3.4 2.1-4.5.1 1.2.6 2.1 1.4 2.6C4 5.6 4.8 2.7 6.2.6z";
const FLAME_CORE_PATH =
  "M6.1 8.1c.3 1.1 1 1.7 1.6 2.4.5.6.8 1.2.8 1.9 0 1.4-1.1 2.5-2.4 2.5s-2.4-1.1-2.4-2.5c0-.9.4-1.6 1-2.1.1.6.3 1 .7 1.2-.1-1.2.1-2.4.7-3.4z";

const HEAT_TONGUES = [
  { left: -24, width: 10, height: 20, duration: "1.65s", delay: "-1.0s" },
  { left: -16, width: 13, height: 28, duration: "1.35s", delay: "-0.75s" },
  { left: 2, width: 12, height: 26, duration: "1.2s", delay: "-0.45s" },
  { left: -9, width: 18, height: 36, duration: "1.05s", delay: "-0.25s" },
] as const;

const HEAT_EMBERS = [
  { left: -6, size: 2.5, dx: "-4px", dy: "-26px", duration: "1.35s", delay: "-0.2s", deep: true },
  { left: 2, size: 2, dx: "4px", dy: "-32px", duration: "1.7s", delay: "-1.05s", deep: true },
  { left: -12, size: 2, dx: "-6px", dy: "-24px", duration: "1.2s", delay: "-0.6s", deep: true },
  { left: 5, size: 2.5, dx: "3px", dy: "-28px", duration: "1.55s", delay: "-0.9s", deep: false },
  { left: -16, size: 2, dx: "-3px", dy: "-22px", duration: "1.15s", delay: "-0.4s", deep: false },
  { left: -2, size: 2.5, dx: "-2px", dy: "-34px", duration: "1.85s", delay: "-1.4s", deep: false },
] as const;

function heatPosition(ratio: number) {
  return `calc(${ratio * 100}% + ${HEAT_HANDLE_HALF_PX - HEAT_HANDLE_HALF_PX * 2 * ratio}px)`;
}

function heatFillRightInset(ratio: number) {
  return `calc(${(1 - ratio) * 100}% - ${(1 - ratio) * HEAT_HANDLE_HALF_PX * 2}px)`;
}

function ratioFromPointerX(track: HTMLElement, clientX: number) {
  const rect = track.getBoundingClientRect();
  const usable = Math.max(1, rect.width - HEAT_HANDLE_HALF_PX * 2);
  return Math.min(1, Math.max(0, (clientX - (rect.left + HEAT_HANDLE_HALF_PX)) / usable));
}

function EffortSlider(props: {
  label: string;
  choices: SelectDescriptor["options"];
  value: string;
  locked: boolean;
  onPick: (value: string) => void;
}) {
  const gt = useGT();
  const gradientId = useId();
  const pointerStartRef = useRef<{ pointerId: number; startX: number } | null>(null);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [pendingPick, setPendingPick] = useState<{ fromValue: string; targetId: string } | null>(
    null,
  );
  const { choices, value, locked } = props;
  const max = choices.length - 1;
  // Once the parent's value moves off the one the pick started from, the pick is confirmed (or
  // superseded by another model), so the optimistic target must not outlive it.
  if (pendingPick && pendingPick.fromValue !== value) setPendingPick(null);
  const activeValue = pendingPick && pendingPick.fromValue === value ? pendingPick.targetId : value;
  const selected = choices.findIndex((choice) => choice.id === activeValue);
  const committedIndex = Math.max(0, selected);
  const isDragging = dragRatio !== null;
  const index = dragRatio !== null && max > 0 ? Math.round(dragRatio * max) : committedIndex;
  const current = choices[index];
  if (!current) return <NoEffortRow />;

  const displayRatio = dragRatio ?? (max > 0 ? committedIndex / max : 0);
  const isMax = max > 0 && index === max && (!isDragging || displayRatio >= 1 - 0.5 / max);
  const glowOpacity = Math.max(0, Math.min(1, (displayRatio - 0.12) / 0.88));
  const showDeepEmbers = displayRatio >= 0.58;
  const hasAnyDescription = choices.some((choice) => Boolean(choice.description));
  const label = current.label;
  const description = [
    current.isDefault ? gt({ context: "marks the default option" })`Default` : null,
    current.description,
  ]
    .filter(Boolean)
    .join(" · ");
  const pick = (next: number) => {
    const clamped = Math.min(max, Math.max(0, next));
    const choice = choices[clamped];
    if (choice && choice.id !== activeValue && !locked) {
      setPendingPick({ fromValue: value, targetId: choice.id });
      props.onPick(choice.id);
    }
  };

  const showAllStops =
    choices.length <= 5 && choices.reduce((sum, choice) => sum + choice.label.length, 0) <= 36;
  const visibleStops = choices
    .map((choice, stopIndex) => ({ choice, stopIndex }))
    .filter(({ stopIndex }) => showAllStops || stopIndex === 0 || stopIndex === max);
  const fillClip = `inset(0 ${heatFillRightInset(displayRatio)} 0 0 round 9999px)`;
  const knobLeft = heatPosition(displayRatio);

  return (
    <div className={cn("effort-heat flex flex-col", locked && "opacity-55")}>
      <div className="relative z-10 flex h-5 items-center gap-2 text-xs leading-none">
        <span className="font-medium text-muted-foreground">{props.label}</span>
        {!showAllStops ? (
          <SharedTooltipTrigger
            render={<span className="min-w-0 truncate font-medium text-foreground" />}
            label={description || label}
            className="max-w-44"
          >
            {label}
          </SharedTooltipTrigger>
        ) : null}
        {current.isDefault ? (
          <span className="shrink-0 rounded-full bg-foreground/[0.08] px-1.5 py-0.5 text-2xs font-medium text-foreground/80 dark:bg-white/[0.1]">
            {gt({ context: "marks the default option" })`Default`}
          </span>
        ) : null}
      </div>
      {max > 0 ? (
        <>
          <div
            className={cn(
              "group/slider relative mt-2.5 h-8 touch-none select-none",
              locked ? "cursor-not-allowed" : "cursor-pointer",
            )}
            onPointerDown={(event) => {
              if (locked || !event.isPrimary || event.button !== 0) return;
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              pointerStartRef.current = { pointerId: event.pointerId, startX: event.clientX };
            }}
            onPointerMove={(event) => {
              const start = pointerStartRef.current;
              if (!start || start.pointerId !== event.pointerId || locked) return;
              if (dragRatio === null && Math.abs(event.clientX - start.startX) < 4) return;
              setDragRatio(ratioFromPointerX(event.currentTarget, event.clientX));
            }}
            onPointerUp={(event) => {
              const start = pointerStartRef.current;
              if (!start || start.pointerId !== event.pointerId || !event.isPrimary) return;
              pointerStartRef.current = null;
              const next = Math.round(ratioFromPointerX(event.currentTarget, event.clientX) * max);
              setDragRatio(null);
              pick(next);
            }}
            onPointerCancel={() => {
              pointerStartRef.current = null;
              setDragRatio(null);
            }}
            onLostPointerCapture={() => {
              pointerStartRef.current = null;
              setDragRatio(null);
            }}
          >
            {/* Soft thermal glow behind the heated portion of the pill */}
            <span
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute -inset-y-1 inset-x-0 blur-md ease-out",
                isDragging ? "transition-none" : "transition-[clip-path,opacity] duration-150",
              )}
              style={{ opacity: glowOpacity * 0.65, clipPath: fillClip }}
            >
              <span
                key={committedIndex}
                className="effort-heat-glow absolute inset-0 rounded-full dark:opacity-100"
              />
            </span>

            {/* Radial heat bloom centered on the knob at high/max effort */}
            <span
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute top-1/2 size-0 ease-out",
                isDragging ? "transition-none" : "transition-[left,opacity] duration-150",
              )}
              style={{ left: knobLeft, opacity: isMax ? 1 : glowOpacity * 0.45 }}
            >
              <span
                key={committedIndex}
                className="effort-heat-bloom absolute -top-7 -left-7 size-14 rounded-full"
              />
            </span>

            {/* Flame tongues rising behind the knob at max effort */}
            <span
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute top-1/2 -mt-1 size-0 ease-out",
                isDragging ? "transition-none" : "transition-[left,opacity] duration-150",
                isMax ? "opacity-100" : "opacity-0",
              )}
              style={{ left: knobLeft }}
            >
              {HEAT_TONGUES.map((tongue) => (
                <span
                  key={`${tongue.left}-${committedIndex}`}
                  className="effort-heat-tongue absolute bottom-px origin-bottom"
                  style={{
                    left: tongue.left,
                    width: tongue.width,
                    height: tongue.height,
                    animationDuration: tongue.duration,
                    animationDelay: tongue.delay,
                  }}
                />
              ))}
            </span>

            {/* Rising embers from high effort up through max */}
            <span
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute top-1/2 size-0 ease-out",
                isDragging ? "transition-none" : "transition-[left] duration-150",
              )}
              style={{ left: knobLeft }}
            >
              {HEAT_EMBERS.map((ember) => {
                const visible = isMax || (showDeepEmbers && ember.deep);
                return (
                  <span
                    key={ember.left}
                    className={cn(
                      "absolute transition-opacity duration-300",
                      visible ? "opacity-100" : "opacity-0",
                    )}
                    style={{ left: ember.left, top: -12 }}
                  >
                    <span
                      key={committedIndex}
                      className="effort-heat-ember block rounded-full"
                      style={
                        {
                          width: ember.size,
                          height: ember.size,
                          marginLeft: -ember.size / 2,
                          marginTop: -ember.size / 2,
                          animationDuration: ember.duration,
                          animationDelay: ember.delay,
                          "--eh-dx": ember.dx,
                          "--eh-dy": ember.dy,
                        } as CSSProperties
                      }
                    />
                  </span>
                );
              })}
            </span>

            {/* Recessed pill track + stop dots + thermal gradient fill */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 overflow-hidden rounded-full bg-foreground/[0.08] dark:bg-white/[0.09]"
            >
              {choices.map((choice, stopIndex) => (
                <span
                  key={choice.id}
                  style={{ left: heatPosition(stopIndex / max) }}
                  className="absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/28 dark:bg-white/25"
                />
              ))}
              <span
                className={cn(
                  "effort-heat-fill absolute inset-0 rounded-full ease-out",
                  isDragging ? "transition-none" : "transition-[clip-path] duration-150",
                )}
                style={{ clipPath: fillClip }}
              >
                {choices.map((choice, stopIndex) => (
                  <span
                    key={choice.id}
                    style={{ left: heatPosition(stopIndex / max) }}
                    className="absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/25 mix-blend-multiply"
                  />
                ))}
              </span>
            </span>

            {/* Interactive slider knob: white circle below max, white flame with molten heart at max */}
            <span
              role="slider"
              tabIndex={locked ? -1 : 0}
              aria-label={props.label}
              aria-valuemin={0}
              aria-valuemax={max}
              aria-valuenow={index}
              aria-valuetext={label}
              aria-description={description || undefined}
              aria-orientation="horizontal"
              aria-disabled={locked || undefined}
              data-effort-level={locked ? undefined : ""}
              data-effort-row={locked ? undefined : ""}
              className={cn(
                "group/thumb absolute top-1/2 grid size-7 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full outline-none ease-out focus-visible:scale-110",
                isDragging ? "transition-none" : "transition-[left,transform] duration-150",
              )}
              style={{ left: knobLeft }}
              onKeyDown={(event) => {
                if (locked || event.altKey || event.ctrlKey || event.metaKey) return;
                let next: number | null = null;
                if (event.key === "ArrowRight" || event.key === "ArrowUp") next = index + 1;
                else if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = index - 1;
                else if (event.key === "PageUp") next = index + 2;
                else if (event.key === "PageDown") next = index - 2;
                else if (event.key === "Home") next = 0;
                else if (event.key === "End") next = max;
                if (next === null) return;
                event.preventDefault();
                event.stopPropagation();
                pick(next);
              }}
            >
              <span aria-hidden="true" className="relative grid place-items-center">
                <span
                  className={cn(
                    "col-start-1 row-start-1 block h-6 w-4.5 origin-bottom transition-[transform,opacity] duration-150 ease-out",
                    isMax ? "scale-100 opacity-100" : "scale-50 opacity-0",
                  )}
                >
                  <svg
                    key={committedIndex}
                    aria-hidden="true"
                    viewBox="0 0 12 16"
                    className="effort-heat-flame size-full overflow-visible drop-shadow-xs"
                  >
                    <defs>
                      <linearGradient
                        id={`${gradientId}-molten`}
                        x1="0"
                        y1="15"
                        x2="0"
                        y2="8"
                        gradientUnits="userSpaceOnUse"
                      >
                        <stop offset="0" stopColor="var(--eh-2)" />
                        <stop offset="1" stopColor="var(--eh-1)" />
                      </linearGradient>
                    </defs>
                    <path d={FLAME_OUTER_PATH} fill="currentColor" className="text-white" />
                    <path d={FLAME_CORE_PATH} fill={`url(#${gradientId}-molten)`} />
                  </svg>
                </span>
                <span
                  className={cn(
                    "col-start-1 row-start-1 size-6 rounded-full bg-white shadow-sm transition-transform duration-150 ease-out group-focus-visible/thumb:ring-2 group-focus-visible/thumb:ring-inset group-focus-visible/thumb:ring-ring",
                    isMax ? "scale-0" : "scale-100",
                  )}
                />
              </span>
            </span>
          </div>

          <div aria-hidden="true" className="relative mt-1.5 h-4 select-none">
            {visibleStops.map(({ choice, stopIndex }) => {
              const active = stopIndex === index;
              const isFirst = stopIndex === 0;
              const isLast = stopIndex === max;
              return (
                <span
                  key={choice.id}
                  style={
                    isFirst
                      ? { left: 0 }
                      : isLast
                        ? { right: 0 }
                        : { left: heatPosition(stopIndex / max) }
                  }
                  onClick={() => pick(stopIndex)}
                  className={cn(
                    "absolute top-0 inline-flex items-center gap-1 whitespace-nowrap font-medium text-2xs leading-4 transition-colors duration-150",
                    !isFirst && !isLast && "-translate-x-1/2",
                    locked ? "cursor-not-allowed" : "cursor-pointer",
                    active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {isLast ? (
                    <svg
                      aria-hidden="true"
                      width="9"
                      height="12"
                      viewBox="0 0 12 16"
                      className="shrink-0 overflow-visible"
                    >
                      <defs>
                        <linearGradient
                          id={`${gradientId}-stop-flame`}
                          x1="0"
                          y1="16"
                          x2="0"
                          y2="1"
                          gradientUnits="userSpaceOnUse"
                        >
                          <stop offset="0" stopColor="var(--eh-3)" />
                          <stop offset="0.55" stopColor="var(--eh-2)" />
                          <stop offset="1" stopColor="var(--eh-1)" />
                        </linearGradient>
                      </defs>
                      <g className={isMax ? "effort-heat-flame" : undefined}>
                        <path
                          d={FLAME_OUTER_PATH}
                          fill="currentColor"
                          className={cn(
                            "text-muted-foreground/65 transition-opacity duration-200",
                            isMax ? "opacity-0" : "opacity-100",
                          )}
                        />
                        <path
                          d={FLAME_OUTER_PATH}
                          fill={`url(#${gradientId}-stop-flame)`}
                          className={cn(
                            "transition-opacity duration-200",
                            isMax ? "opacity-100" : "opacity-0",
                          )}
                        />
                        <path
                          d={FLAME_CORE_PATH}
                          fill="var(--eh-f0)"
                          className={cn(
                            "transition-opacity duration-200",
                            isMax ? "opacity-100" : "opacity-0",
                          )}
                        />
                      </g>
                    </svg>
                  ) : null}
                  {choice.label}
                  {choice.isDefault ? (
                    <span className="size-1 rounded-full bg-muted-foreground/70" />
                  ) : null}
                </span>
              );
            })}
          </div>
        </>
      ) : null}
      {hasAnyDescription ? (
        <p
          className={cn(
            "mt-2 flex h-7 items-center rounded-md bg-foreground/[0.04] px-2.5 text-2xs text-muted-foreground transition-opacity duration-150 dark:bg-white/[0.04]",
            !current.description && "opacity-0",
          )}
        >
          <span className="truncate">{current.description || "\u00A0"}</span>
        </p>
      ) : null}
    </div>
  );
}

function ReasoningLevels(props: {
  control: EffortControl;
  traits: TraitsSelection;
  locked: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { control, traits, locked } = props;
  if (control.kind === "boolean") {
    return (
      <EffortSlider
        label={control.descriptor.label}
        choices={[
          { id: "off", label: gt({ context: "option state" })`Off` },
          { id: "on", label: gt({ context: "option state" })`On` },
        ]}
        value={control.descriptor.currentValue === true ? "on" : "off"}
        locked={false}
        onPick={(value) => traits.changeBoolean(control.descriptor.id, value === "on")}
      />
    );
  }
  const { descriptor } = control;
  const value = traits.selectValue(descriptor);
  const choices = selectableProviderOptionChoices(descriptor);
  // A prompt can own a level outside the selectable range. Let users slide back to any regular level.
  if (value && !choices.some((choice) => choice.id === value)) {
    const currentLabel = value === "ultrathink" ? "Ultrathink" : value;
    choices.push({ id: value, label: currentLabel });
  }
  return (
    <>
      <EffortSlider
        label={descriptor.label}
        choices={choices}
        value={value}
        locked={locked}
        onPick={(next) => traits.changeSelect(descriptor, next)}
      />
      {locked ? (
        <div className="mt-2 text-xs text-muted-foreground">
          {messages(ULTRATHINK_IN_BODY_NOTE)}
        </div>
      ) : null}
    </>
  );
}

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
 * opens the rest in a separate menu, so any number of options leaves the levels in place.
 */
function OptionMenuRow(props: {
  descriptor: SelectDescriptor;
  traits: TraitsSelection;
  /** Holds the section's tab stop when the model has no levels. */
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
            data-effort-row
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
        // Fall below or above when the menu does not fit on the side.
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
        data-effort-row
        tabIndex={props.tabStop ? 0 : -1}
      />
    </label>
  );
}

function NoEffortRow() {
  const gt = useGT();
  return (
    <div className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
      <span className="font-medium">{gt({
        context: "heading for reasoning effort levels",
      })`Effort`}</span>
      <span>
        <T>No effort levels</T>
      </span>
    </div>
  );
}

export function ComposerEffortSection(props: { traits: TraitsSelectionInput | null }) {
  return (
    <div
      className="overflow-hidden px-3.5 py-3"
      // Capture, so Up and Down on an option row move rows instead of opening its menu.
      onKeyDownCapture={handleEffortKeyDown}
    >
      {props.traits ? <EffortOptions traits={props.traits} /> : <NoEffortRow />}
    </div>
  );
}

const FOOTER_SEGMENT =
  "flex h-6 cursor-pointer items-center justify-center gap-1 rounded-full px-2.5 text-muted-foreground text-xs font-medium outline-none transition-[background-color,color,box-shadow] duration-150 hover:text-foreground data-checked:bg-card data-checked:text-foreground data-checked:shadow-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset forced-colors:data-checked:outline-2 forced-colors:data-checked:outline-solid forced-colors:data-checked:-outline-offset-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:data-checked:focus-visible:outline-4 forced-colors:data-checked:focus-visible:outline-double forced-colors:data-checked:focus-visible:-outline-offset-4";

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
      className="flex rounded-full bg-foreground/[0.06] p-0.5"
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
    <div className="flex rounded-full bg-foreground/[0.06] p-0.5">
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
function PermissionsMenu(props: {
  runtimeMode: RuntimeMode;
  options: ReadonlyArray<RuntimeModeOption>;
  onChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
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
            aria-label={gt`Permissions: ${{ mode: current.label }}`}
            className="ms-auto flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-muted-foreground text-xs font-medium outline-none transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-foreground/[0.08] data-popup-open:text-foreground"
          />
        }
      >
        <CurrentIcon aria-hidden="true" className="size-3.5" />
        {current.label}
        <ChevronUpIcon aria-hidden="true" className="size-3" />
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

/** The model picker's footer: speed stays one click away, permissions sit one menu deeper. */
export function ComposerPickerFooter(props: {
  traits: TraitsSelectionInput | null;
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-track bg-foreground/[0.03] px-3 py-2">
      {props.traits ? <SpeedControl traits={props.traits} /> : null}
      {props.traits ? <UltracodeControl traits={props.traits} /> : null}
      <PermissionsMenu
        runtimeMode={props.runtimeMode}
        options={props.runtimeModeOptions}
        onChange={props.onRuntimeModeChange}
      />
    </div>
  );
}
