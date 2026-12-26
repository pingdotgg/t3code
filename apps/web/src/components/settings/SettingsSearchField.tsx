import { useNavigate, useLocation } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { SearchIcon, XIcon } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { PickerRowContent } from "../ui/picker-row-content";
import {
  SidebarContent,
  SidebarGroup,
  SidebarInput,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../ui/sidebar";
import { scrollToSettingsTarget } from "./settingsLayout";
import {
  revealSettingsSearchTarget,
  searchSettings,
  SETTINGS_SECTION_LABELS,
  type SettingsSearchItem,
} from "./settingsSearch";
import { SETTINGS_SECTION_ICONS } from "./settingsSectionIcons";
import { useAvailableSettingsSearchItems } from "./useAvailableSettingsSearchItems";
import { useSettingsSectionPrefetch } from "./useSettingsSectionPrefetch";

function scrollResultIntoView(row: HTMLElement | null) {
  row?.scrollIntoView({ block: "nearest" });
}

/** The settings search field. Its results take the place of `children` while there is a query. */
export function SettingsSearch({
  pathname,
  variant = "sidebar",
  autoFocus = false,
  onNavigate,
  children,
}: {
  readonly pathname: string;
  /** `page` is the large field on the overview. */
  readonly variant?: "sidebar" | "page";
  readonly autoFocus?: boolean;
  readonly onNavigate?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const listId = useId();
  const preloadSection = useSettingsSectionPrefetch();
  const currentHash = useLocation({ select: (location) => location.hash });
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const [scrollActiveResult, setScrollActiveResult] = useState(true);
  const results = searchSettings(query, useAvailableSettingsSearchItems(), m);
  const isSearching = query.trim().length > 0;
  const hasResults = results.length > 0;
  const maxResultIndex = Math.max(results.length - 1, 0);
  // Persist the clamp so a shrink-then-recover of results keeps the clamped highlight.
  if (activeResultIndex > maxResultIndex) {
    setScrollActiveResult(true);
    setActiveResultIndex(maxResultIndex);
  }

  const changeQuery = (next: string) => {
    setQuery(next);
    setScrollActiveResult(true);
    setActiveResultIndex(0);
  };
  const openResult = (item: SettingsSearchItem) => {
    const targetId = item.targetId ?? item.id;
    revealSettingsSearchTarget(targetId);
    onNavigate?.();
    if (pathname === item.to && currentHash.replace(/^#/, "") === targetId) {
      scrollToSettingsTarget(targetId);
      return;
    }
    void navigate({
      to: item.to,
      hash: targetId,
      // From the overview the page is a step forward; between pages it replaces the one shown.
      replace: variant !== "page",
      hashScrollIntoView: false,
      state: { settingsTargetHighlight: true },
    });
  };
  const moveActive = (step: 1 | -1) => {
    const next = (activeResultIndex + step + results.length) % results.length;
    setScrollActiveResult(true);
    setActiveResultIndex(next);
    const result = results[next];
    if (result) preloadSection(result.to);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (results.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const result = results[activeResultIndex];
      if (result) openResult(result);
    }
  };
  // Escape clears the query first, from the field and from its results.
  const handleEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (!query && !event.repeat) return;
    event.preventDefault();
    event.stopPropagation();
    changeQuery("");
    inputRef.current?.focus();
  };

  const field = (
    <div
      className={cn(
        "flex items-center text-sm",
        variant === "page"
          ? "h-11 gap-2 rounded-xl border border-border/60 bg-card/40 px-3.5 focus-within:border-ring/60"
          : "h-8 gap-(--sidebar-control-gap) rounded-md px-(--sidebar-row-content-inset) font-medium text-sidebar-foreground/85 hover:bg-sidebar-row-hover focus-within:bg-sidebar-row-hover hover:text-sidebar-foreground",
      )}
    >
      <SearchIcon className="size-4 shrink-0 text-sidebar-muted-foreground/80" />
      {/* Native search inputs clear on Escape even during IME composition. */}
      <SidebarInput
        ref={inputRef}
        nativeInput
        autoFocus={autoFocus}
        type="text"
        data-settings-search=""
        value={query}
        onChange={(event) => changeQuery(event.currentTarget.value)}
        onKeyDown={handleKeyDown}
        placeholder={variant === "page" ? gt`Search settings` : gt`Search`}
        aria-label={gt`Search settings`}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={isSearching && hasResults}
        aria-controls={isSearching && hasResults ? listId : undefined}
        aria-activedescendant={
          isSearching && results[activeResultIndex]
            ? `${listId}-${results[activeResultIndex].id}`
            : undefined
        }
        placeholderTone="page"
        className="min-w-0 flex-1"
      />
      {isSearching ? (
        <Button
          type="button"
          size="icon-micro"
          variant="ghost-muted"
          className="shrink-0"
          aria-label={gt`Clear settings search`}
          onClick={() => {
            changeQuery("");
            inputRef.current?.focus();
          }}
        >
          <XIcon className="size-3" />
        </Button>
      ) : (
        <Kbd>/</Kbd>
      )}
    </div>
  );
  const content = !isSearching ? (
    children
  ) : hasResults ? (
    <SidebarMenu id={listId} role="listbox" aria-label={gt`Settings search results`}>
      {results.map((item, index) => {
        const Icon = SETTINGS_SECTION_ICONS[item.to];
        return (
          <SidebarMenuItem
            key={item.id}
            role="presentation"
            ref={
              scrollActiveResult && index === activeResultIndex ? scrollResultIntoView : undefined
            }
          >
            <SidebarMenuButton
              id={`${listId}-${item.id}`}
              role="option"
              aria-selected={index === activeResultIndex}
              tabIndex={-1}
              size="sm"
              isActive={index === activeResultIndex}
              className="h-auto min-h-10"
              onMouseMove={() => {
                setScrollActiveResult(false);
                setActiveResultIndex(index);
              }}
              onPointerEnter={() => preloadSection(item.to)}
              onClick={() => openResult(item)}
            >
              <PickerRowContent
                icon={<Icon className="size-4 shrink-0 text-(--sidebar-icon-color)" />}
                title={
                  <span className="truncate text-sm font-medium text-sidebar-foreground">
                    {m(item.title)}
                  </span>
                }
                description={
                  <span className="truncate text-2xs text-sidebar-muted-foreground">
                    {m(SETTINGS_SECTION_LABELS[item.to])}
                  </span>
                }
              />
            </SidebarMenuButton>
          </SidebarMenuItem>
        );
      })}
    </SidebarMenu>
  ) : (
    <p role="status" className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
      <T>No settings found</T>
    </p>
  );
  return variant === "page" ? (
    <div onKeyDown={handleEscape} className="flex min-w-0 flex-col gap-3">
      {field}
      {content}
    </div>
  ) : (
    <div onKeyDown={handleEscape} className="flex min-h-0 flex-1 flex-col">
      <SidebarContent fixedHeader={<SidebarGroup>{field}</SidebarGroup>}>
        <SidebarGroup>{content}</SidebarGroup>
      </SidebarContent>
    </div>
  );
}
