import { deriveProjectIdentity } from "../../projectIdentity";
import { textDirection } from "~/textDirection";
import type { ProjectIconColor, ProjectIconOverride } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { SearchIcon } from "lucide-react";
import { createElement, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  filterProjectIconNames,
  firstEmoji,
  isValidProjectMonogram,
  PROJECT_EMOJI_CATEGORIES,
  PROJECT_EMOJIS,
  PROJECT_ICON_CATEGORIES,
  PROJECT_ICON_COLORS,
  projectIconColorClassName,
} from "../../projectIconOptions";
import { cn } from "~/lib/utils";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { ProjectIconGlyph } from "../ProjectFavicon";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const DEFAULT_ICON = "folder-code";
const OPTION_CLASS_NAME =
  "flex size-9 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring forced-colors:aria-pressed:outline-2 forced-colors:aria-pressed:outline-solid forced-colors:aria-pressed:-outline-offset-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:aria-pressed:focus-visible:outline-4 forced-colors:aria-pressed:focus-visible:outline-double forced-colors:aria-pressed:focus-visible:-outline-offset-4";
const SELECTED_OPTION_CLASS_NAME = "bg-accent ring-1 ring-inset ring-border";
const GRID_CLASS_NAME = "grid grid-cols-[repeat(auto-fill,minmax(2.25rem,1fr))] gap-0.5";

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

function PickerSectionLabel({ children }: { children: ReactNode }) {
  return <div className="mb-1.5 text-xs font-medium text-muted-foreground">{children}</div>;
}

function IconGrid({
  names,
  selected,
  colorClassName,
  onSelect,
}: {
  readonly names: ReadonlyArray<string>;
  readonly selected: string | null;
  readonly colorClassName: string;
  readonly onSelect: (name: string) => void;
}) {
  return (
    <div className={GRID_CLASS_NAME}>
      {names.map((name) => (
        <button
          key={name}
          type="button"
          aria-label={iconLabel(name)}
          aria-pressed={selected === name}
          className={cn(
            OPTION_CLASS_NAME,
            selected === name && [SELECTED_OPTION_CLASS_NAME, colorClassName],
          )}
          onClick={() => onSelect(name)}
        >
          <PickerIcon name={name} />
        </button>
      ))}
    </div>
  );
}

function LucideIconPane({
  draft,
  savedIcon,
  active,
  onDraftChange,
}: {
  readonly draft: ProjectIconDraft;
  readonly savedIcon: string | null;
  readonly active: boolean;
  readonly onDraftChange: (draft: ProjectIconDraft) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const matches = filterProjectIconNames(query);
  const colorClassName = projectIconColorClassName(draft.color);
  const select = (iconName: string) => onDraftChange({ ...draft, iconName });
  const selected = active ? draft.iconName : null;
  // A saved or picked icon outside the sections stays visible at the top.
  const current = [...new Set([active ? draft.iconName : null, savedIcon])].filter(
    (name): name is string => name !== null && !matches.includes(name),
  );

  return (
    <div className="space-y-3">
      <InputGroup>
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        {/* Native search inputs clear on Escape even during IME composition. */}
        <InputGroupInput
          type="text"
          role="searchbox"
          value={query}
          aria-label={gt`Search Lucide icons`}
          placeholder={gt`Search all Lucide icons`}
          autoComplete="off"
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229)
              return;
            if (!query && !event.repeat) return;
            event.stopPropagation();
            setQuery("");
          }}
        />
      </InputGroup>
      {/* A fixed height keeps the centered dialog still as results change; the wrapper
        sizes it because ScrollArea's own `size-full` beats a height class. */}
      <div className="h-64">
        <ScrollArea scrollFade>
          <div className="space-y-3 p-0.5">
            {query.trim() ? (
              matches.length > 0 ? (
                <IconGrid
                  names={matches}
                  selected={selected}
                  colorClassName={colorClassName}
                  onSelect={select}
                />
              ) : (
                <p className="py-10 text-center text-sm text-muted-foreground">
                  <T>No icons found.</T>
                </p>
              )
            ) : (
              <>
                {current.length > 0 ? (
                  <section>
                    <PickerSectionLabel>
                      <T>Current</T>
                    </PickerSectionLabel>
                    <IconGrid
                      names={current}
                      selected={selected}
                      colorClassName={colorClassName}
                      onSelect={select}
                    />
                  </section>
                ) : null}
                {PROJECT_ICON_CATEGORIES.map((category) => (
                  <section key={category.icons[0]} aria-label={m(category.label)}>
                    <PickerSectionLabel>{m(category.label)}</PickerSectionLabel>
                    <IconGrid
                      names={category.icons}
                      selected={selected}
                      colorClassName={colorClassName}
                      onSelect={select}
                    />
                  </section>
                ))}
              </>
            )}
          </div>
        </ScrollArea>
      </div>
    </div>
  );
}

function EmojiPane({
  draft,
  active,
  pickedEmoji,
  onDraftChange,
  onPickedEmojiChange,
  onKeyDown,
}: {
  readonly draft: ProjectIconDraft;
  readonly active: boolean;
  readonly pickedEmoji: string;
  readonly onDraftChange: (draft: ProjectIconDraft) => void;
  readonly onPickedEmojiChange: (emoji: string) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [customEmoji, setCustomEmoji] = useState(
    PROJECT_EMOJIS.some((option) => option.emoji === draft.emoji) ? "" : draft.emoji,
  );
  return (
    <div className="space-y-3">
      <div className="h-56">
        <ScrollArea scrollFade>
          <div className="space-y-3 p-0.5">
            {PROJECT_EMOJI_CATEGORIES.map((category) => (
              <section key={category.emojis[0]?.emoji} aria-label={m(category.label)}>
                <PickerSectionLabel>{m(category.label)}</PickerSectionLabel>
                <div className={GRID_CLASS_NAME}>
                  {category.emojis.map((option) => (
                    <button
                      key={option.emoji}
                      type="button"
                      aria-label={m(option.label)}
                      aria-pressed={active && draft.emoji === option.emoji}
                      className={cn(
                        OPTION_CLASS_NAME,
                        "text-xl",
                        active && draft.emoji === option.emoji && SELECTED_OPTION_CLASS_NAME,
                      )}
                      onClick={() => {
                        setCustomEmoji("");
                        onPickedEmojiChange(option.emoji);
                        onDraftChange({ ...draft, emoji: option.emoji });
                      }}
                    >
                      {option.emoji}
                    </button>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </ScrollArea>
      </div>
      <div>
        <PickerSectionLabel>
          <T>Or paste any emoji</T>
        </PickerSectionLabel>
        <Input
          value={customEmoji}
          aria-label={gt`Custom emoji`}
          placeholder={gt`Paste an emoji`}
          aria-invalid={active && customEmoji.trim() !== "" && firstEmoji(customEmoji) === null}
          autoComplete="off"
          onChange={(event) => {
            const value = event.currentTarget.value;
            setCustomEmoji(value);
            onDraftChange({
              ...draft,
              emoji: value.trim() ? (firstEmoji(value) ?? value) : pickedEmoji,
            });
          }}
          onKeyDown={onKeyDown}
        />
      </div>
    </div>
  );
}

/**
 * The icon, emoji, and monogram picker. It is controlled, so a dialog can embed it and save the
 * draft with its other fields; `preview` shows the result where it will render. `onEnter` runs on
 * Enter in the letters and custom emoji fields, for hosts that are not a form.
 */
export function ProjectIconPicker({
  draft,
  savedIcon,
  active = true,
  onDraftChange,
  preview,
  onEnter,
}: {
  readonly draft: ProjectIconDraft;
  readonly savedIcon: string | null;
  /** False while an external icon choice (such as a project icon) is active instead of this picker. */
  readonly active?: boolean;
  readonly onDraftChange: (draft: ProjectIconDraft) => void;
  readonly preview: ReactNode;
  readonly onEnter?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  // Emptying the custom emoji box falls back to the grid pick. It lives here, not in
  // EmojiPane, because the pane remounts on every tab switch.
  const [pickedEmoji, setPickedEmoji] = useState(() =>
    PROJECT_EMOJIS.some((option) => option.emoji === draft.emoji) ? draft.emoji : "",
  );
  const validMonogram = isValidProjectMonogram(
    draft.letters.normalize("NFKC").trim().toUpperCase(),
  );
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
    <div className="space-y-4">
      {preview}
      <ToggleGroup
        aria-label={gt`Icon type`}
        variant="segmented"
        className="w-full *:flex-1"
        value={active ? [draft.mode] : []}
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

      {draft.mode !== "emoji" ? (
        <div>
          <PickerSectionLabel>
            <T>Color</T>
          </PickerSectionLabel>
          <div className="flex flex-wrap" role="group" aria-label={gt`Icon color`}>
            {PROJECT_ICON_COLORS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-label={m(option.label)}
                aria-pressed={active && draft.color === option.value}
                className="flex size-6 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => onDraftChange({ ...draft, color: option.value })}
              >
                <span
                  className={cn(
                    "size-3.5 rounded-full",
                    option.swatchClassName,
                    active &&
                      draft.color === option.value &&
                      "ring-2 ring-foreground/80 ring-offset-2 ring-offset-popover",
                  )}
                />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {draft.mode === "lucide" ? (
        <LucideIconPane
          draft={draft}
          savedIcon={savedIcon}
          active={active}
          onDraftChange={onDraftChange}
        />
      ) : draft.mode === "emoji" ? (
        <EmojiPane
          draft={draft}
          active={active}
          pickedEmoji={pickedEmoji}
          onDraftChange={onDraftChange}
          onPickedEmojiChange={setPickedEmoji}
          onKeyDown={enterKeyDown}
        />
      ) : (
        <div className="space-y-1.5">
          <label
            htmlFor="project-monogram"
            className="block text-xs font-medium text-muted-foreground"
          >
            <T>Letters</T>
          </label>
          <Input
            id="project-monogram"
            value={draft.letters}
            className="w-28"
            onChange={(event) => onDraftChange({ ...draft, letters: event.currentTarget.value })}
            onKeyDown={enterKeyDown}
            aria-describedby="project-monogram-hint"
            aria-invalid={active && !validMonogram}
            autoComplete="off"
          />
          <p
            id="project-monogram-hint"
            className={cn(
              "text-xs",
              !active || validMonogram ? "text-muted-foreground" : "text-destructive-foreground",
            )}
          >
            <T>One or two letters or numbers.</T>
          </p>
        </div>
      )}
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
        <DialogDescription>
          <T>Choose an icon, emoji, or monogram.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ProjectIconPicker
          draft={draft}
          savedIcon={current?.kind === "lucide" ? current.name : null}
          onDraftChange={setDraft}
          onEnter={save}
          preview={
            <div className="flex items-center gap-3 rounded-xl border bg-muted/40 p-3">
              <span className="flex size-11 shrink-0 items-center justify-center rounded-lg border bg-background">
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
          }
        />
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button onClick={save} disabled={!icon}>
          <T>Save icon</T>
        </Button>
      </DialogFooter>
    </>
  );
}
