import { T, useGT } from "gt-react";
import {
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";

import type { HsvColor } from "../../lib/color";
import { cn } from "../../lib/utils";
import { isPressMove } from "~/lib/pressPointer";

function clamp(value: number) {
  return Math.min(1, Math.max(0, value));
}

function useColorDrag(
  update: (x: number, y: number) => void,
  onInteractionEnd?: () => void,
  focusTarget?: RefObject<HTMLElement | null>,
) {
  const [isDragging, setIsDragging] = useState(false);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const drag = useRef<{
    pointerId: number;
    pointerType: string;
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const grip = drag.current;
    if (!grip || !isPressMove(grip, event)) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const width = bounds.width - grip.width;
    const height = bounds.height - grip.height;
    if (width <= 0 || height <= 0) return;
    update(
      clamp((event.clientX - bounds.left - grip.x) / width),
      clamp((event.clientY - bounds.top - grip.y) / height),
    );
  };
  const stopDragging = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setIsDragging(false);
    onInteractionEnd?.();
  };
  return {
    thumbRef,
    thumbTransition: isDragging
      ? undefined
      : "left 80ms linear, top 80ms linear, background-color 80ms linear",
    handlers: {
      onPointerDown(event: PointerEvent<HTMLDivElement>) {
        if (drag.current || event.button !== 0) return;
        event.preventDefault();
        // Grabbing the thumb keeps the grab point and uses its travel, not the full gradient.
        const thumb =
          event.target === thumbRef.current ? thumbRef.current.getBoundingClientRect() : null;
        drag.current = {
          pointerId: event.pointerId,
          pointerType: event.pointerType,
          x: thumb ? event.clientX - thumb.left : 0,
          y: thumb ? event.clientY - thumb.top : 0,
          width: thumb?.width ?? 0,
          height: thumb?.height ?? 0,
        };
        (focusTarget?.current ?? event.currentTarget).focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        setIsDragging(true);
        if (!thumb) move(event);
      },
      onPointerMove: move,
      onPointerUp: stopDragging,
      onPointerCancel: stopDragging,
      onLostPointerCapture: stopDragging,
    },
  };
}

type ColorControlProps<T> = {
  label: string;
  value: T;
  onChange: (value: T) => void;
  onInteractionEnd?: () => void;
  className?: string;
};

export function ColorSaturationValuePlane({
  label,
  value,
  onChange,
  onInteractionEnd,
  className,
  variant = "inset",
}: ColorControlProps<HsvColor> & { variant?: "inset" | "edge" }) {
  const gt = useGT();
  const instructionsId = useId();
  const saturationRef = useRef<HTMLInputElement>(null);
  const { handlers, thumbRef, thumbTransition } = useColorDrag(
    (x, y) => onChange({ ...value, s: x, v: 1 - y }),
    onInteractionEnd,
    saturationRef,
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>, axis: "s" | "v") => {
    const step = event.shiftKey ? 0.1 : 0.02;
    let nextValue: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowUp":
        nextValue = clamp(value[axis] + step);
        break;
      case "ArrowLeft":
      case "ArrowDown":
        nextValue = clamp(value[axis] - step);
        break;
      case "Home":
        nextValue = 0;
        break;
      case "End":
        nextValue = 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    onChange({ ...value, [axis]: nextValue });
  };

  return (
    <div
      aria-label={gt("{label} saturation and brightness", { label })}
      role="group"
      className={cn(
        "relative cursor-crosshair touch-none overflow-hidden forced-color-adjust-none bg-[linear-gradient(to_top,#000,transparent),linear-gradient(to_right,#fff,transparent)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-2 has-[:focus-visible]:ring-offset-popover",
        variant === "edge" ? "h-36 rounded-none" : "h-32 rounded-lg",
        className,
      )}
      style={{
        backgroundColor: `hsl(${value.h} 100% 50%)`,
      }}
      {...handlers}
    >
      <span id={instructionsId} className="sr-only">
        <T>
          Use arrow keys to adjust the focused value. Hold Shift for larger steps. Use Home and End
          for the minimum and maximum. Press Tab to move between saturation and brightness.
        </T>
      </span>
      {(
        [
          [
            "s",
            gt("{label} saturation", { label }),
            gt("Saturation {value}%", { value: Math.round(value.s * 100) }),
          ],
          [
            "v",
            gt("{label} brightness", { label }),
            gt("Brightness {value}%", { value: Math.round(value.v * 100) }),
          ],
        ] as const
      ).map(([axis, axisLabel, axisValueText]) => (
        <label key={axis} className="contents">
          <input
            ref={axis === "s" ? saturationRef : undefined}
            type="range"
            min={0}
            max={100}
            step="any"
            value={value[axis] * 100}
            aria-label={axisLabel}
            aria-describedby={instructionsId}
            aria-valuetext={`${Math.round(value[axis] * 100)}%`}
            className="peer sr-only"
            onKeyDown={(event) => handleKeyDown(event, axis)}
            onChange={(event) =>
              onChange({ ...value, [axis]: event.currentTarget.valueAsNumber / 100 })
            }
          />
          <span
            aria-hidden
            className="pointer-events-none invisible absolute bottom-2 left-2 z-10 rounded bg-popover forced-color-adjust-auto px-1.5 py-0.5 text-xs text-popover-foreground peer-focus-visible:visible"
          >
            {axisValueText}
          </span>
        </label>
      ))}
      <span
        ref={thumbRef}
        className="absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.4)]"
        style={{
          left: `calc(${value.s} * (100% - 0.75rem) + 0.375rem)`,
          top: `calc(${1 - value.v} * (100% - 0.75rem) + 0.375rem)`,
          transition: thumbTransition,
        }}
      />
    </div>
  );
}

export function ColorHueSlider({
  label,
  value,
  onChange,
  onInteractionEnd,
  className,
}: ColorControlProps<number>) {
  const { handlers, thumbRef, thumbTransition } = useColorDrag(
    (x) => onChange(x * 360),
    onInteractionEnd,
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      onChange(event.key === "Home" ? 0 : 360);
      return;
    }
    if (!["ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    const direction = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : -1;
    onChange((value + direction * step + 360) % 360);
  };

  return (
    <div
      aria-label={label}
      aria-valuemax={360}
      aria-valuemin={0}
      aria-valuenow={Math.round(value)}
      className={cn(
        "relative flex h-6 cursor-pointer touch-none items-center rounded-full outline-none forced-color-adjust-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover",
        className,
      )}
      role="slider"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      {...handlers}
    >
      <span
        aria-hidden
        className="h-2.5 w-full rounded-full bg-[linear-gradient(to_right,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)] shadow-[inset_0_0_0_1px_rgb(0_0_0_/_12%)]"
      />
      <span
        ref={thumbRef}
        className="absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.4)]"
        style={{
          left: `calc(${value / 360} * (100% - 1rem) + 0.5rem)`,
          backgroundColor: `hsl(${value} 100% 50%)`,
          transition: thumbTransition,
        }}
      />
    </div>
  );
}
