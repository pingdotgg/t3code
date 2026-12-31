import { rankSearchSections } from "@t3tools/client-runtime/sakuban";
import type { Section, SpecWorkspace } from "@t3tools/shared/sakuban";
import { Plural, T, useGT, useMessages, Var } from "gt-react";
import { CornerDownLeftIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { CommandDialog, CommandDialogPopup } from "~/components/ui/command";
import { Kbd } from "~/components/ui/kbd";
import { cn, isMacPlatform } from "~/lib/utils";
import { isEditableTarget } from "./sakubanKeys";
import { SECTION_STATUS_LABELS, SectionStatusDot } from "./SakubanSectionMeta";

function findBodySnippet(section: Section, rawQuery: string): string | null {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return null;
  if (section.title.toLowerCase().includes(query)) return null;
  const body = section.body;
  const index = body.toLowerCase().indexOf(query);
  if (index === -1) return null;
  const lineStart = body.lastIndexOf("\n", index) + 1;
  const lineEndIndex = body.indexOf("\n", index);
  const line = body.slice(lineStart, lineEndIndex === -1 ? body.length : lineEndIndex).trim();
  return line.length > 0 ? line : null;
}

export function SakubanSearchInput({
  workspace,
  selectedRef,
  onSelectSection,
  onCloseFocus,
}: {
  readonly workspace: SpecWorkspace | null;
  readonly selectedRef: string | null;
  readonly onSelectSection: (ref: string) => void;
  readonly onCloseFocus?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds Cmd/Ctrl+F to open the centered section search modal
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      if (isEditableTarget(event.target) && event.target !== inputRef.current) return;
      event.preventDefault();
      setOpen(true);
      setActiveIndex(0);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const chaptersByKey = new Map(
    (workspace?.chapters ?? []).map((chapter) => [chapter.key, chapter]),
  );

  const allMatches = workspace
    ? rankSearchSections(workspace, query, workspace.sections.length)
    : [];
  const matches = allMatches.slice(0, 50);
  const clampedIndex = matches.length === 0 ? 0 : Math.min(activeIndex, matches.length - 1);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the keyboard-highlighted listbox option scrolled into view
  useEffect(() => {
    if (!open) return;
    optionRefs.current[clampedIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, clampedIndex]);

  const shortcutHint = isMacPlatform(navigator.platform) ? "⌘F" : "Ctrl+F";

  const closeModal = () => {
    setOpen(false);
    setQuery("");
    setActiveIndex(0);
    onCloseFocus?.();
  };

  const handleSelect = (ref: string) => {
    onSelectSection(ref);
    closeModal();
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          setActiveIndex(0);
        }}
        className="flex h-7 w-full max-w-64 min-w-36 items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <SearchIcon className="size-3.5 shrink-0" />
        <span className="truncate">
          <T>Search sections…</T>
        </span>
        <Kbd aria-hidden className="ms-auto shrink-0">
          {shortcutHint}
        </Kbd>
      </button>

      {workspace ? (
        <CommandDialog
          open={open}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) closeModal();
            else setOpen(true);
          }}
        >
          <CommandDialogPopup aria-label={gt`Find section`} className="max-w-lg">
            <div className="flex items-center gap-2 border-b border-border/70 px-3 py-2.5">
              <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-expanded={true}
                aria-autocomplete="list"
                aria-controls={listboxId}
                aria-activedescendant={
                  matches.length > 0 ? `${listboxId}-opt-${clampedIndex}` : undefined
                }
                aria-label={gt`Search sections`}
                placeholder={gt`Search sections…`}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    if (matches.length > 0) {
                      setActiveIndex((prev) => (prev + 1) % matches.length);
                    }
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    if (matches.length > 0) {
                      setActiveIndex((prev) => (prev - 1 + matches.length) % matches.length);
                    }
                  } else if (event.key === "Enter") {
                    event.preventDefault();
                    const target = matches[clampedIndex];
                    if (target) handleSelect(target.ref);
                  }
                }}
                className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
              />
              {query.length > 0 ? (
                <button
                  type="button"
                  aria-label={gt`Clear search`}
                  onClick={() => {
                    setQuery("");
                    setActiveIndex(0);
                    inputRef.current?.focus();
                  }}
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <XIcon className="size-3.5" />
                </button>
              ) : null}
              <Kbd aria-hidden className="shrink-0">
                Esc
              </Kbd>
            </div>

            <div
              id={listboxId}
              role="listbox"
              aria-label={gt`Matching sections`}
              className="max-h-80 overflow-y-auto p-1.5"
            >
              {matches.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                  <T>No matching sections.</T>
                </div>
              ) : (
                matches.map((section, index) => {
                  const chapter = chaptersByKey.get(section.chapterKey);
                  const isHighlighted = index === clampedIndex;
                  const isCurrent = section.ref === selectedRef;
                  const snippet = findBodySnippet(section, query);

                  return (
                    <button
                      key={section.ref}
                      ref={(node) => {
                        optionRefs.current[index] = node;
                      }}
                      id={`${listboxId}-opt-${index}`}
                      type="button"
                      tabIndex={-1}
                      role="option"
                      aria-selected={isHighlighted}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => handleSelect(section.ref)}
                      className={cn(
                        "flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-start outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        isHighlighted ? "bg-accent text-accent-foreground" : "text-foreground",
                      )}
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate text-sm font-medium">{section.title}</span>
                        {chapter ? (
                          <span
                            dir="ltr"
                            className="truncate font-mono text-2xs text-muted-foreground"
                          >
                            {chapter.path} · {section.ref}
                          </span>
                        ) : null}
                        {snippet ? (
                          <span className="truncate text-2xs text-muted-foreground/90">
                            {snippet}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {section.status ? (
                          <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                            <SectionStatusDot status={section.status} />
                            <span>{m(SECTION_STATUS_LABELS[section.status])}</span>
                          </span>
                        ) : null}
                        {isCurrent ? (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                            <T>Current</T>
                          </span>
                        ) : null}
                        {isHighlighted ? (
                          <CornerDownLeftIcon className="size-3.5 text-muted-foreground" />
                        ) : null}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className="flex items-center justify-between border-t border-border/70 bg-muted/30 px-3 py-1.5 text-2xs text-muted-foreground">
              <span>
                {allMatches.length > matches.length ? (
                  <T>
                    Showing <Var>{matches.length}</Var> of <Var>{allMatches.length}</Var> sections
                  </T>
                ) : (
                  <T>
                    <Plural
                      n={matches.length}
                      one={
                        <>
                          <Var>{matches.length}</Var> section
                        </>
                      }
                    >
                      <Var>{matches.length}</Var> sections
                    </Plural>
                  </T>
                )}
              </span>
              <span>
                <T>↑↓ navigate · Enter jump · Esc close</T>
              </span>
            </div>
          </CommandDialogPopup>
        </CommandDialog>
      ) : null}
    </>
  );
}
