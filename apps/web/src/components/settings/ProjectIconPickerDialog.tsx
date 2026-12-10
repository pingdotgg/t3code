import { deriveProjectIdentity } from "../../projectIdentity";
import { ProjectMonogram } from "../ProjectMonogram";
import type { ProjectIconColor, ProjectIconOverride } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { createElement, useState } from "react";
import {
  filterProjectIconNames,
  firstEmoji,
  isValidProjectMonogram,
  isProjectIconHexColor,
  parseProjectIconHexColor,
  PROJECT_EMOJIS,
  PROJECT_ICON_COLORS,
  projectIconColorHex,
  projectIconColorProps,
} from "../../projectIconOptions";
import { cn } from "~/lib/utils";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const DEFAULT_ICON = "folder-code";
const CUSTOM_SWATCH_GRADIENT =
  "conic-gradient(#ef4444, #f59e0b, #84cc16, #10b981, #06b6d4, #3b82f6, #8b5cf6, #ec4899, #ef4444)";

function PickerIcon({ name }: { name: string }) {
  const icon = lucideIconByName(name);
  return icon ? createElement(icon, { className: "size-5" }) : null;
}

function iconLabel(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function ProjectIconPickerDialog({
  current,
  projectName,
  open,
  onOpenChange,
  onSelect,
}: {
  readonly current: ProjectIconOverride | null;
  readonly projectName: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelect: (icon: ProjectIconOverride) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="w-full sm:w-[32rem]">
        {/* The popup mounts per open, so the draft below starts from `current` each time. */}
        <ProjectIconPickerBody
          current={current}
          projectName={projectName}
          onClose={() => onOpenChange(false)}
          onSelect={onSelect}
        />
      </DialogPopup>
    </Dialog>
  );
}

function ProjectIconPickerBody({
  current,
  projectName,
  onClose,
  onSelect,
}: {
  readonly current: ProjectIconOverride | null;
  readonly projectName: string;
  readonly onClose: () => void;
  readonly onSelect: (icon: ProjectIconOverride) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const automatic = deriveProjectIdentity(projectName);
  const [mode, setMode] = useState<ProjectIconOverride["kind"]>(current?.kind ?? "lucide");
  const [iconName, setIconName] = useState<string>(
    current?.kind === "lucide" ? current.name : DEFAULT_ICON,
  );
  const [color, setColor] = useState<ProjectIconColor>(
    current && current.kind !== "emoji" ? current.color : automatic.color,
  );
  const [customColorOpen, setCustomColorOpen] = useState(isProjectIconHexColor(color));
  const [hexInput, setHexInput] = useState(isProjectIconHexColor(color) ? color.toUpperCase() : "");
  const [letters, setLetters] = useState(
    current?.kind === "monogram" ? current.text : automatic.monogram,
  );
  const [emoji, setEmoji] = useState(current?.kind === "emoji" ? current.emoji : "💻");
  const [query, setQuery] = useState("");
  const [customEmoji, setCustomEmoji] = useState(
    current?.kind === "emoji" && !PROJECT_EMOJIS.some((option) => option.emoji === current.emoji)
      ? current.emoji
      : "",
  );

  const savedIcon = current?.kind === "lucide" ? current.name : null;
  const matches = filterProjectIconNames(query);
  const icons =
    savedIcon && !query.trim() && !matches.includes(savedIcon) ? [savedIcon, ...matches] : matches;
  const selectedColorProps = projectIconColorProps(color);
  const customColor = isProjectIconHexColor(color) ? color : null;
  const invalidHex = customColorOpen && parseProjectIconHexColor(hexInput) === null;
  const chooseCustomColor = () => {
    const seed = projectIconColorHex(color);
    setCustomColorOpen(true);
    setColor(seed);
    if (!customColor) setHexInput(seed.toUpperCase());
  };
  const monogram = letters.normalize("NFKC").trim().toUpperCase();
  const validMonogram = isValidProjectMonogram(monogram);
  const customEmojiEntered = customEmoji.trim() !== "";
  const invalidCustomEmoji = customEmojiEntered && firstEmoji(customEmoji) === null;
  const emojiChosen = customEmojiEntered
    ? !invalidCustomEmoji
    : PROJECT_EMOJIS.some((option) => option.emoji === emoji);
  const canSave =
    (mode !== "monogram" || validMonogram) &&
    (mode !== "emoji" || emojiChosen) &&
    (mode === "emoji" || !invalidHex);
  const save = () => {
    if (!canSave) return;
    onSelect(
      mode === "monogram"
        ? { kind: "monogram", text: monogram, color }
        : mode === "lucide"
          ? { kind: "lucide", name: iconName, color }
          : { kind: "emoji", emoji },
    );
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Choose project icon</T>
        </DialogTitle>
        <DialogDescription>
          <T>Choose an icon, emoji, or monogram.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex min-h-0 flex-col">
        <ToggleGroup
          aria-label={gt`Icon type`}
          variant="segmented"
          value={[mode]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "lucide" || value === "emoji" || value === "monogram") setMode(value);
          }}
        >
          <Toggle value="lucide">
            <T>Icons</T>
          </Toggle>
          <Toggle value="emoji">
            <T>Emoji</T>
          </Toggle>
          <Toggle value="monogram">
            <T>Monogram</T>
          </Toggle>
        </ToggleGroup>

        {mode !== "emoji" ? (
          <div>
            <div className="mb-2 text-xs font-medium text-muted-foreground">
              <T>Color</T>
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt`Icon color`}>
              {PROJECT_ICON_COLORS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-label={m(option.label)}
                  aria-pressed={color === option.value}
                  className={cn(
                    "flex size-6 items-center justify-center rounded-full border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    color === option.value && "border-foreground/64",
                  )}
                  onClick={() => {
                    setColor(option.value);
                    setCustomColorOpen(false);
                    setHexInput("");
                  }}
                >
                  <span className={cn("size-4 rounded-full", option.swatchClassName)} />
                </button>
              ))}
              <button
                type="button"
                aria-label={gt`Custom color`}
                aria-pressed={customColor !== null}
                aria-expanded={customColorOpen}
                className={cn(
                  "flex size-6 items-center justify-center rounded-full border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  customColor !== null && "border-foreground/64",
                )}
                onClick={chooseCustomColor}
              >
                <span
                  className="size-4 rounded-full"
                  style={{ background: customColor ?? CUSTOM_SWATCH_GRADIENT }}
                />
              </button>
            </div>
            {customColorOpen ? (
              <div className="mt-2.5 flex items-center gap-2">
                {/* The native well opens the system colour picker. */}
                <input
                  type="color"
                  aria-label={gt`Pick a color`}
                  value={customColor ?? projectIconColorHex(color)}
                  className="size-8 shrink-0 cursor-pointer rounded-md border border-input bg-transparent p-0.5 [&::-moz-color-swatch]:rounded-sm [&::-moz-color-swatch]:border-0 [&::-webkit-color-swatch]:rounded-sm [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0"
                  onChange={(event) => {
                    const next = parseProjectIconHexColor(event.currentTarget.value);
                    if (!next) return;
                    setColor(next);
                    setHexInput(next.toUpperCase());
                  }}
                />
                <Input
                  value={hexInput}
                  aria-label={gt`Hex color`}
                  aria-describedby="project-icon-hex-hint"
                  aria-invalid={invalidHex}
                  placeholder="#FF6B35"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={7}
                  className="w-28"
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setHexInput(value);
                    const next = parseProjectIconHexColor(value);
                    if (next) setColor(next);
                  }}
                />
                <p
                  id="project-icon-hex-hint"
                  className={cn(
                    "text-xs",
                    invalidHex ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {invalidHex ? <T>Use a hex color like #FF6B35</T> : <T>Any hex color</T>}
                </p>
              </div>
            ) : null}
          </div>
        ) : null}

        {mode === "lucide" ? (
          <>
            {/* Native search inputs clear on Escape even during IME composition. */}
            <Input
              type="text"
              role="searchbox"
              value={query}
              aria-label={gt`Search Lucide icons`}
              placeholder={gt`Search all Lucide icons`}
              onChange={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key !== "Escape" ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229
                )
                  return;
                if (!query && !event.repeat) return;
                event.stopPropagation();
                setQuery("");
              }}
            />
            {/* A fixed height keeps the centered dialog still as results change; the wrapper
                sizes it because ScrollArea's own `size-full` beats a height class. */}
            <div className="h-64">
              <ScrollArea scrollFade>
                {icons.length === 0 ? (
                  <p className="py-8 text-center text-sm text-muted-foreground">
                    <T>No icons found.</T>
                  </p>
                ) : (
                  <div className="grid grid-cols-8 gap-1 p-0.5 sm:grid-cols-10">
                    {icons.map((name) => (
                      <button
                        key={name}
                        type="button"
                        aria-label={iconLabel(name)}
                        aria-pressed={iconName === name}
                        className={cn(
                          "flex aspect-square items-center justify-center rounded-md border border-transparent outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          iconName === name && "border-border bg-accent",
                          selectedColorProps.className,
                        )}
                        style={selectedColorProps.style}
                        onClick={() => setIconName(name)}
                      >
                        <PickerIcon name={name} />
                      </button>
                    ))}
                  </div>
                )}
              </ScrollArea>
            </div>
          </>
        ) : mode === "monogram" ? (
          <div className="flex items-center gap-4 py-2">
            <ProjectMonogram
              text={validMonogram ? monogram : automatic.monogram}
              color={color}
              className="size-12"
            />
            <div className="flex-1 space-y-2">
              <label htmlFor="project-monogram" className="text-sm font-medium">
                <T>Letters</T>
              </label>
              <Input
                id="project-monogram"
                value={letters}
                onChange={(event) => setLetters(event.currentTarget.value)}
                aria-describedby="project-monogram-hint"
                aria-invalid={!validMonogram}
                autoComplete="off"
              />
              <p id="project-monogram-hint" className="text-xs text-muted-foreground">
                <T>One or two letters or numbers.</T>
              </p>
            </div>
          </div>
        ) : (
          <>
            <ScrollArea scrollFade className="max-h-64">
              <div className="grid grid-cols-8 gap-1 p-0.5 sm:grid-cols-10">
                {PROJECT_EMOJIS.map((option) => (
                  <button
                    key={option.emoji}
                    type="button"
                    aria-label={m(option.label)}
                    aria-pressed={emoji === option.emoji}
                    className={cn(
                      "flex aspect-square items-center justify-center rounded-md border border-transparent text-xl outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      emoji === option.emoji && "border-border bg-accent",
                    )}
                    onClick={() => {
                      setEmoji(option.emoji);
                      setCustomEmoji("");
                    }}
                  >
                    {option.emoji}
                  </button>
                ))}
              </div>
            </ScrollArea>
            <div>
              <div className="mb-2 text-xs font-medium text-muted-foreground">
                <T>Or paste any emoji</T>
              </div>
              <Input
                value={customEmoji}
                aria-label={gt`Custom emoji`}
                placeholder={gt`Paste an emoji`}
                aria-invalid={invalidCustomEmoji}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setCustomEmoji(value);
                  const nextEmoji = firstEmoji(value);
                  if (nextEmoji) setEmoji(nextEmoji);
                }}
              />
            </div>
          </>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button onClick={save} disabled={!canSave}>
          <T>Save icon</T>
        </Button>
      </DialogFooter>
    </>
  );
}
