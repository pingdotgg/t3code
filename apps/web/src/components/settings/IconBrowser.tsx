import { loadIconEmoji, searchIconEmoji } from "@t3tools/client-runtime/icon-search";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useGT, useMessages, T } from "gt-react";
import { createElement, use, useRef, useState, type KeyboardEvent } from "react";
import {
  BriefcaseBusinessIcon,
  CodeXmlIcon,
  FilesIcon,
  LayoutGridIcon,
  ShapesIcon,
  CircleCheckIcon,
  EarthIcon,
} from "lucide-react";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { cn } from "../../lib/utils";
import { observeIntersection } from "../../lib/observeIntersection";
import {
  filterProjectIconNames,
  PROJECT_ICON_CATEGORIES,
  PROJECT_EMOJIS,
  firstEmoji,
} from "../../projectIconOptions";
import { ScrollArea } from "../ui/scroll-area";
import { SettingsSearchInput } from "./SettingsSearchInput";
import type { ProjectIconDraft } from "./ProjectIconPickerDialog";
import { projectIconColorClassName } from "../../projectIconColors";

const sectionSymbols = [
  LayoutGridIcon,
  BriefcaseBusinessIcon,
  CodeXmlIcon,
  FilesIcon,
  CircleCheckIcon,
  ShapesIcon,
  EarthIcon,
];
const pageSize = 96;

function iconLabel(name: string) {
  return name
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function navigateGrid(event: KeyboardEvent<HTMLButtonElement>) {
  const button = event.currentTarget;
  const grid = button.parentElement;
  if (!grid) return;
  if (!event.key.startsWith("Arrow")) return;
  const columns =
    grid.ownerDocument.defaultView?.getComputedStyle(grid).gridTemplateColumns.split(" ").length ??
    1;
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: columns, ArrowUp: -columns }[event.key];
  if (!step) return;
  event.preventDefault();
  const index = Array.prototype.indexOf.call(grid.children, button);
  const next = grid.children.item(index + step);
  if (next) (next as HTMLButtonElement).focus();
}

type Option = { value: string; label: string };

function IconGrid({
  options,
  draft,
  selected,
  pick,
}: {
  options: readonly Option[];
  draft: ProjectIconDraft;
  selected: string | undefined;
  pick: (value: string) => void;
}) {
  const [limit, setLimit] = useState(pageSize);
  const [focused, setFocused] = useState<string>();
  const visible = options.slice(0, limit);
  const active = focused ?? selected;
  const tabStop = visible.find((item) => item.value === active) ?? visible[0];
  return (
    <ScrollArea radius="none" viewportTabIndex={-1}>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(2.25rem,1fr))] gap-y-0.5 p-2 sm:px-3">
        {visible.map((option) => {
          const chosen = selected === option.value;
          const icon = draft.mode === "lucide" ? lucideIconByName(option.value) : null;
          return (
            <SharedTooltipTrigger
              key={option.value}
              label={option.label}
              render={
                <button
                  type="button"
                  aria-label={option.label}
                  aria-pressed={chosen}
                  tabIndex={option === tabStop ? 0 : -1}
                  onClick={() => pick(option.value)}
                  onFocus={() => setFocused(option.value)}
                  onKeyDown={navigateGrid}
                  className={cn(
                    "relative grid size-9 cursor-pointer place-items-center justify-self-center rounded-lg text-lg text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset forced-colors:aria-pressed:outline-2 forced-colors:aria-pressed:-outline-offset-2",
                    chosen && "bg-foreground/8 ring-1 ring-foreground/10 ring-inset",
                    chosen && icon && projectIconColorClassName(draft.color),
                  )}
                  style={chosen && icon ? { color: draft.hex } : undefined}
                >
                  {icon
                    ? createElement(icon, { className: "size-5", strokeWidth: 1.75 })
                    : option.value}
                </button>
              }
            />
          );
        })}
      </div>
      {limit < options.length ? (
        <div
          key={limit}
          className="h-px"
          ref={(node) => {
            if (!node) return;
            return observeIntersection(
              node,
              (entry) => {
                if (entry.isIntersecting) setLimit(limit + pageSize);
              },
              { root: node.closest('[data-slot="scroll-area-viewport"]'), rootMargin: "120px" },
            );
          }}
        />
      ) : null}
      {!options.length ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          <T>No icons found.</T>
        </p>
      ) : null}
    </ScrollArea>
  );
}

export function IconBrowser({
  draft,
  savedIcon,
  hasIcon,
  change,
  children,
}: {
  draft: ProjectIconDraft;
  savedIcon: string | undefined;
  hasIcon: boolean;
  change: (next: ProjectIconDraft) => void;
  children: React.ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const [iconQuery, setIconQuery] = useState("");
  const [emojiQuery, setEmojiQuery] = useState("");
  const [section, setSection] = useState(0);
  const grid = useRef<HTMLDivElement>(null);
  const emoji = draft.mode === "emoji";
  const query = emoji ? emojiQuery : iconQuery;
  const selected = hasIcon ? (emoji ? draft.emoji : draft.iconName) : undefined;
  const pick = (value: string) =>
    change(emoji ? { ...draft, emoji: value } : { ...draft, iconName: value });
  const search = emoji ? gt`Search or paste emoji` : gt`Search icons`;
  const category = PROJECT_ICON_CATEGORIES[section - 1];
  const pasted = emoji ? firstEmoji(query) : null;
  const entries = emoji ? use(loadIconEmoji()) : [];
  const suggestions = PROJECT_EMOJIS.map((item) => ({ value: item.emoji, label: m(item.label) }));
  const names = draft.mode !== "lucide" ? [] : (category?.icons ?? filterProjectIconNames(query));
  const options: readonly Option[] = emoji
    ? pasted
      ? [{ value: pasted, label: pasted }]
      : searchIconEmoji(entries, query, suggestions)
    : (savedIcon && !category && !query.trim()
        ? [savedIcon, ...names.filter((name) => name !== savedIcon)]
        : names
      ).map((name) => ({ value: name, label: iconLabel(name) }));
  return (
    <>
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-3 px-4 pb-3">
        {children}
        {draft.mode !== "monogram" ? (
          <div className="min-w-36 flex-1">
            <SettingsSearchInput
              label={search}
              placeholder={search}
              value={query}
              onChange={(value) => {
                if (emoji) {
                  setEmojiQuery(value);
                  const symbol = firstEmoji(value);
                  if (symbol) pick(symbol);
                } else {
                  setIconQuery(value);
                  setSection(0);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "Enter") {
                  event.preventDefault();
                  if (event.key === "Enter" && options[0]) pick(options[0].value);
                  grid.current?.querySelector<HTMLButtonElement>("button")?.focus();
                }
              }}
            />
          </div>
        ) : null}
      </div>
      {draft.mode !== "monogram" ? (
        <div className="flex h-60 min-h-32 border-t border-border/60">
          {!emoji ? (
            <div className="w-12 shrink-0 overflow-y-auto border-e border-border/60 bg-foreground/2 p-2 sm:w-31">
              {[
                gt({ context: "all icons" })`All`,
                ...PROJECT_ICON_CATEGORIES.map((c) => m(c.label)),
              ].map((label, index) => {
                const SectionIcon = sectionSymbols[index] ?? LayoutGridIcon;
                return (
                  <SharedTooltipTrigger
                    key={label}
                    label={label}
                    render={
                      <button
                        type="button"
                        aria-label={label}
                        aria-pressed={index === section}
                        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-xs font-medium text-muted-foreground outline-none hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:bg-foreground/7 aria-pressed:text-foreground"
                        onClick={() => {
                          setSection(index);
                          setIconQuery("");
                        }}
                      >
                        <SectionIcon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
                        <span className="hidden truncate sm:block">{label}</span>
                      </button>
                    }
                  />
                );
              })}
            </div>
          ) : null}
          <div className="min-w-0 flex-1" ref={grid}>
            <IconGrid
              key={draft.mode + ":" + section + ":" + query}
              options={options}
              draft={draft}
              selected={selected}
              pick={pick}
            />
          </div>
        </div>
      ) : null}
    </>
  );
}
