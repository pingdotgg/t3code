import { deriveProjectIdentity } from "../../projectIdentity";
import { textDirection } from "~/textDirection";
import type { ProjectIconColor, ProjectIconOverride } from "@t3tools/contracts/project";
import { T, useGT, useMessages } from "gt-react";
import { createElement, useState, type KeyboardEvent } from "react";
import {
  filterProjectIconNames,
  firstEmoji,
  isValidProjectMonogram,
  PROJECT_EMOJIS,
  PROJECT_ICON_COLORS,
  projectIconColorClassName,
} from "../../projectIconOptions";
import { cn } from "~/lib/utils";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { ProjectIconGlyph } from "../ProjectFavicon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SettingsSearchInput } from "./SettingsSearchInput";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const DEFAULT_ICON = "folder-code";
const OPTION_CLASS_NAME =
  "flex size-9 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring forced-colors:aria-pressed:outline-2 forced-colors:aria-pressed:outline-solid forced-colors:aria-pressed:-outline-offset-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:aria-pressed:focus-visible:outline-4 forced-colors:aria-pressed:focus-visible:outline-double forced-colors:aria-pressed:focus-visible:-outline-offset-4";
const SELECTED_OPTION_CLASS_NAME = "bg-foreground/8";
// The side margins line the glyphs, not their hit areas, up with the fields.
const GRID_CLASS_NAME =
  "-mx-[0.5625rem] grid grid-cols-[repeat(auto-fill,2.25rem)] justify-between";

export interface ProjectIconDraft {
  readonly mode: ProjectIconOverride["kind"];
  readonly iconName: string;
  readonly color: ProjectIconColor;
  readonly letters: string;
  readonly emoji: string;
}

export function initialProjectIconDraft(
  current: ProjectIconOverride | null | undefined,
  name: string,
): ProjectIconDraft {
  const automatic = deriveProjectIdentity(name);
  return {
    mode: current?.kind ?? "lucide",
    iconName: current?.kind === "lucide" ? current.name : DEFAULT_ICON,
    color: current && current.kind !== "emoji" ? current.color : automatic.color,
    letters: current?.kind === "monogram" ? current.text : automatic.monogram,
    emoji: current?.kind === "emoji" ? current.emoji : "💻",
  };
}

/** Null when the monogram letters or the emoji are not valid yet. */
export function projectIconFromDraft(draft: ProjectIconDraft): ProjectIconOverride | null {
  if (draft.mode === "lucide") return { kind: "lucide", name: draft.iconName, color: draft.color };
  if (draft.mode === "emoji") {
    const emoji = firstEmoji(draft.emoji);
    return emoji ? { kind: "emoji", emoji } : null;
  }
  const text = draft.letters.normalize("NFKC").trim().toUpperCase();
  return isValidProjectMonogram(text) ? { kind: "monogram", text, color: draft.color } : null;
}

function PickerIcon({ name }: { name: string }) {
  const icon = lucideIconByName(name);
  return icon ? createElement(icon, { className: "size-4.5" }) : null;
}

function iconLabel(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * The icon, emoji, and monogram picker. It is controlled, so a dialog can embed it and save the
 * draft with its other fields. `onEnter` runs on Enter in the letters and custom emoji fields,
 * for hosts that are not a form.
 */
export function ProjectIconPicker({
  draft,
  hasIcon = true,
  savedIcon,
  onDraftChange,
  onEnter,
}: {
  readonly draft: ProjectIconDraft;
  /** False while the draft is only a starting point, so nothing is marked as chosen. */
  readonly hasIcon?: boolean;
  readonly savedIcon: string | null;
  readonly onDraftChange: (draft: ProjectIconDraft) => void;
  readonly onEnter?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const [customEmoji, setCustomEmoji] = useState(
    PROJECT_EMOJIS.some((option) => option.emoji === draft.emoji) ? "" : draft.emoji,
  );
  // Emptying the custom emoji box falls back to the grid pick.
  const [pickedEmoji, setPickedEmoji] = useState(() =>
    PROJECT_EMOJIS.some((option) => option.emoji === draft.emoji) ? draft.emoji : "",
  );
  const validMonogram = isValidProjectMonogram(
    draft.letters.normalize("NFKC").trim().toUpperCase(),
  );
  const matches = filterProjectIconNames(query);
  // A saved or picked icon outside the usual ones stays at the front.
  const iconNames = query.trim()
    ? matches
    : [
        ...new Set([
          ...[draft.iconName, savedIcon].filter(
            (name): name is string => name !== null && !matches.includes(name),
          ),
          ...matches,
        ]),
      ];
  const enterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      !onEnter ||
      event.key !== "Enter" ||
      event.repeat ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    )
      return;
    event.preventDefault();
    onEnter();
  };
  return (
    <div>
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          {draft.mode === "lucide" ? (
            <SettingsSearchInput
              label={gt`Search Lucide icons`}
              placeholder={gt`Search Lucide icons`}
              value={query}
              onChange={setQuery}
            />
          ) : draft.mode === "emoji" ? (
            <Input
              value={customEmoji}
              aria-label={gt`Custom emoji`}
              placeholder={gt`Paste an emoji`}
              aria-invalid={customEmoji.trim() !== "" && firstEmoji(customEmoji) === null}
              autoComplete="off"
              onChange={(event) => {
                const value = event.currentTarget.value;
                setCustomEmoji(value);
                onDraftChange({
                  ...draft,
                  emoji: value.trim() ? (firstEmoji(value) ?? value) : pickedEmoji,
                });
              }}
              onKeyDown={enterKeyDown}
            />
          ) : (
            <Input
              value={draft.letters}
              aria-label={gt`Letters`}
              onChange={(event) => onDraftChange({ ...draft, letters: event.currentTarget.value })}
              onKeyDown={enterKeyDown}
              aria-describedby="project-monogram-hint"
              aria-invalid={!validMonogram}
              autoComplete="off"
            />
          )}
        </div>
        <ToggleGroup
          aria-label={gt`Icon type`}
          value={[draft.mode]}
          onValueChange={(next) => {
            const mode = next[0];
            if (mode === "lucide" || mode === "emoji" || mode === "monogram") {
              onDraftChange({ ...draft, mode });
            }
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
      </div>

      {/* A fixed height keeps the dialog still between tabs and as results change. */}
      <div className="flex h-60 flex-col">
        {draft.mode !== "emoji" ? (
          <div
            className="-mx-1.5 mt-2 flex shrink-0 flex-wrap justify-between pointer-coarse:justify-start"
            role="group"
            aria-label={gt`Icon color`}
          >
            {PROJECT_ICON_COLORS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-label={m(option.label)}
                aria-pressed={draft.color === option.value}
                className="flex h-7 w-5.5 items-center justify-center rounded-md outline-none pointer-coarse:size-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => onDraftChange({ ...draft, color: option.value })}
              >
                <span
                  className={cn(
                    "size-2.5 rounded-full",
                    option.swatchClassName,
                    draft.color === option.value &&
                      "ring-1 ring-foreground/80 ring-offset-2 ring-offset-popover",
                  )}
                />
              </button>
            ))}
          </div>
        ) : null}
        {draft.mode === "monogram" ? (
          <p
            id="project-monogram-hint"
            className={cn(
              "mt-2 text-xs",
              validMonogram ? "text-muted-foreground" : "text-destructive",
            )}
          >
            <T>One or two letters or numbers.</T>
          </p>
        ) : (
          <div className="-mx-4 mt-1 min-h-0 flex-1">
            <ScrollArea scrollFade radius="none">
              <div className="px-4 pt-1 pb-3">
                {draft.mode === "emoji" ? (
                  <div className={GRID_CLASS_NAME}>
                    {PROJECT_EMOJIS.map((option) => {
                      const chosen = hasIcon && draft.emoji === option.emoji;
                      return (
                        <button
                          key={option.emoji}
                          type="button"
                          aria-label={m(option.label)}
                          aria-pressed={chosen}
                          className={cn(
                            OPTION_CLASS_NAME,
                            "text-lg",
                            chosen && SELECTED_OPTION_CLASS_NAME,
                          )}
                          onClick={() => {
                            setCustomEmoji("");
                            setPickedEmoji(option.emoji);
                            onDraftChange({ ...draft, emoji: option.emoji });
                          }}
                        >
                          {option.emoji}
                        </button>
                      );
                    })}
                  </div>
                ) : iconNames.length > 0 ? (
                  <div className={GRID_CLASS_NAME}>
                    {iconNames.map((name) => {
                      const chosen = hasIcon && draft.iconName === name;
                      return (
                        <button
                          key={name}
                          type="button"
                          aria-label={iconLabel(name)}
                          aria-pressed={chosen}
                          className={cn(
                            OPTION_CLASS_NAME,
                            chosen && [
                              SELECTED_OPTION_CLASS_NAME,
                              projectIconColorClassName(draft.color),
                            ],
                          )}
                          onClick={() => onDraftChange({ ...draft, iconName: name })}
                        >
                          <PickerIcon name={name} />
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="py-10 text-center text-sm text-muted-foreground">
                    <T>No icons found.</T>
                  </p>
                )}
              </div>
            </ScrollArea>
          </div>
        )}
      </div>
    </div>
  );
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
  const [draft, setDraft] = useState(() => initialProjectIconDraft(current, projectName));
  const icon = projectIconFromDraft(draft);
  const shown = icon ?? {
    kind: "monogram",
    text: deriveProjectIdentity(projectName).monogram,
    color: draft.color,
  };
  const save = () => {
    if (!icon) return;
    onSelect(icon);
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Choose project icon</T>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="flex items-center gap-3">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-border/60">
            <ProjectIconGlyph
              icon={shown}
              className={shown.kind === "monogram" ? "size-8" : "size-6"}
            />
          </span>
          <div className="min-w-0">
            <div className="truncate text-sm font-medium" dir={textDirection(projectName)}>
              {projectName}
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {shown.kind === "lucide"
                ? iconLabel(shown.name)
                : shown.kind === "emoji"
                  ? gt`Emoji`
                  : gt`Monogram`}
            </div>
          </div>
        </div>
        <ProjectIconPicker
          draft={draft}
          savedIcon={current?.kind === "lucide" ? current.name : null}
          onDraftChange={setDraft}
          onEnter={save}
        />
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button onClick={save} disabled={!icon}>
          <T>Save icon</T>
        </Button>
      </DialogFooter>
    </>
  );
}
