import {
  DEFAULT_WORKING_ANIMATION_SIZE_PX,
  MAX_WORKING_ANIMATION_SIZE_PX,
  MIN_WORKING_ANIMATION_SIZE_PX,
  type WorkingAnimationCustomSource,
  type WorkingAnimationSize,
  type WorkingAnimationStyle,
} from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import {
  BrainIcon,
  CheckIcon,
  EyeOffIcon,
  ImagePlusIcon,
  PipetteIcon,
  RotateCcwIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import {
  type ChangeEvent,
  type CSSProperties,
  type FormEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { hexToHsv, hsvToHex, type HsvColor } from "~/lib/color";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { ColorHueSlider, ColorSaturationValuePlane } from "~/components/ui/color-picker";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { WorkingAnimationCanvas } from "./WorkingAnimationCanvas";
import { WorkingAnimationLottie } from "./WorkingAnimationLottie";
import { WORKING_ANIMATION_EXAMPLE_GIFS } from "./workingAnimationExamples";
import {
  type CustomAnimationParseResult,
  isSafeWorkingAnimationImageSrc,
  normalizeWorkingAnimationColor,
  parseCustomAnimationUrl,
  readCustomAnimationFile,
} from "./workingAnimation.logic";

type BuiltinWorkingAnimationStyle = Exclude<WorkingAnimationStyle, "none" | "custom">;
export type ActiveWorkingAnimationStyle = Exclude<WorkingAnimationStyle, "none">;

interface WorkingAnimationOption {
  readonly value: BuiltinWorkingAnimationStyle;
  readonly label: string | Msg;
}

const WORKING_ANIMATION_OPTIONS: ReadonlyArray<WorkingAnimationOption> = [
  {
    value: "sphere",
    label: msg({ context: "working animation style" })`Particle Sphere`,
  },
  {
    value: "blob",
    label: msg({ context: "working animation style" })`Morphing Blobs`,
  },
  {
    value: "chibi",
    label: msg({ context: "working animation style" })`Chibi Cat`,
  },
  {
    value: "helix",
    label: msg({ context: "working animation style" })`Spiral Wave`,
  },
  {
    value: "bot",
    label: msg({ context: "working animation style" })`Companion`,
  },
  {
    value: "orbit",
    label: msg({ context: "working animation style" })`Orbit`,
  },
  {
    value: "bars",
    label: msg({ context: "working animation style" })`Equalizer`,
  },
  {
    value: "dots",
    label: msg({ context: "working animation style" })`Pulse dots`,
  },
  {
    value: "spark",
    label: msg({ context: "working animation style" })`Spark`,
  },
];

export const WORKING_ANIMATION_LABELS: Record<WorkingAnimationStyle, string | Msg> = {
  blob: msg({ context: "working animation style" })`Morphing Blobs`,
  sphere: msg({ context: "working animation style" })`Particle Sphere`,
  chibi: msg({ context: "working animation style" })`Chibi Cat`,
  helix: msg({ context: "working animation style" })`Spiral Wave`,
  bot: msg({ context: "working animation style" })`Companion`,
  orbit: msg({ context: "working animation style" })`Orbit`,
  bars: msg({ context: "working animation style" })`Equalizer`,
  dots: msg({ context: "working animation style" })`Pulse dots`,
  spark: msg({ context: "working animation style" })`Spark`,
  custom: msg({ context: "working animation style" })`Custom`,
  none: msg({ context: "working animation style, disabled" })`Shimmer only`,
};

const WORKING_ANIMATION_SIZE_PRESETS: ReadonlyArray<{
  readonly px: WorkingAnimationSize;
  readonly shortLabel: string | Msg;
  readonly label: string | Msg;
}> = [
  {
    px: 16,
    shortLabel: msg({ context: "short animation size" })`S`,
    label: msg({ context: "animation size" })`Small`,
  },
  {
    px: 20,
    shortLabel: msg({ context: "short animation size" })`M`,
    label: msg({ context: "animation size" })`Medium`,
  },
  {
    px: 28,
    shortLabel: msg({ context: "short animation size" })`L`,
    label: msg({ context: "animation size" })`Large`,
  },
  {
    px: 36,
    shortLabel: msg({ context: "short animation size" })`XL`,
    label: msg({ context: "animation size" })`Extra large`,
  },
];

const WORKING_ANIMATION_COLOR_SWATCHES: ReadonlyArray<{
  readonly value: string;
  readonly label: string | Msg;
}> = [
  { value: "", label: msg({ context: "color swatch" })`Theme accent` },
  { value: "#d97757", label: msg({ context: "color swatch" })`Coral` },
  { value: "#3b82f6", label: msg({ context: "color swatch" })`Blue` },
  { value: "#10b981", label: msg({ context: "color swatch" })`Emerald` },
  { value: "#8b5cf6", label: msg({ context: "color swatch" })`Violet` },
  { value: "#f59e0b", label: msg({ context: "color swatch" })`Amber` },
  { value: "#f43f5e", label: msg({ context: "color swatch" })`Rose` },
  { value: "#9ca3af", label: msg({ context: "color swatch" })`Neutral` },
];

export interface WorkingAnimationConfig {
  readonly style: WorkingAnimationStyle;
  readonly color: string;
  readonly size: WorkingAnimationSize;
  readonly custom: WorkingAnimationCustomSource | null;
}

export interface WorkingAnimationConfigPatch {
  readonly workingAnimation?: WorkingAnimationStyle;
  readonly workingAnimationColor?: string;
  readonly workingAnimationSize?: WorkingAnimationSize;
  readonly workingAnimationCustom?: WorkingAnimationCustomSource | null;
}

function clampSizePx(size: number): number {
  return Math.min(
    MAX_WORKING_ANIMATION_SIZE_PX,
    Math.max(MIN_WORKING_ANIMATION_SIZE_PX, Math.round(size)),
  );
}

function StaticImageFirstFrame({
  src,
  sizePx,
  pixelated,
  className,
}: {
  src: string;
  sizePx: number;
  pixelated: boolean;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws the first static frame of an animated image onto canvas when reduced motion is enabled
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      setFailed(true);
      return;
    }

    let cancelled = false;
    const image = new Image();
    image.decoding = "async";
    image.onload = () => {
      if (cancelled) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pixelSize = Math.max(1, Math.round(sizePx * dpr));
      canvas.width = pixelSize;
      canvas.height = pixelSize;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pixelSize, pixelSize);
      ctx.imageSmoothingEnabled = !pixelated;

      const naturalW = image.naturalWidth || sizePx;
      const naturalH = image.naturalHeight || sizePx;
      const scale = Math.min(pixelSize / naturalW, pixelSize / naturalH);
      const drawW = naturalW * scale;
      const drawH = naturalH * scale;
      const drawX = (pixelSize - drawW) / 2;
      const drawY = (pixelSize - drawH) / 2;
      ctx.drawImage(image, drawX, drawY, drawW, drawH);
      setFailed(false);
    };
    image.onerror = () => {
      if (!cancelled) setFailed(true);
    };
    image.src = src;

    return () => {
      cancelled = true;
      image.onload = null;
      image.onerror = null;
    };
  }, [pixelated, sizePx, src]);

  if (failed) {
    return (
      <ImagePlusIcon
        aria-hidden="true"
        style={{ width: sizePx, height: sizePx }}
        className={cn("shrink-0 text-muted-foreground", className)}
      />
    );
  }

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{ width: sizePx, height: sizePx }}
      className={cn(
        "block shrink-0 rounded-sm",
        pixelated && "[image-rendering:pixelated]",
        className,
      )}
    />
  );
}

function ReducedMotionAwareImage({
  src,
  sizePx,
  pixelated,
  className,
}: {
  src: string;
  sizePx: number;
  pixelated: boolean;
  className?: string;
}) {
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  if (prefersReducedMotion) {
    return (
      <StaticImageFirstFrame
        key={src}
        src={src}
        sizePx={sizePx}
        pixelated={pixelated}
        {...(className ? { className } : {})}
      />
    );
  }

  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      style={{ width: sizePx, height: sizePx }}
      className={cn(
        "shrink-0 rounded-sm object-contain",
        pixelated && "[image-rendering:pixelated]",
        className,
      )}
    />
  );
}

export function WorkingAnimationGlyph({
  variant: style,
  size = DEFAULT_WORKING_ANIMATION_SIZE_PX,
  color = "",
  custom = null,
  className,
}: {
  variant: ActiveWorkingAnimationStyle;
  size?: number;
  color?: string;
  custom?: WorkingAnimationCustomSource | null;
  className?: string;
}) {
  const sizePx = clampSizePx(size);
  const resolvedColor = normalizeWorkingAnimationColor(color);
  const boxStyle: CSSProperties = {
    width: sizePx,
    height: sizePx,
    ...(resolvedColor ? { color: resolvedColor } : {}),
  };
  const colorClass = resolvedColor ? undefined : "text-primary";

  if (style === "custom") {
    if (custom?.kind === "image" && isSafeWorkingAnimationImageSrc(custom.data)) {
      const isPixelGif = custom.data.startsWith("data:image/gif;");
      return (
        <ReducedMotionAwareImage
          src={custom.data}
          sizePx={sizePx}
          pixelated={isPixelGif}
          {...(className ? { className } : {})}
        />
      );
    }
    if (custom?.kind === "lottie") {
      return (
        <div style={{ width: sizePx, height: sizePx }} className="shrink-0">
          <WorkingAnimationLottie data={custom.data} className={cn("size-full", className)} />
        </div>
      );
    }
    return (
      <ImagePlusIcon
        aria-hidden="true"
        style={{ width: sizePx, height: sizePx }}
        className={cn("shrink-0 text-muted-foreground", className)}
      />
    );
  }

  if (style === "sphere" || style === "helix") {
    return (
      <WorkingAnimationCanvas
        variant={style}
        sizePx={sizePx}
        color={resolvedColor || undefined}
        colorClass={colorClass}
        {...(className ? { className } : {})}
      />
    );
  }

  if (style === "blob") {
    return (
      <svg
        ref={observeVisibleAnimation}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        style={boxStyle}
        className={cn("shrink-0", colorClass, className)}
      >
        <path
          className="working-anim-blob-a"
          d="M12.6 2.9C16.4 2.6 20.1 5.4 20.9 9.2C21.7 13.0 19.6 17.5 16.0 19.6C12.4 21.7 7.4 21.0 4.8 17.8C2.2 14.6 2.3 9.4 4.9 6.2C7.0 3.7 9.7 3.1 12.6 2.9Z"
          fill="currentColor"
          fillOpacity="0.22"
        />
        <path
          className="working-anim-blob-b"
          d="M10.4 3.5C14.3 2.5 18.8 4.4 20.3 8.1C21.8 11.8 20.0 16.4 16.6 18.9C13.2 21.4 8.2 21.3 5.2 18.4C2.2 15.5 2.4 10.6 4.7 7.1C6.3 4.8 8.0 4.1 10.4 3.5Z"
          fill="currentColor"
          fillOpacity="0.28"
        />
        <path
          className="working-anim-blob-c"
          d="M13.5 4.4C16.7 5.0 19.6 7.9 19.4 11.4C19.2 14.9 16.3 18.4 12.7 19.2C9.1 20.0 5.3 17.8 4.6 14.2C3.9 10.6 6.2 6.6 9.5 5.0C10.9 4.3 12.1 4.1 13.5 4.4Z"
          fill="currentColor"
          fillOpacity="0.34"
        />
        <path
          className="working-anim-blob-d"
          d="M11.6 6.0C14.4 5.7 17.4 7.7 17.8 10.6C18.2 13.5 16.1 16.7 13.2 17.6C10.3 18.5 6.8 16.8 6.2 13.8C5.6 10.8 7.5 7.6 10.0 6.4C10.6 6.1 11.1 6.1 11.6 6.0Z"
          fill="currentColor"
          fillOpacity="0.38"
        />
      </svg>
    );
  }

  if (style === "chibi") {
    return (
      <svg
        ref={observeVisibleAnimation}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        style={boxStyle}
        className={cn("shrink-0", colorClass, className)}
      >
        <g className="working-anim-bot-bob">
          <path
            d="M5.5 9.5L6.5 4.5L10.5 7.5H13.5L17.5 4.5L18.5 9.5C19.3 10.5 19.7 11.9 19.7 13.4C19.7 17.2 16.5 19.8 12 19.8C7.5 19.8 4.3 17.2 4.3 13.4C4.3 11.9 4.7 10.5 5.5 9.5Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
            fill="currentColor"
            fillOpacity="0.14"
          />
          <g className="working-anim-bot-eyes">
            <circle cx="9.2" cy="13" r="1.35" fill="currentColor" />
            <circle cx="14.8" cy="13" r="1.35" fill="currentColor" />
          </g>
          <path
            d="M10.4 15.6C10.9 16.2 11.4 16.3 12 15.7C12.6 16.3 13.1 16.2 13.6 15.6"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
          />
          <ellipse cx="7.2" cy="14.9" rx="1.2" ry="0.65" fill="currentColor" fillOpacity="0.42" />
          <ellipse cx="16.8" cy="14.9" rx="1.2" ry="0.65" fill="currentColor" fillOpacity="0.42" />
        </g>
      </svg>
    );
  }

  if (style === "spark") {
    return (
      <svg
        ref={observeVisibleAnimation}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        style={boxStyle}
        className={cn("shrink-0", colorClass, className)}
      >
        <g className="working-anim-spark">
          <path
            d="M12 2.5v5.2M12 16.3v5.2M2.5 12h5.2M16.3 12h5.2M5.28 5.28l3.68 3.68M15.04 15.04l3.68 3.68M18.72 5.28l-3.68 3.68M8.96 15.04l-3.68 3.68"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <circle cx="12" cy="12" r="2.2" fill="currentColor" />
        </g>
      </svg>
    );
  }

  if (style === "bot") {
    return (
      <svg
        ref={observeVisibleAnimation}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        style={boxStyle}
        className={cn("shrink-0", colorClass, className)}
      >
        <g className="working-anim-bot-bob">
          <line
            x1="12"
            y1="3.5"
            x2="12"
            y2="7"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
          />
          <circle cx="12" cy="3" r="1.4" fill="currentColor" />
          <rect
            x="4.5"
            y="7"
            width="15"
            height="11.5"
            rx="3.5"
            stroke="currentColor"
            strokeWidth="1.9"
          />
          <g className="working-anim-bot-eyes">
            <circle cx="9.2" cy="12.2" r="1.45" fill="currentColor" />
            <circle cx="14.8" cy="12.2" r="1.45" fill="currentColor" />
          </g>
          <path
            d="M9.5 15.5c.75.7 1.55 1 2.5 1s1.75-.3 2.5-1"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </g>
      </svg>
    );
  }

  if (style === "orbit") {
    return (
      <svg
        ref={observeVisibleAnimation}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        style={boxStyle}
        className={cn("shrink-0", colorClass, className)}
      >
        <circle
          cx="12"
          cy="12"
          r="7.5"
          stroke="currentColor"
          strokeOpacity="0.25"
          strokeWidth="1.75"
        />
        <circle cx="12" cy="12" r="2.5" fill="currentColor" fillOpacity="0.85" />
        <g className="working-anim-orbit">
          <circle cx="12" cy="4.5" r="2.2" fill="currentColor" />
          <circle cx="12" cy="19.5" r="1.5" fill="currentColor" fillOpacity="0.55" />
        </g>
      </svg>
    );
  }

  if (style === "bars") {
    return (
      <svg
        ref={observeVisibleAnimation}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        style={boxStyle}
        className={cn("shrink-0", colorClass, className)}
      >
        <rect
          x="3.5"
          y="5"
          width="3"
          height="14"
          rx="1.5"
          fill="currentColor"
          className="working-anim-bar"
        />
        <rect
          x="8.5"
          y="5"
          width="3"
          height="14"
          rx="1.5"
          fill="currentColor"
          className="working-anim-bar working-anim-bar-2"
        />
        <rect
          x="13.5"
          y="5"
          width="3"
          height="14"
          rx="1.5"
          fill="currentColor"
          className="working-anim-bar working-anim-bar-3"
        />
        <rect
          x="18.5"
          y="5"
          width="3"
          height="14"
          rx="1.5"
          fill="currentColor"
          className="working-anim-bar working-anim-bar-4"
        />
      </svg>
    );
  }

  return (
    <svg
      ref={observeVisibleAnimation}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      style={boxStyle}
      className={cn("shrink-0", colorClass, className)}
    >
      <circle cx="5.5" cy="13" r="2.4" fill="currentColor" className="working-anim-dot" />
      <circle
        cx="12"
        cy="13"
        r="2.4"
        fill="currentColor"
        className="working-anim-dot working-anim-dot-2"
      />
      <circle
        cx="18.5"
        cy="13"
        r="2.4"
        fill="currentColor"
        className="working-anim-dot working-anim-dot-3"
      />
    </svg>
  );
}

function WorkingAnimationColorPopover({
  value,
  onChange,
}: {
  value: string;
  onChange: (hex: string) => void;
}) {
  const gt = useGT();
  const normalized = normalizeWorkingAnimationColor(value) || "#3b82f6";
  const [hsv, setHsv] = useState<HsvColor>(() => hexToHsv(normalized));
  const [hexDraft, setHexDraft] = useState(normalized);
  const [syncedValue, setSyncedValue] = useState(normalized);

  if (syncedValue !== normalized) {
    setSyncedValue(normalized);
    setHexDraft(normalized);
    if (hsvToHex(hsv.h, hsv.s, hsv.v) !== normalized) {
      setHsv(hexToHsv(normalized));
    }
  }

  const currentHex = hsvToHex(hsv.h, hsv.s, hsv.v);
  const isCustomHex =
    Boolean(normalizeWorkingAnimationColor(value)) &&
    !WORKING_ANIMATION_COLOR_SWATCHES.some(
      (s) => s.value === normalizeWorkingAnimationColor(value),
    );

  const commitHsv = (nextHsv: HsvColor) => {
    setHsv(nextHsv);
    const nextHex = hsvToHex(nextHsv.h, nextHsv.s, nextHsv.v);
    setHexDraft(nextHex);
    onChange(nextHex);
  };

  return (
    <Popover>
      <SharedTooltipTrigger
        label={gt`Custom color`}
        render={
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={gt`Choose custom animation color`}
                className={cn(
                  "flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                  isCustomHex
                    ? "border-foreground bg-accent/60 text-foreground"
                    : "border-border/80 bg-card/60 text-muted-foreground hover:border-border hover:bg-accent/60 hover:text-foreground",
                )}
              />
            }
          />
        }
      >
        {isCustomHex ? (
          <span
            aria-hidden="true"
            className="size-3.5 rounded-full border border-foreground/20"
            style={{ backgroundColor: normalized }}
          />
        ) : (
          <PipetteIcon aria-hidden="true" className="size-3" />
        )}
        <span className="font-mono uppercase">{isCustomHex ? normalized : gt`Custom`}</span>
      </SharedTooltipTrigger>
      <PopoverPopup align="end" width="sm" padding="none">
        <div className="w-60 overflow-hidden rounded-xl">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-3 py-2">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="size-5 rounded-full border border-foreground/20 shadow-xs"
                style={{ backgroundColor: currentHex }}
              />
              <span className="text-xs font-medium text-foreground">
                <T>Custom color</T>
              </span>
            </div>
            {value ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onChange("")}
                aria-label={gt`Reset to theme accent`}
              >
                <RotateCcwIcon className="size-3" />
                <T>Theme</T>
              </Button>
            ) : null}
          </div>
          <div className="grid gap-3 p-3">
            <ColorSaturationValuePlane
              label={gt`Working animation color`}
              value={hsv}
              onChange={commitHsv}
            />
            <ColorHueSlider
              label={gt`Working animation hue`}
              value={hsv.h}
              onChange={(h) => commitHsv({ ...hsv, h })}
            />
            <label className="grid gap-1">
              <span className="text-3xs font-semibold uppercase tracking-widest text-muted-foreground">
                <T>Hex</T>
              </span>
              <Input
                size="sm"
                font="mono"
                spellCheck={false}
                aria-label={gt`Working animation hex color`}
                value={hexDraft}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  setHexDraft(next);
                  const valid = normalizeWorkingAnimationColor(next);
                  if (valid) {
                    setHsv(hexToHsv(valid));
                    onChange(valid);
                  }
                }}
                onBlur={() => setHexDraft(currentHex)}
              />
            </label>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function customErrorMessage(
  error: Extract<CustomAnimationParseResult, { ok: false }>["error"],
  gt: ReturnType<typeof useGT>,
): string {
  switch (error) {
    case "too-large":
      return gt`File is too large. Choose a GIF, image, or Lottie JSON under 2 MB.`;
    case "invalid-lottie":
      return gt`That JSON is not a valid Lottie animation.`;
    case "invalid-url":
      return gt`Enter an http:// or https:// URL to a GIF, image, or Lottie .json file, or paste Lottie JSON.`;
    case "unsupported-file":
      return gt`Unsupported file type. Upload a GIF, WebP, PNG, JPG, AVIF, or Lottie .json file.`;
    case "read-failed":
      return gt`Could not read that file. Try another file.`;
  }
}

export function WorkingAnimationModal({
  open,
  onOpenChange,
  config,
  onUpdate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: WorkingAnimationConfig;
  onUpdate: (patch: WorkingAnimationConfigPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadRequestIdRef = useRef(0);
  const [urlInput, setUrlInput] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);

  const invalidatePendingUpload = () => {
    uploadRequestIdRef.current += 1;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates an in-flight custom file read when the modal unmounts
  useEffect(
    () => () => {
      uploadRequestIdRef.current += 1;
    },
    [],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      invalidatePendingUpload();
    }
    onOpenChange(nextOpen);
  };

  const normalizedColor = normalizeWorkingAnimationColor(config.color);
  const sizePx = clampSizePx(config.size);
  const showColorControls = config.style !== "custom" && config.style !== "none";
  const showCustomControls = config.style === "custom";
  const sizeRatio =
    (sizePx - MIN_WORKING_ANIMATION_SIZE_PX) /
    (MAX_WORKING_ANIMATION_SIZE_PX - MIN_WORKING_ANIMATION_SIZE_PX);
  const sizeSliderStyle = {
    "--settings-slider-progress": `${sizeRatio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - sizeRatio}rem`,
  } as CSSProperties;

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const requestId = uploadRequestIdRef.current + 1;
    uploadRequestIdRef.current = requestId;
    const result = await readCustomAnimationFile(file);
    if (uploadRequestIdRef.current !== requestId) return;
    if (!result.ok) {
      setCustomError(customErrorMessage(result.error, gt));
      return;
    }
    setCustomError(null);
    onUpdate({
      workingAnimation: "custom",
      workingAnimationCustom: result.source,
    });
  };

  const handleUrlSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    invalidatePendingUpload();
    const result = parseCustomAnimationUrl(urlInput);
    if (!result.ok) {
      setCustomError(customErrorMessage(result.error, gt));
      return;
    }
    setCustomError(null);
    setUrlInput("");
    onUpdate({
      workingAnimation: "custom",
      workingAnimationCustom: result.source,
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Working animation</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Customize the icon shown while an agent works, pick an example GIF, or upload your own
              GIF or Lottie JSON.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {/* Live 1:1 size, color, and alignment preview */}
            <div className="flex min-h-15 items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                {config.style !== "none" ? (
                  <div className="flex shrink-0 items-center justify-center">
                    <WorkingAnimationGlyph
                      variant={config.style}
                      size={sizePx}
                      color={normalizedColor}
                      custom={config.custom}
                    />
                  </div>
                ) : null}
                <div className="flex min-w-0 items-center gap-1.5 text-sm text-secondary-label">
                  <BrainIcon aria-hidden="true" className="size-4 shrink-0 text-icon-muted" />
                  <span className="truncate">
                    <T>Thinking…</T>
                  </span>
                </div>
              </div>
              <span className="shrink-0 rounded-md bg-background/80 px-2 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                {config.style === "none" ? m(WORKING_ANIMATION_LABELS.none) : `${sizePx}px`}
              </span>
            </div>

            <div
              role="radiogroup"
              aria-label={gt`Working animation style`}
              className="grid grid-cols-2 gap-1.5 sm:grid-cols-3"
            >
              {WORKING_ANIMATION_OPTIONS.map((option) => {
                const selected = config.style === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      invalidatePendingUpload();
                      setCustomError(null);
                      onUpdate({ workingAnimation: option.value });
                    }}
                    className={cn(
                      "flex cursor-pointer items-center gap-1.5 rounded-xl border px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                      selected
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border/70 bg-card/60 text-muted-foreground hover:border-border hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <div className="flex size-5 shrink-0 items-center justify-center">
                      <WorkingAnimationGlyph
                        variant={option.value}
                        size={20}
                        color={normalizedColor}
                      />
                    </div>
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                      {m(option.label)}
                    </span>
                    {selected ? (
                      <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-primary" />
                    ) : null}
                  </button>
                );
              })}

              <button
                type="button"
                role="radio"
                aria-checked={config.style === "custom"}
                onClick={() => {
                  invalidatePendingUpload();
                  onUpdate({ workingAnimation: "custom" });
                }}
                className={cn(
                  "flex cursor-pointer items-center gap-1.5 rounded-xl border px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                  config.style === "custom"
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border/70 bg-card/60 text-muted-foreground hover:border-border hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <div className="flex size-5 shrink-0 items-center justify-center">
                  <WorkingAnimationGlyph variant="custom" size={20} custom={config.custom} />
                </div>
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                  {m(WORKING_ANIMATION_LABELS.custom)}
                </span>
                {config.style === "custom" ? (
                  <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-primary" />
                ) : null}
              </button>
            </div>

            {/* Example GIFs always visible so users can try them in one click */}
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-foreground">
                <T>Example GIFs</T>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {WORKING_ANIMATION_EXAMPLE_GIFS.map((example) => {
                  const activeExample =
                    config.style === "custom" && config.custom?.data === example.source.data;
                  return (
                    <button
                      key={example.id}
                      type="button"
                      onClick={() => {
                        invalidatePendingUpload();
                        setCustomError(null);
                        onUpdate({
                          workingAnimation: "custom",
                          workingAnimationCustom: example.source,
                        });
                      }}
                      className={cn(
                        "flex cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                        activeExample
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border/70 bg-card/60 text-muted-foreground hover:border-border hover:bg-accent/60 hover:text-foreground",
                      )}
                    >
                      <ReducedMotionAwareImage
                        src={example.source.data}
                        sizePx={24}
                        pixelated
                        className="rounded-none"
                      />
                      <span className="truncate text-xs font-medium">{m(example.label)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {showCustomControls ? (
              <div className="space-y-3 rounded-xl border border-border/70 bg-muted/35 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-foreground">
                      <T>Your own GIF, image, or Lottie JSON</T>
                    </div>
                    <div className="truncate text-2xs text-muted-foreground">
                      {config.custom?.label ? (
                        config.custom.label
                      ) : (
                        <T>Upload a file (up to 2 MB) or paste an image/Lottie URL.</T>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={fileInputRef}
                      type="file"
                      tabIndex={-1}
                      accept=".gif,.webp,.png,.jpg,.jpeg,.apng,.avif,.json,image/gif,image/webp,image/png,image/jpeg,image/avif,application/json"
                      className="sr-only"
                      onChange={handleFileChange}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <UploadIcon className="size-3.5" />
                      <T>Upload file</T>
                    </Button>
                    {config.custom ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-label={gt`Remove custom animation`}
                        onClick={() => {
                          invalidatePendingUpload();
                          setCustomError(null);
                          onUpdate({ workingAnimationCustom: null });
                        }}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                </div>

                <form onSubmit={handleUrlSubmit} className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <Input
                      size="sm"
                      value={urlInput}
                      onChange={(event) => {
                        setUrlInput(event.currentTarget.value);
                        if (customError) setCustomError(null);
                      }}
                      placeholder={gt`https://example.com/avatar.gif or animation.json`}
                      aria-label={gt`Custom GIF, image, or Lottie URL`}
                    />
                  </div>
                  <Button type="submit" variant="secondary" size="sm" disabled={!urlInput.trim()}>
                    <T>Use</T>
                  </Button>
                </form>

                {customError ? (
                  <p role="alert" className="text-xs text-destructive">
                    {customError}
                  </p>
                ) : null}
              </div>
            ) : null}

            {/* Size: S/M/L/XL presets + smooth pixel slider */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  <T>Size</T>
                </span>
                <div
                  role="radiogroup"
                  aria-label={gt`Working animation size presets`}
                  className="inline-flex items-center gap-1"
                >
                  {WORKING_ANIMATION_SIZE_PRESETS.map((preset) => {
                    const selected = sizePx === preset.px;
                    return (
                      <button
                        key={preset.px}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={m(preset.label)}
                        onClick={() => onUpdate({ workingAnimationSize: preset.px })}
                        className={cn(
                          "flex h-6.5 min-w-8 cursor-pointer items-center justify-center rounded-md border px-2 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                          selected
                            ? "border-primary bg-primary/12 text-foreground"
                            : "border-border/70 bg-card/50 text-muted-foreground hover:border-border hover:bg-accent/60 hover:text-foreground",
                        )}
                      >
                        {m(preset.shortLabel)}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="flex items-center gap-3">
                <output
                  htmlFor="working-animation-size-slider"
                  className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                >
                  {sizePx}px
                </output>
                <input
                  id="working-animation-size-slider"
                  type="range"
                  min={MIN_WORKING_ANIMATION_SIZE_PX}
                  max={MAX_WORKING_ANIMATION_SIZE_PX}
                  step={2}
                  value={sizePx}
                  style={sizeSliderStyle}
                  aria-label={gt`Working animation size in pixels`}
                  onChange={(event) => {
                    const next = Number(event.currentTarget.value);
                    if (
                      Number.isInteger(next) &&
                      next >= MIN_WORKING_ANIMATION_SIZE_PX &&
                      next <= MAX_WORKING_ANIMATION_SIZE_PX
                    ) {
                      onUpdate({ workingAnimationSize: next });
                    }
                  }}
                  className="settings-slider min-w-0 flex-1"
                />
              </div>
            </div>

            {showColorControls ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    <T>Color</T>
                  </span>
                  <WorkingAnimationColorPopover
                    value={normalizedColor}
                    onChange={(nextHex) => onUpdate({ workingAnimationColor: nextHex })}
                  />
                </div>
                <div
                  role="radiogroup"
                  aria-label={gt`Working animation color`}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {WORKING_ANIMATION_COLOR_SWATCHES.map((swatch) => {
                    const selected = normalizedColor === swatch.value;
                    return (
                      <SharedTooltipTrigger
                        key={swatch.value || "default"}
                        label={m(swatch.label)}
                        render={
                          <button
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            aria-label={m(swatch.label)}
                            onClick={() => onUpdate({ workingAnimationColor: swatch.value })}
                            className={cn(
                              "flex size-7 cursor-pointer items-center justify-center rounded-full border transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                              selected ? "border-foreground" : "border-border/80",
                            )}
                          />
                        }
                      >
                        <span
                          aria-hidden="true"
                          className={cn("size-5 rounded-full", !swatch.value && "bg-primary")}
                          style={swatch.value ? { backgroundColor: swatch.value } : undefined}
                        />
                      </SharedTooltipTrigger>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter className="sm:justify-between">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              invalidatePendingUpload();
              onUpdate({ workingAnimation: "none" });
              handleOpenChange(false);
            }}
          >
            <EyeOffIcon className="size-3.5" />
            <T>Hide (shimmer only)</T>
          </Button>
          <DialogAction size="sm" onClick={() => handleOpenChange(false)}>
            <T>Done</T>
          </DialogAction>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function workingAnimationButtonSizePx(size: WorkingAnimationSize): number {
  return Math.max(24, clampSizePx(size) + 6);
}

export function WorkingAnimationButton({
  style,
  color,
  size,
  custom,
  onClick,
}: {
  style: ActiveWorkingAnimationStyle;
  color: string;
  size: WorkingAnimationSize;
  custom: WorkingAnimationCustomSource | null;
  onClick: (() => void) | undefined;
}) {
  const gt = useGT();
  const sizePx = clampSizePx(size);
  const buttonPx = workingAnimationButtonSizePx(sizePx);

  return (
    <SharedTooltipTrigger
      label={gt`Click to customize or hide working animation`}
      render={
        <button
          type="button"
          data-testid="working-animation-indicator"
          onClick={onClick}
          style={{ width: buttonPx, height: buttonPx }}
          aria-label={gt`Agent is working. Click to customize or hide the working animation.`}
          className="flex shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        />
      }
    >
      <WorkingAnimationGlyph variant={style} size={sizePx} color={color} custom={custom} />
    </SharedTooltipTrigger>
  );
}
