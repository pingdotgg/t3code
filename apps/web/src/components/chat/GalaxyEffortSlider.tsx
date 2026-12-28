import { useGT, useMessages } from "gt-react";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef } from "react";

import { useTheme } from "../../hooks/useTheme";
import { GalaxyEffortCanvas } from "./galaxyEffortCanvas";
import {
  GALAXY_EFFORT_LABELS,
  GALAXY_STAR_PATH,
  galaxyEffortStops,
  namedGalaxyEffortLevel,
} from "./galaxyEffortLevels";
import "./galaxyEffort.css";

export interface GalaxyEffortOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly isDefault?: boolean | undefined;
}

function GalaxyStarIcon() {
  return (
    <svg aria-hidden="true" viewBox="260 265 504 480" data-gx-ico="">
      <path d={GALAXY_STAR_PATH} />
    </svg>
  );
}

/** Single-row 32px galaxy reasoning effort slider backed by a 5-tier starfield and Canvas 2D FX. */
export function GalaxyEffortSlider({
  ariaLabel,
  options,
  value,
  disabled,
  onChange,
}: {
  readonly ariaLabel: string;
  readonly options: readonly GalaxyEffortOption[];
  readonly value: string | undefined;
  readonly disabled: boolean;
  readonly onChange: (id: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const appearance = resolvedTheme === "dark" ? "dark" : "light";
  const foundIndex = options.findIndex((option) => option.id === value);
  const shown = foundIndex >= 0;
  const index = Math.max(
    0,
    foundIndex < 0 ? options.findIndex((option) => option.isDefault) : foundIndex,
  );
  const choice = options[index];
  const stops = galaxyEffortStops(options);
  const level = stops[index] ?? 0;
  const namedLevel = namedGalaxyEffortLevel(choice?.id);
  const displayValue = choice
    ? namedLevel !== undefined
      ? messages(GALAXY_EFFORT_LABELS[namedLevel]!)
      : choice.label
    : "";
  const hostRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<GalaxyEffortCanvas | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mount the Canvas 2D starfield engine onto the DOM host
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const renderer = new GalaxyEffortCanvas(host, Number(host.dataset.lv ?? 0));
    engineRef.current = renderer;
    return () => {
      engineRef.current = null;
      renderer.destroy();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drive the Canvas 2D engine when theme or selected effort tier changes
  useEffect(() => {
    engineRef.current?.setAppearance(appearance === "dark");
    engineRef.current?.setValue(level);
  }, [appearance, level]);

  function select(nextIndex: number, focusStop = false) {
    const clamped = Math.min(options.length - 1, Math.max(0, nextIndex));
    const option = options[clamped];
    if (!option) return;
    if (option.id !== value) onChange(option.id);
    if (focusStop) {
      const stopButton =
        hostRef.current?.querySelectorAll<HTMLButtonElement>("[data-gx-stop]")[clamped];
      stopButton?.focus({ preventScroll: true });
    }
  }

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const inset = 22.2;
    const span = Math.max(1, rect.width - 2 * inset);
    const target = 4 * ((event.clientX - rect.left - inset) / span);
    const next =
      options.length > 5
        ? Math.round((Math.min(4, Math.max(0, target)) / 4) * (options.length - 1))
        : stops.reduce(
            (nearest, stop, i) =>
              Math.abs(stop - target) < Math.abs(stops[nearest]! - target) ? i : nearest,
            index,
          );
    select(next, true);
  }

  function handleStopKeyDown(event: KeyboardEvent<HTMLButtonElement>, stopIndex: number) {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
    const next =
      event.key === "ArrowRight"
        ? stopIndex + 1
        : event.key === "ArrowLeft"
          ? stopIndex - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? options.length - 1
              : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    engineRef.current?.wake();
    select(next, true);
  }

  return (
    <div data-gx="" data-mode={appearance} data-lv={level} ref={hostRef}>
      <div data-gx-head="">
        <span data-gx-t="">
          <GalaxyStarIcon />
          <span>{ariaLabel}</span>
        </span>
        <b data-gx-v="">
          {displayValue}
          {choice?.isDefault ? (
            <span className="ms-1 font-normal text-muted-foreground/70 text-2xs">
              {gt({ context: "marks the default option" })`Default`}
            </span>
          ) : null}
        </b>
      </div>
      <div
        data-gx-stage=""
        role="radiogroup"
        aria-label={ariaLabel}
        data-disabled={disabled ? "true" : undefined}
        data-galaxy-effort-slider
        onPointerEnter={() => {
          if (!disabled) engineRef.current?.wake();
        }}
        onPointerDown={(event) => {
          if (disabled || event.button !== 0) return;
          engineRef.current?.wake();
          event.currentTarget.setPointerCapture(event.pointerId);
          movePointer(event);
        }}
        onPointerMove={(event) => {
          if (disabled) return;
          engineRef.current?.wake();
          if (event.currentTarget.hasPointerCapture(event.pointerId)) movePointer(event);
        }}
      >
        <div data-gx-ch="" aria-hidden="true">
          <i data-gx-nb="1" data-an="aur" />
          <i data-gx-nb="2" data-an="aur" />
          {[1, 2, 3, 4, 5].map((layer) => (
            <i key={layer} data-gx-sf={layer} data-an="star" />
          ))}
          <div data-gx-auw="">
            <i data-gx-aur="1" data-an="aur" />
            <i data-gx-aur="2" data-an="aur" />
          </div>
          <div data-gx-rimw="">
            <i data-gx-rim="" data-an="rim" />
          </div>
        </div>
        <canvas aria-hidden="true" />
        <div data-gx-stops="">
          {options.map((option, optionIndex) => {
            const stop = stops[optionIndex] ?? 0;
            const selected = option.id === value;
            const tabStop = shown ? selected : optionIndex === 0;
            const ratio =
              options.length > 5 ? optionIndex / Math.max(1, options.length - 1) : stop / 4;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                tabIndex={disabled ? -1 : tabStop ? 0 : -1}
                data-effort-row
                data-effort-level={option.label}
                data-gx-stop=""
                style={{ left: `calc(22.2px + (100% - 44.4px) * ${ratio})` }}
                onClick={() => {
                  if (disabled) return;
                  engineRef.current?.wake();
                  select(optionIndex);
                }}
                onKeyDown={(event) => handleStopKeyDown(event, optionIndex)}
              >
                <span className="sr-only">
                  {option.label}
                  {option.isDefault
                    ? ` (${gt({ context: "marks the default option" })`Default`})`
                    : ""}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      {choice?.description ? (
        <div data-gx-desc="" className="line-clamp-2">
          {choice.description}
        </div>
      ) : null}
    </div>
  );
}
