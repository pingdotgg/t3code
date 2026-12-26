import { msg, T, useGT, useMessages } from "gt-react";
import { BanIcon, CheckIcon, PaletteIcon, XIcon } from "lucide-react";
import { useRef, useState, type PointerEvent } from "react";

import { cn } from "../../lib/utils";
import { hexToHsv, hsvToHex, type HsvColor } from "../../lib/color";
import { ColorHueSlider, ColorSaturationValuePlane } from "../ui/color-picker";
import { Input } from "../ui/input";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { normalizeProviderAccentColor } from "../../providerInstances";

const FALLBACK_ACCENT_COLOR = "#2563eb";
const ACCENT_SWATCHES = [
  { color: "#2563eb", label: msg("Blue") },
  { color: "#0d9488", label: msg("Teal") },
  { color: "#16a34a", label: msg("Green") },
  { color: "#d97706", label: msg("Amber") },
  { color: "#dc2626", label: msg("Red") },
  { color: "#db2777", label: msg("Pink") },
  { color: "#7c3aed", label: msg("Purple") },
] as const;

const SWATCH_CLASS_NAME =
  "grid size-6 shrink-0 cursor-pointer place-items-center rounded-full outline-none transition-transform duration-100 active:scale-94 focus-visible:ring-3 focus-visible:ring-inset motion-reduce:transition-none";

function ProviderCustomColorPanel(props: {
  readonly value: string;
  readonly onPreview: (value: string) => void;
  readonly onCommit: (value: string) => void;
  readonly showAddButton: boolean;
}) {
  const gt = useGT();
  const { onCommit, onPreview } = props;
  const [hsv, setHsv] = useState(() => hexToHsv(props.value));
  const currentColor = hsvToHex(hsv.h, hsv.s, hsv.v);
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const [syncedValue, setSyncedValue] = useState(props.value);
  if (syncedValue !== props.value) {
    setSyncedValue(props.value);
    if (currentColor !== props.value.toLowerCase()) {
      setHsv(hexToHsv(props.value));
      setHexDraft(null);
    }
  }
  // Pointer drags only preview and commit once on release, so a drag writes
  // settings once instead of on every pointer move. Keyboard steps commit
  // immediately because they have no release to wait for. Holds the latest
  // dragged color, or null when no drag is in progress.
  const drag = useRef<string | null>(null);
  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button === 0) drag.current = currentColor;
  };

  const changeHsv = (nextHsv: HsvColor) => {
    setHsv(nextHsv);
    const color = hsvToHex(nextHsv.h, nextHsv.s, nextHsv.v);
    if (drag.current === null) {
      onCommit(color);
      return;
    }
    drag.current = color;
    onPreview(color);
  };
  const endDrag = () => {
    const color = drag.current;
    drag.current = null;
    if (color !== null) onCommit(color);
  };

  return (
    <div className="w-56 bg-popover">
      <div onPointerDownCapture={startDrag}>
        <ColorSaturationValuePlane
          label={gt`Accent color`}
          value={hsv}
          onChange={changeHsv}
          onInteractionEnd={endDrag}
          variant="edge"
        />
      </div>
      <div className="grid gap-3 p-3">
        <div onPointerDownCapture={startDrag}>
          <ColorHueSlider
            label={gt`Accent color hue`}
            value={hsv.h}
            onChange={(h) => changeHsv({ ...hsv, h })}
            onInteractionEnd={endDrag}
          />
        </div>
        <Input
          nativeInput
          size="compact"
          value={hexDraft ?? currentColor}
          onChange={(event) => {
            const nextColor = event.currentTarget.value;
            setHexDraft(nextColor);
            if (!/^#[\da-f]{6}$/i.test(nextColor)) return;
            setHsv(hexToHsv(nextColor));
            onCommit(nextColor);
          }}
          onBlur={() => setHexDraft(null)}
          font="mono"
          aria-label={gt`Custom hex accent color`}
          spellCheck={false}
        />
        {props.showAddButton ? (
          <PopoverClose
            render={
              <Button type="button" size="compact" onClick={() => onCommit(currentColor)}>
                <T>Add color</T>
              </Button>
            }
          />
        ) : null}
      </div>
    </div>
  );
}

function ProviderCustomColorPicker(props: {
  readonly displayName: string;
  readonly value: string | undefined;
  readonly onPreview: (value: string) => void;
  readonly onCommit: (value: string) => void;
  readonly onClear: () => void;
  readonly onClose: () => void;
  /** False where a swatch beside it already shows the chosen color. */
  readonly showsColor?: boolean;
}) {
  const gt = useGT();
  const normalized = normalizeProviderAccentColor(props.value);
  return (
    <Popover
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <SharedTooltipTrigger
        label={gt`Accent color`}
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                aria-label={
                  normalized
                    ? gt`Change accent color for ${{ provider: props.displayName }}`
                    : gt`Add accent color for ${{ provider: props.displayName }}`
                }
              >
                {normalized && props.showsColor !== false ? (
                  <span
                    aria-hidden
                    className="size-4 rounded-full ring-1 ring-foreground/15 ring-inset forced-color-adjust-none"
                    style={{ backgroundColor: normalized }}
                  />
                ) : (
                  <PaletteIcon aria-hidden />
                )}
              </Button>
            }
          />
        }
      />
      <PopoverPopup side="bottom" align="start" sideOffset={6} padding="none">
        <ProviderCustomColorPanel
          value={normalized ?? FALLBACK_ACCENT_COLOR}
          onPreview={props.onPreview}
          onCommit={props.onCommit}
          showAddButton={!normalized}
        />
        {normalized ? (
          <div className="border-t border-border/60 p-1">
            <PopoverClose
              render={
                <Button
                  type="button"
                  size="compact"
                  variant="ghost-muted"
                  className="w-full justify-start"
                  onClick={props.onClear}
                >
                  <XIcon className="size-3.5" aria-hidden />
                  <T>Clear color</T>
                </Button>
              }
            />
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

export function ProviderAccentColorPicker(props: {
  readonly displayName: string;
  readonly value: string | undefined;
  readonly onCommit: (value: string) => void;
  readonly description?: string;
  readonly layout?: "stacked" | "inline" | "swatches";
}) {
  const gt = useGT();
  const m = useMessages();
  const { description, displayName, layout = "stacked", onCommit } = props;
  const value = props.value ?? "";
  // The draft shows a dragged or just-committed color only while `value` is
  // still the one it was picked against, so the persisted value (or any outside
  // change) takes over as soon as it lands. `previewing` marks a drag that has
  // not been committed yet, which closing the popover commits.
  const [draft, setDraft] = useState<{
    readonly color: string;
    readonly base: string;
    readonly previewing: boolean;
  } | null>(null);
  if (draft !== null && draft.base !== value) setDraft(null);
  const shownValue = draft !== null && draft.base === value ? draft.color : value;
  const commit = (color: string) => {
    const normalized = normalizeProviderAccentColor(color) ?? "";
    setDraft({ color: normalized, base: value, previewing: false });
    // Not deduplicated against `value`: it is stale while an earlier commit is
    // in flight, so returning to it must still be submitted.
    onCommit(normalized);
  };

  const picker = (
    <ProviderCustomColorPicker
      displayName={displayName}
      value={normalizeProviderAccentColor(shownValue)}
      onPreview={(color) =>
        setDraft({
          color: normalizeProviderAccentColor(color) ?? "",
          base: value,
          previewing: true,
        })
      }
      showsColor={
        layout !== "swatches" ||
        !ACCENT_SWATCHES.some((swatch) => swatch.color === shownValue.toLowerCase())
      }
      onCommit={commit}
      onClear={() => commit("")}
      onClose={() => {
        if (draft?.previewing && draft.base === value) commit(draft.color);
      }}
    />
  );

  if (layout === "swatches") {
    const shown = normalizeProviderAccentColor(shownValue)?.toLowerCase();
    return (
      <div
        role="group"
        aria-label={gt`Accent color`}
        className="flex flex-wrap items-center gap-1.5"
      >
        <button
          type="button"
          aria-pressed={shown === undefined}
          aria-label={gt`No color`}
          onClick={() => commit("")}
          className={cn(
            SWATCH_CLASS_NAME,
            "border border-foreground/25 text-muted-foreground focus-visible:ring-ring",
          )}
        >
          {shown === undefined ? (
            <CheckIcon aria-hidden className="size-3.5 text-foreground" />
          ) : (
            <BanIcon aria-hidden className="size-3.5" />
          )}
        </button>
        {ACCENT_SWATCHES.map((swatch) => (
          <button
            key={swatch.color}
            type="button"
            aria-pressed={shown === swatch.color}
            aria-label={m(swatch.label)}
            onClick={() => commit(swatch.color)}
            className={cn(
              SWATCH_CLASS_NAME,
              "text-white forced-color-adjust-none focus-visible:ring-background/80",
            )}
            style={{ backgroundColor: swatch.color }}
          >
            {shown === swatch.color ? <CheckIcon aria-hidden className="size-3.5" /> : null}
          </button>
        ))}
        {picker}
      </div>
    );
  }

  if (layout === "inline") {
    return picker;
  }

  return (
    <div className="grid gap-2">
      <span className="text-xs font-medium text-foreground">
        <T>Accent color</T>
      </span>
      {picker}
      {description ? <span className="text-xs text-muted-foreground">{description}</span> : null}
    </div>
  );
}
