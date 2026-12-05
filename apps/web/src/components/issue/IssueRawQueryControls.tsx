import { ISSUE_LIST_RAW_QUERY_MAX_LENGTH } from "@t3tools/contracts";
import {
  AtSignIcon,
  Building2Icon,
  ChevronDownIcon,
  FolderGit2Icon,
  PenLineIcon,
  TerminalIcon,
  UserCheckIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon } from "~/components/ui/input-group";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";

import { pullRequestLabelColor } from "../pullRequest/pullRequestList.logic";
import { issueTrackerPresentation } from "./issuePresentation";
import {
  applyGitHubQuerySuggestion,
  getGitHubQuerySuggestions,
  parseGitHubQualifier,
  tokenizeGitHubQuery,
  type GitHubQueryAutocompleteContext,
  type GitHubQuerySuggestion,
} from "./issueRawQuerySyntax";

export interface GitHubIssueQueryPreset {
  readonly id: string;
  readonly label: string;
  readonly query: string;
  /** Places the cursor inside the query when the user needs to finish typing a qualifier value. */
  readonly caretOffset?: number;
  /** Wait for the user to finish typing before firing the search request. */
  readonly editOnly?: boolean;
}

const ORG_PREFIX = "is:issue state:open archived:false org:";
const CUSTOM_STARTER = "is:issue state:open archived:false ";

const GITHUB_ISSUE_QUERY_PRESETS = [
  {
    id: "my-repos",
    label: msg("My repositories"),
    query: "is:issue state:open archived:false user:@me sort:updated-desc",
  },
  {
    id: "assigned",
    label: msg("Assigned to me"),
    query: "is:issue state:open archived:false assignee:@me sort:updated-desc",
  },
  {
    id: "created",
    label: msg("Created by me"),
    query: "is:issue state:open archived:false author:@me sort:updated-desc",
  },
  {
    id: "mentioned",
    label: msg("Mentioning me"),
    query: "is:issue state:open archived:false mentions:@me sort:updated-desc",
  },
  {
    id: "org",
    label: msg("Organization…"),
    query: `${ORG_PREFIX} sort:updated-desc`,
    caretOffset: ORG_PREFIX.length,
    editOnly: true,
  },
] as const satisfies ReadonlyArray<GitHubIssueQueryPreset>;

const PRESET_ICON = {
  "my-repos": UserIcon,
  assigned: UserCheckIcon,
  created: PenLineIcon,
  mentioned: AtSignIcon,
  org: Building2Icon,
} as const;

const EMPTY_AUTOCOMPLETE_CONTEXT: GitHubQueryAutocompleteContext = {
  repos: [],
  owners: [],
  users: [],
  labels: [],
};

const QUERY_TOKEN_CLASS = {
  whitespace: undefined,
  text: "text-foreground",
  operator: "text-violet-600 dark:text-violet-300/90",
  paren: "text-foreground",
} as const;

function HighlightedGitHubQualifier({
  negated,
  name,
  value,
}: {
  negated: boolean;
  name: string;
  value: string;
}) {
  return (
    <>
      <span className="text-foreground">
        {negated ? "-" : null}
        {name}:
      </span>
      {/* Inline padding, margin, or borders here would shift the text away from the input caret. */}
      {value.length > 0 ? (
        <span className="rounded-xs bg-info/15 text-info-foreground">{value}</span>
      ) : null}
    </>
  );
}

function HighlightedGitHubSuggestion({ label }: { label: string }) {
  const qualifier = parseGitHubQualifier(label);
  if (qualifier === null) return label;
  return (
    <HighlightedGitHubQualifier
      negated={qualifier.negated}
      name={qualifier.key}
      value={qualifier.value}
    />
  );
}

function HighlightedGitHubQuery({ text }: { text: string }) {
  const tokens = tokenizeGitHubQuery(text);
  return (
    <>
      {tokens.map((token) => {
        if (token.kind !== "qualifier") {
          // A `-` negating a group is an operator token but reads as plain text, like `-label:`.
          const tone = token.raw === "-" ? "text" : token.kind;
          return (
            <span key={token.start} className={QUERY_TOKEN_CLASS[tone]}>
              {token.raw}
            </span>
          );
        }
        return (
          <span key={token.start}>
            <HighlightedGitHubQualifier
              negated={token.negated}
              name={token.key}
              value={token.value}
            />
          </span>
        );
      })}
    </>
  );
}

export function IssueRawQueryInput({
  value,
  busy,
  focusRequest,
  autocompleteContext = EMPTY_AUTOCOMPLETE_CONTEXT,
  onChange,
  onSubmit,
  onBlur,
  onExit,
}: {
  value: string;
  busy: boolean;
  focusRequest: { readonly token: number; readonly caret?: number | undefined } | null;
  autocompleteContext?: GitHubQueryAutocompleteContext;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  onBlur?: () => void;
  onExit: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const listboxId = useId();
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [caret, setCaret] = useState(value.length);
  // Nothing is preselected until the user explicitly navigates with ArrowDown/ArrowUp or pointer.
  const [selection, setSelection] = useState<{ readonly key: string; readonly index: number }>({
    key: "",
    index: -1,
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const GitHubIcon = issueTrackerPresentation("github").Icon;

  const autocomplete = getGitHubQuerySuggestions(value, caret, autocompleteContext);
  const suggestions = autocomplete.suggestions;
  const dropdownOpen = focused && !dismissed && suggestions.length > 0;
  const suggestionKey = `${autocomplete.replaceStart}:${autocomplete.replaceEnd}:${suggestions
    .map((item) => item.id)
    .join("|")}`;
  const rawIndex = selection.key === suggestionKey ? selection.index : -1;
  const highlightedIndex = rawIndex >= 0 && rawIndex < suggestions.length ? rawIndex : -1;

  const syncScroll = () => {
    const input = inputRef.current;
    const backdrop = backdropRef.current;
    if (input && backdrop) backdrop.scrollLeft = input.scrollLeft;
  };

  const readCaret = (element: HTMLInputElement) => {
    setCaret(element.selectionStart ?? element.value.length);
    syncScroll();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the input and positions the caret after selecting a query template
  useEffect(() => {
    if (focusRequest === null) return;
    const input = inputRef.current;
    if (!input) return;
    const nextCaret = focusRequest.caret ?? input.value.length;
    input.focus();
    input.setSelectionRange(nextCaret, nextCaret);
    setCaret(nextCaret);
    setDismissed(false);
    const backdrop = backdropRef.current;
    if (backdrop) backdrop.scrollLeft = input.scrollLeft;
  }, [focusRequest]);

  const applySuggestion = (suggestion: GitHubQuerySuggestion) => {
    const applied = applyGitHubQuerySuggestion(value, autocomplete, suggestion);
    setCaret(applied.caret);
    setDismissed(false);
    setSelection({ key: "", index: -1 });
    onChange(applied.value);
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(applied.caret, applied.caret);
      syncScroll();
    });
  };

  const activeDescendant =
    dropdownOpen && highlightedIndex >= 0 ? `${listboxId}-option-${highlightedIndex}` : undefined;

  return (
    <div className="relative min-w-0 flex-1">
      <InputGroup className="min-w-0 flex-1">
        <InputGroupAddon>
          {busy ? (
            <Spinner aria-hidden className="size-4" />
          ) : (
            <GitHubIcon aria-hidden className="size-4" />
          )}
        </InputGroupAddon>
        <div className="relative min-w-0 flex-1 overflow-hidden">
          <div
            ref={backdropRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 inset-x-2 flex items-center overflow-hidden whitespace-pre font-mono text-base leading-9 sm:text-xs sm:leading-8"
          >
            {value.length > 0 ? <HighlightedGitHubQuery text={value} /> : null}
          </div>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={dropdownOpen}
            aria-controls={dropdownOpen ? listboxId : undefined}
            aria-activedescendant={activeDescendant}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            maxLength={ISSUE_LIST_RAW_QUERY_MAX_LENGTH}
            value={value}
            className="relative z-10 h-9 w-full min-w-0 bg-transparent px-2 font-mono text-base leading-9 text-transparent caret-foreground outline-none placeholder:text-muted-foreground/72 selection:bg-info/25 sm:h-8 sm:text-xs sm:leading-8"
            onFocus={(event) => {
              setFocused(true);
              setDismissed(false);
              readCaret(event.currentTarget);
            }}
            onBlur={() => {
              setFocused(false);
              setDismissed(false);
              setSelection({ key: "", index: -1 });
              onBlur?.();
            }}
            onClick={(event) => {
              setDismissed(false);
              readCaret(event.currentTarget);
            }}
            onKeyUp={(event) => {
              if (
                event.key === "ArrowDown" ||
                event.key === "ArrowUp" ||
                event.key === "Escape" ||
                event.key === "Enter" ||
                event.key === "Tab"
              ) {
                return;
              }
              readCaret(event.currentTarget);
            }}
            onScroll={syncScroll}
            onChange={(event) => {
              const next = event.currentTarget.value;
              setDismissed(false);
              setCaret(event.currentTarget.selectionStart ?? next.length);
              onChange(next);
              if ((event.nativeEvent as InputEvent).inputType === "insertFromPaste") {
                onSubmit(next);
              }
              requestAnimationFrame(syncScroll);
            }}
            onKeyDown={(event) => {
              const composing = event.nativeEvent.isComposing || event.keyCode === 229;
              if (composing) return;

              if (event.key === "ArrowDown") {
                if (suggestions.length > 0) {
                  event.preventDefault();
                  setDismissed(false);
                  const nextIndex =
                    !dropdownOpen || highlightedIndex < 0
                      ? 0
                      : (highlightedIndex + 1) % suggestions.length;
                  setSelection({ key: suggestionKey, index: nextIndex });
                }
                return;
              }

              if (event.key === "ArrowUp" && dropdownOpen) {
                event.preventDefault();
                const nextIndex =
                  highlightedIndex <= 0 ? suggestions.length - 1 : highlightedIndex - 1;
                setSelection({ key: suggestionKey, index: nextIndex });
                return;
              }

              if (event.key === "Tab" && !event.shiftKey && dropdownOpen && highlightedIndex >= 0) {
                const picked = suggestions[highlightedIndex];
                if (picked) {
                  event.preventDefault();
                  applySuggestion(picked);
                }
                return;
              }

              if (event.key === "Enter") {
                if (
                  !event.metaKey &&
                  !event.ctrlKey &&
                  dropdownOpen &&
                  highlightedIndex >= 0 &&
                  suggestions[highlightedIndex]
                ) {
                  event.preventDefault();
                  applySuggestion(suggestions[highlightedIndex]);
                  return;
                }
                setDismissed(true);
                onSubmit(event.currentTarget.value);
                return;
              }

              if (event.key !== "Escape" || event.defaultPrevented) return;
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.stopPropagation();
              if (dropdownOpen) {
                setDismissed(true);
                setSelection({ key: "", index: -1 });
                return;
              }
              onExit();
            }}
            placeholder="is:issue state:open archived:false user:@me sort:updated-desc"
            aria-label={gt`GitHub issue query`}
          />
        </div>
        <InputGroupAddon align="inline-end">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Exit GitHub query`}
            onClick={() => {
              setDismissed(true);
              onExit();
            }}
          >
            <XIcon aria-hidden className="size-3.5" />
          </Button>
        </InputGroupAddon>
      </InputGroup>

      {dropdownOpen ? (
        <div className="absolute inset-x-0 top-full z-40 mt-1.5 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-lg/10">
          <div
            id={listboxId}
            role="listbox"
            aria-label={gt`GitHub query suggestions`}
            className="max-h-72 overflow-y-auto p-1"
          >
            {suggestions.map((suggestion, index) => {
              const active = index === highlightedIndex;
              const dot = suggestion.color ? pullRequestLabelColor(suggestion.color) : null;
              return (
                <div
                  key={suggestion.id}
                  id={`${listboxId}-option-${index}`}
                  role="option"
                  aria-selected={active}
                  onMouseMove={() => {
                    if (highlightedIndex !== index) {
                      setSelection({ key: suggestionKey, index });
                    }
                  }}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    applySuggestion(suggestion);
                  }}
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                    active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-1.5 font-mono text-xs">
                    {dot ? (
                      <span
                        aria-hidden
                        className="size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: dot }}
                      />
                    ) : null}
                    <span className="truncate">
                      <HighlightedGitHubSuggestion label={suggestion.label} />
                    </span>
                  </span>
                  <span className="shrink-0 truncate text-muted-foreground">
                    {resolve(suggestion.description)}
                  </span>
                </div>
              );
            })}
          </div>
          <div className="flex items-center justify-between border-t bg-muted/30 px-2.5 py-1 text-2xs text-muted-foreground">
            <span>
              <T>Use arrow keys and Tab or Enter to complete, Enter to search</T>
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function IssueQueryMenu({
  active,
  onSelectPreset,
  onCustomQuery,
  onExit,
}: {
  active: boolean;
  onSelectPreset: (preset: GitHubIssueQueryPreset) => void;
  onCustomQuery: (starter: string) => void;
  onExit: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const GitHubIcon = issueTrackerPresentation("github").Icon;

  return (
    <Menu>
      <MenuTrigger aria-label={gt`GitHub query views`} render={<Button variant="outline" />}>
        <GitHubIcon aria-hidden className="size-4" />
        <span className="truncate">
          <T context="button opening GitHub issue query presets">GitHub query</T>
        </span>
        {active ? <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" /> : null}
        <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
      </MenuTrigger>
      <MenuPopup align="start">
        {active ? (
          <>
            <MenuItem onClick={onExit}>
              <FolderGit2Icon aria-hidden />
              <MenuItemLabel>
                <T>Workspace projects</T>
              </MenuItemLabel>
            </MenuItem>
            <MenuSeparator />
          </>
        ) : null}
        <MenuGroup>
          <MenuGroupLabel>
            <T>GitHub search</T>
          </MenuGroupLabel>
          {GITHUB_ISSUE_QUERY_PRESETS.map((preset) => {
            const Icon = PRESET_ICON[preset.id];
            return (
              <MenuItem key={preset.id} onClick={() => onSelectPreset(preset)}>
                <Icon aria-hidden />
                <MenuItemLabel>{resolve(preset.label)}</MenuItemLabel>
              </MenuItem>
            );
          })}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem onClick={() => onCustomQuery(CUSTOM_STARTER)}>
          <TerminalIcon aria-hidden />
          <MenuItemLabel>
            <T>Custom query…</T>
          </MenuItemLabel>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
