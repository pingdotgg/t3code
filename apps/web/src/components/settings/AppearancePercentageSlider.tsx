import { useGT } from "gt-react";
import type { CSSProperties } from "react";

export function AppearancePercentageSlider({
  defaultValue,
  id,
  label,
  max,
  min,
  onValueChange,
  value,
}: {
  defaultValue: number;
  id: string;
  label: string;
  max: number;
  min: number;
  onValueChange: (value: number) => void;
  value: number;
}) {
  const gt = useGT();
  const progress = (value - min) / (max - min);
  const defaultProgress = (defaultValue - min) / (max - min);
  const sliderStyle = {
    "--settings-slider-progress": `${progress * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - progress}rem`,
  } as CSSProperties;
  const defaultMarkerStyle = {
    insetInlineStart: `calc(${defaultProgress * 100}% + ${0.5 - defaultProgress}rem - 1px)`,
  };

  return (
    <div className="w-full space-y-1 text-xs text-foreground sm:w-52">
      <div className="flex items-center justify-between gap-2">
        <span id={`${id}-default`}>{gt`Default: ${{ percent: `${defaultValue}%` }}`}</span>
        <output
          aria-hidden="true"
          className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono font-medium tabular-nums"
          htmlFor={id}
        >
          {value}%
        </output>
      </div>
      <div className="relative h-6">
        <input
          aria-describedby={`${id}-default`}
          aria-label={label}
          aria-valuetext={gt`${{ value }} percent`}
          className="settings-slider appearance-percentage-slider block w-full"
          id={id}
          max={max}
          min={min}
          onChange={(event) => {
            const nextValue = event.currentTarget.valueAsNumber;
            if (Number.isInteger(nextValue) && nextValue >= min && nextValue <= max) {
              onValueChange(nextValue);
            }
          }}
          step={5}
          style={sliderStyle}
          type="range"
          value={value}
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-4 h-1.5 border-s-2 border-current"
          style={defaultMarkerStyle}
        />
      </div>
      <div aria-hidden="true" className="flex justify-between tabular-nums">
        <span>{min}%</span>
        <span>{max}%</span>
      </div>
    </div>
  );
}
