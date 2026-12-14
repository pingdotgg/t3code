import {
  CHAT_ASCII_MATRIX_PATTERNS,
  CHAT_ASCII_PATTERNS,
  type ChatAsciiPattern,
  DEFAULT_CHAT_ASCII_BACKGROUND,
  DEFAULT_CHAT_WALLPAPER_OPACITY,
  MAX_CHAT_ASCII_OPACITY,
  MAX_CHAT_ASCII_TEXT_LENGTH,
  MAX_CHAT_WALLPAPER_BLUR,
  MAX_CHAT_WALLPAPER_OPACITY,
  MIN_CHAT_ASCII_OPACITY,
  MIN_CHAT_WALLPAPER_BLUR,
  MIN_CHAT_WALLPAPER_OPACITY,
} from "@t3tools/contracts/settings";
import { type ChangeEvent, type CSSProperties, type DragEvent, useRef, useState } from "react";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react";
import { ImageIcon, Trash2Icon, UploadIcon } from "~/lib/appIcons";
import { getClientSettings } from "../../hooks/useSettings";
import { AsciiMatrixCanvas, WallpaperImage } from "../chat/ChatAsciiBackdrop";
import {
  isChatWallpaperError,
  type ChatWallpaperErrorCode,
  WALLPAPER_FILE_ACCEPT,
  clearChatWallpaper,
  saveChatWallpaper,
  useChatWallpaper,
} from "../chat/chatWallpaperStore";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

function BackgroundSlider({
  label,
  presetsLabel,
  presets,
  value,
  min,
  max,
  step,
  unit,
  onChange,
}: {
  readonly label: string;
  readonly presetsLabel: string;
  readonly presets: ReadonlyArray<readonly [number, string]>;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly unit: "%" | "px";
  readonly onChange: (value: number) => void;
}) {
  const formatted = `${value}${unit}`;
  return (
    <>
      <span>{label}</span>
      <div
        className="flex flex-wrap items-center justify-end gap-1"
        role="group"
        aria-label={presetsLabel}
      >
        {presets.map(([amount, name]) => (
          <Button
            key={amount}
            size="xs"
            aria-pressed={value === amount}
            variant={value === amount ? "secondary" : "ghost"}
            onClick={() => onChange(amount)}
          >
            {name}
          </Button>
        ))}
      </div>
      <div className="col-span-full flex min-w-0 items-center gap-2.5 @min-[32rem]/settings-row:col-span-1">
        <input
          aria-label={label}
          className="settings-slider min-w-0 flex-1"
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-valuetext={formatted}
          style={sliderStyle(value, min, max)}
          onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
        />
        <span aria-hidden className="min-w-[4ch] text-end font-mono tabular-nums">
          {formatted}
        </span>
      </div>
    </>
  );
}

const sliderGrid =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground @min-[32rem]/settings-row:grid-cols-[auto_auto_minmax(8rem,1fr)]";

function sliderStyle(value: number, min: number, max: number): CSSProperties {
  const ratio = max > min ? (value - min) / (max - min) : 0;
  return {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
}

export function ChatAsciiBackgroundRow() {
  const gt = useGT();
  const setting = useSearchableSetting()("chat-ascii-background");
  const background = useScopedSettings((settings) => settings.chatAsciiBackground);
  const updateSettings = useUpdateScopedSettings();
  const wallpaper = useChatWallpaper(background.wallpaperId);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pulseState, setPulseState] = useState<{
    readonly pattern: ChatAsciiPattern;
    readonly nonce: number;
  } | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [wallpaperError, setWallpaperError] = useState<string | null>(null);

  const labels: Record<ChatAsciiPattern, string> = {
    ripple: gt`Prism matrix`,
    aurora: gt`Horizon aura`,
    topo: gt`Cobalt nebula`,
    custom: gt`Custom`,
    image: gt`Wallpaper`,
  };
  const errorMessageForCode = (code: ChatWallpaperErrorCode): string => {
    switch (code) {
      case "unsupported-type":
        return gt`Unsupported image format. Choose PNG, JPG, WebP, AVIF, or GIF.`;
      case "file-too-large":
        return gt`Image exceeds the 20 MB limit.`;
      case "decode-failed":
        return gt`Could not read this image file.`;
      case "storage-unavailable":
        return gt`Browser storage is unavailable on this device.`;
    }
  };

  const triggerPreviewPulse = (pattern: ChatAsciiPattern) => {
    if (pattern === "image") return;
    setPulseState((current) => ({
      pattern,
      nonce: (current?.nonce ?? 0) + 1,
    }));
  };

  const handleSelectedFile = async (file: File | undefined) => {
    if (!file || isSaving) return;
    setWallpaperError(null);
    setIsSaving(true);
    const saved = await saveChatWallpaper(file).catch((error: unknown) => {
      setWallpaperError(
        isChatWallpaperError(error)
          ? errorMessageForCode(error.code)
          : errorMessageForCode("decode-failed"),
      );
      return null;
    });
    setIsSaving(false);
    if (!saved) return;
    const current = getClientSettings().chatAsciiBackground;
    updateSettings({
      chatAsciiBackground: {
        ...current,
        pattern: current.pattern === background.pattern ? "image" : current.pattern,
        wallpaperId: saved.id,
      },
    });
    if (!saved.persisted) {
      setWallpaperError(
        gt`Browser storage is unavailable; this wallpaper applies only to the current session.`,
      );
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    void handleSelectedFile(file);
  };

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    setIsDragOver(true);
  };

  const handleDragLeave = () => {
    setIsDragOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    setIsDragOver(false);
    void handleSelectedFile(event.dataTransfer.files[0]);
  };

  const handleRemoveWallpaper = () => {
    setWallpaperError(null);
    void clearChatWallpaper();
    updateSettings({
      chatAsciiBackground: {
        ...background,
        wallpaperId: "",
      },
    });
  };

  return (
    <SettingsRow
      {...setting}
      description={gt`Show an optical character matrix or custom wallpaper behind messages on this device.`}
      resetAction={
        !Equal.equals(background, DEFAULT_CHAT_ASCII_BACKGROUND) ? (
          <SettingResetButton
            ariaLabel={gt`Reset chat background to default`}
            onClick={() => {
              setWallpaperError(null);
              void clearChatWallpaper();
              updateSettings({ chatAsciiBackground: DEFAULT_CHAT_ASCII_BACKGROUND });
            }}
          />
        ) : null
      }
      control={
        <Switch
          aria-label={setting.title}
          checked={background.enabled}
          onCheckedChange={(enabled) =>
            updateSettings({ chatAsciiBackground: { ...background, enabled } })
          }
        />
      }
    >
      {background.enabled ? (
        <div className="space-y-3 pt-3 pb-2">
          <RadioGroup
            aria-label={setting.title}
            value={background.pattern}
            onValueChange={(value) => {
              const pattern = CHAT_ASCII_PATTERNS.find((item) => item === value);
              if (pattern) {
                setWallpaperError(null);
                updateSettings({ chatAsciiBackground: { ...background, pattern } });
                triggerPreviewPulse(pattern);
              }
            }}
          >
            <div className="grid grid-cols-2 gap-2 @md/settings-row:grid-cols-3 @2xl/settings-row:grid-cols-5">
              {CHAT_ASCII_MATRIX_PATTERNS.map((pattern) => (
                <label
                  key={pattern}
                  onClick={() => triggerPreviewPulse(pattern)}
                  className="min-w-0 cursor-pointer overflow-hidden rounded-lg border border-border transition-colors hover:border-foreground/30 has-data-checked:border-primary"
                >
                  <div className="relative h-20 overflow-hidden bg-background @md/settings-row:h-28">
                    <AsciiMatrixCanvas
                      mode="preview"
                      pattern={pattern}
                      text={background.text}
                      opacity={Math.max(background.opacity, 28)}
                      {...(pulseState?.pattern === pattern ? { pulseNonce: pulseState.nonce } : {})}
                    />
                  </div>
                  <div className="flex items-center gap-2 border-t border-border/60 px-2.5 py-2 text-xs">
                    <Radio value={pattern} />
                    <span className="truncate">{labels[pattern]}</span>
                  </div>
                </label>
              ))}
              <label
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className="col-span-2 @2xl/settings-row:col-span-1 min-w-0 cursor-pointer overflow-hidden rounded-lg border border-border transition-colors hover:border-foreground/30 has-data-checked:border-primary"
              >
                <div className="relative h-20 overflow-hidden bg-background @md/settings-row:h-28">
                  {wallpaper.objectUrl ? (
                    <WallpaperImage
                      src={wallpaper.objectUrl}
                      opacity={background.wallpaperOpacity}
                      blur={background.wallpaperBlur / 5}
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center bg-muted/25">
                      <ImageIcon className="size-5 text-muted-foreground/60" />
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2 border-t border-border/60 px-2.5 py-2 text-xs">
                  <Radio value="image" />
                  <span className="truncate">{labels.image}</span>
                </div>
              </label>
            </div>
          </RadioGroup>
          {wallpaperError ? (
            <p className="text-xs text-destructive" role="alert">
              {wallpaperError}
            </p>
          ) : null}

          {background.pattern === "image" ? (
            <div className="space-y-3">
              <input
                ref={fileInputRef}
                type="file"
                accept={WALLPAPER_FILE_ACCEPT}
                aria-label={gt`Choose wallpaper image`}
                disabled={isSaving}
                className="hidden"
                onChange={handleFileChange}
              />
              <div
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={
                  isDragOver
                    ? "rounded-lg border border-dashed border-primary bg-primary/5 p-3 transition-colors"
                    : "rounded-lg border border-dashed border-border bg-muted/25 p-3 transition-colors"
                }
              >
                {wallpaper.objectUrl ? (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="h-10 w-16 shrink-0 overflow-hidden rounded-md border border-border bg-background">
                        <img
                          src={wallpaper.objectUrl}
                          alt=""
                          draggable={false}
                          className="h-full w-full object-cover object-center"
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-foreground">
                          {wallpaper.name || gt`Custom wallpaper`}
                        </div>
                        {wallpaper.width > 0 && wallpaper.height > 0 ? (
                          <div className="font-mono text-xs text-muted-foreground tabular-nums">
                            {`${wallpaper.width} × ${wallpaper.height}`}
                          </div>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={isSaving}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <UploadIcon />
                        {gt`Replace`}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={isSaving}
                        onClick={handleRemoveWallpaper}
                      >
                        <Trash2Icon />
                        {gt`Remove`}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <UploadIcon className="size-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-foreground">
                          {gt`Drop an image here or choose a file`}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {gt`PNG, JPG, WebP, AVIF, or GIF up to 20 MB`}
                        </div>
                      </div>
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={isSaving}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {gt`Choose image`}
                    </Button>
                  </div>
                )}
              </div>

              <div className={sliderGrid}>
                <BackgroundSlider
                  label={gt`Wallpaper opacity`}
                  presetsLabel={gt`Wallpaper opacity presets`}
                  presets={[
                    [20, gt({ context: "subtle wallpaper opacity tier" })`Subtle`],
                    [
                      DEFAULT_CHAT_WALLPAPER_OPACITY,
                      gt({ context: "medium wallpaper opacity tier" })`Medium`,
                    ],
                    [65, gt({ context: "vivid wallpaper opacity tier" })`Vivid`],
                  ]}
                  value={background.wallpaperOpacity}
                  min={MIN_CHAT_WALLPAPER_OPACITY}
                  max={MAX_CHAT_WALLPAPER_OPACITY}
                  step={5}
                  unit="%"
                  onChange={(wallpaperOpacity) =>
                    updateSettings({ chatAsciiBackground: { ...background, wallpaperOpacity } })
                  }
                />
                <BackgroundSlider
                  label={gt`Wallpaper blur`}
                  presetsLabel={gt`Wallpaper blur presets`}
                  presets={[
                    [0, gt({ context: "sharp wallpaper blur tier" })`Sharp`],
                    [6, gt({ context: "soft wallpaper blur tier" })`Soft`],
                    [14, gt({ context: "frosted wallpaper blur tier" })`Frosted`],
                  ]}
                  value={background.wallpaperBlur}
                  min={MIN_CHAT_WALLPAPER_BLUR}
                  max={MAX_CHAT_WALLPAPER_BLUR}
                  step={2}
                  unit="px"
                  onChange={(wallpaperBlur) =>
                    updateSettings({ chatAsciiBackground: { ...background, wallpaperBlur } })
                  }
                />
              </div>
            </div>
          ) : (
            <>
              {background.pattern === "custom" ? (
                <Input
                  aria-label={gt`Custom background text`}
                  font="mono"
                  placeholder=">_"
                  maxLength={MAX_CHAT_ASCII_TEXT_LENGTH}
                  value={background.text}
                  onChange={(event) =>
                    updateSettings({
                      chatAsciiBackground: { ...background, text: event.currentTarget.value },
                    })
                  }
                />
              ) : null}
              <div className={sliderGrid}>
                <BackgroundSlider
                  label={gt`Background opacity`}
                  presetsLabel={gt`Intensity presets`}
                  presets={[
                    [15, gt({ context: "subtle backdrop intensity tier" })`Subtle`],
                    [25, gt({ context: "medium backdrop intensity tier" })`Medium`],
                    [40, gt({ context: "full backdrop intensity tier" })`Full`],
                  ]}
                  value={background.opacity}
                  min={MIN_CHAT_ASCII_OPACITY}
                  max={MAX_CHAT_ASCII_OPACITY}
                  step={5}
                  unit="%"
                  onChange={(opacity) =>
                    updateSettings({ chatAsciiBackground: { ...background, opacity } })
                  }
                />
              </div>
            </>
          )}
        </div>
      ) : null}
    </SettingsRow>
  );
}
