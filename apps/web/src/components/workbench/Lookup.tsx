import { getFiletypeFromFileName, type DiffsHighlighter } from "@pierre/diffs";
import {
  ArrowUpRight,
  ChevronDown,
  Eye,
  FolderTree,
  Settings,
  SquareArrowOutUpRight,
  SquareMinus,
} from "lucide-react";
import { useCodeTheme } from "./codeThemes";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  defaultUsageFilters,
  usageRows,
  type UsageScope,
  fuzzyFiles,
} from "@t3tools/client-runtime/state/pipelineReadingPath";
import type { CodeLocation, Inspection } from "@t3tools/contracts/pipelineReadingPath";
import { useGT } from "gt-react";
import { use, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEnvironmentQuery } from "~/state/query";
import { cn } from "~/lib/utils";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { client, FileIcon, Tool, type WorkspaceProps } from "./common";

type Actions = { onClose: () => void; onPick: (location: CodeLocation) => void };
const chip =
  "h-6 rounded px-2 text-2xs text-muted-foreground hover:bg-muted aria-pressed:bg-foreground/10 aria-pressed:text-foreground";

function useListNavigation(count: number, activate: (index: number) => void, onClose: () => void) {
  const [selected, setSelected] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const index = Math.min(selected, count - 1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the keyboard selection in the visible list.
  useLayoutEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep list navigation active while focus stays in the search field or editor.
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.target instanceof Element && event.target.closest("[data-usage-scope]")) return;
      if (
        event.key === "Enter" &&
        event.target instanceof Element &&
        event.target.closest("[data-usages] button:not([role=option])")
      )
        return;
      if (event.key === "Escape") onClose();
      else if (event.key === "Enter" && index >= 0) activate(index);
      else if (count && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        if (list.current?.closest("[data-usages]")) list.current.focus({ preventScroll: true });
        setSelected(Math.max(0, Math.min(count - 1, index + (event.key === "ArrowDown" ? 1 : -1))));
      } else return;
      event.preventDefault();
      event.stopPropagation();
    }
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [index, count, onClose, activate]);
  return { index, setSelected, list };
}

function Results({
  items,
  query,
  onPick,
  onClose,
}: Actions & { items: readonly CodeLocation[]; query: string }) {
  const gt = useGT();
  const { index, setSelected, list } = useListNavigation(
    items.length,
    (i) => onPick(items[i]!),
    onClose,
  );
  if (!items.length)
    return <div className="p-5 text-center text-xs text-muted-foreground">{gt`No results`}</div>;
  return (
    <div role="listbox" ref={list} className="max-h-[min(42vh,320px)] overflow-auto p-1">
      {items.map((item, i) => {
        const name = item.path.split("/").at(-1)!;
        const at = item.snippet.toLowerCase().indexOf(query.toLowerCase());
        return (
          <button
            key={item.path + ":" + item.line + ":" + item.column}
            type="button"
            role="option"
            aria-selected={index === i}
            data-result-path={item.path}
            onClick={() => onPick(item)}
            onPointerMove={() => setSelected(i)}
            className="flex h-[25px] w-full items-center gap-1.5 rounded px-1.5 text-left font-mono text-2xs aria-selected:bg-primary/10"
          >
            <FileIcon path={item.path} />
            <span dir="auto" className="max-w-[42%] shrink-0 truncate">
              {name}
            </span>
            {item.snippet && <span className="text-muted-foreground">{item.line}</span>}
            <span className="min-w-0 truncate text-muted-foreground" dir="ltr">
              {!item.snippet ? (
                item.path.slice(0, -name.length)
              ) : at < 0 ? (
                item.snippet
              ) : (
                <>
                  {item.snippet.slice(0, at)}
                  <mark className="rounded-sm bg-warning/25 text-foreground">
                    {item.snippet.slice(at, at + query.length)}
                  </mark>
                  {item.snippet.slice(at + query.length)}
                </>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function QuickSearch({
  data,
  projectId,
  environmentId,
  initialQuery,
  ...actions
}: WorkspaceProps & Actions & { initialQuery: string }) {
  const gt = useGT();
  const [symbols, setSymbols] = useState(Boolean(initialQuery));
  const [changed, setChanged] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [text, setText] = useState(initialQuery);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Debounce remote full-text queries.
  useEffect(() => {
    const timer = window.setTimeout(() => setText(query.trim()), 150);
    return () => window.clearTimeout(timer);
  }, [query]);
  const result = useEnvironmentQuery(
    symbols && text
      ? client.search({
          environmentId,
          input: { projectId, snapshot: data.snapshot, query: text, changed },
        })
      : null,
  );
  const paths = changed ? data.changes.map((change) => change.path) : data.files;
  const files = fuzzyFiles(paths, query.trim()).map((path) => ({
    path,
    line: 1,
    column: 1,
    imported: false,
    snippet: "",
  }));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) actions.onClose();
      }}
    >
      <DialogPopup>
        <div className="p-2" data-quick-search>
          <div className="flex items-center gap-1 pb-2">
            <DialogTitle className="sr-only">{gt`Find file or symbol`}</DialogTitle>
            <button
              type="button"
              className={chip}
              aria-pressed={!symbols}
              onClick={() => setSymbols(false)}
            >{gt`Files`}</button>
            <button
              type="button"
              className={chip}
              aria-pressed={symbols}
              onClick={() => setSymbols(true)}
            >{gt`Symbols / text`}</button>
            <button
              type="button"
              className={cn(chip, "ml-auto mr-7")}
              aria-pressed={changed}
              onClick={() => setChanged(!changed)}
            >{gt`Changes only`}</button>
          </div>
          <Input
            autoFocus
            value={query}
            maxLength={180}
            placeholder={gt`Find file or symbol`}
            onChange={(event) => setQuery(event.target.value)}
          />
          {symbols && (result.isPending || result.error) ? (
            <div className="p-3 text-xs text-muted-foreground">
              {result.error ?? gt`Searching…`}
            </div>
          ) : (
            <Results
              key={JSON.stringify([query, symbols, changed])}
              items={symbols ? (result.data ?? []) : files}
              query={query}
              {...actions}
            />
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function AccessIcon({ write = false }: { write?: boolean }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      className="size-4"
      fill="none"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M11 4 15 8 11 12 7 8Z" stroke="currentColor" />
      <path
        d={write ? "M1 8h6M4 5l3 3-3 3" : "M7 8H1m3-3L1 8l3 3"}
        stroke={write ? "#ed6a66" : "#42b883"}
      />
    </svg>
  );
}

function UsageGlyph({ kind }: { kind: CodeLocation["kind"] }) {
  if (kind === "comment") return null;
  if (kind === "import" || kind === "export")
    return <ArrowUpRight className="size-4 text-muted-foreground" />;
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      className="size-4"
      fill={kind === "write" ? "#ed6a66" : "#42b883"}
    >
      <circle cx="11" cy="8" r="3" />
      <path d={kind === "write" ? "M1 7h3V5l3 3-3 3V9H1Z" : "M7 7H4V5L1 8l3 3V9h3Z"} />
    </svg>
  );
}

type Highlight = { highlighter: DiffsHighlighter; theme: string; name: string };

function windowSnippet(snippet: string, name: string) {
  if (!name) return snippet;
  const at = snippet.indexOf(name);
  if (at <= 40) return snippet;
  const rawStart = at - 36;
  const space = snippet.indexOf(" ", rawStart);
  return snippet.slice(space >= rawStart && space <= at - 12 ? space + 1 : rawStart);
}

function Snippet({
  hit,
  highlighter,
  theme,
  name,
  full = false,
}: Highlight & { hit: CodeLocation; full?: boolean }) {
  const lang = getFiletypeFromFileName(hit.path);
  const text = full ? hit.snippet : windowSnippet(hit.snippet, name);
  const tokens = /\.mdx?$/i.test(hit.path)
    ? [{ content: text, color: undefined, offset: 0 }]
    : (highlighter.codeToTokens(text, { lang, theme }).tokens[0] ?? []);
  return (
    <>
      {tokens.map(({ content, color, offset }) => (
        <span key={offset} style={{ color }}>
          {name && content.includes(name)
            ? Array.from(content.matchAll(/[\p{L}_$][\p{L}\d_$]*|[^\p{L}_$]+/gu), (match) =>
                match[0] === name ? (
                  <strong key={match.index} className="font-bold text-foreground">
                    {name}
                  </strong>
                ) : (
                  match[0]
                ),
              )
            : content}
        </span>
      ))}
    </>
  );
}

function SourcePreview({
  data,
  environmentId,
  projectId,
  hit,
  ...highlight
}: WorkspaceProps & Highlight & { hit: CodeLocation }) {
  const gt = useGT();
  const doc = useEnvironmentQuery(
    client.document({
      environmentId,
      input: { projectId, snapshot: data.snapshot, path: hit.path },
    }),
  );
  const lines = doc.data?.head.split(/\r?\n/) ?? [];
  const start = Math.max(0, Math.min(hit.line - 4, lines.length - 7));
  return (
    <div
      data-usage-preview
      dir="ltr"
      className="h-[150px] shrink-0 overflow-auto border-t border-border bg-background py-1 font-mono text-xs leading-5 whitespace-pre select-text"
    >
      {doc.data ? (
        lines.slice(start, start + 7).map((snippet, i) => {
          const line = start + i + 1;
          return (
            <div
              key={line}
              className={cn("w-max min-w-full pr-3", line === hit.line && "bg-(--code-active)")}
            >
              <span className="mr-3 inline-block w-12 text-right text-2xs text-muted-foreground select-none">
                {line}
              </span>
              <Snippet hit={{ ...hit, snippet }} full {...highlight} />
            </div>
          );
        })
      ) : (
        <span className="px-3 text-muted-foreground">{doc.error ?? gt`Loading…`}</span>
      )}
    </div>
  );
}

export function Usages({
  info,
  currentPath,
  x,
  y,
  onClose,
  onPick,
  onFind,
  ...workspace
}: WorkspaceProps &
  Actions & {
    info: Inspection;
    currentPath: string;
    x: number;
    y: number;
    onFind: (name: string) => void;
  }) {
  const gt = useGT();
  const { highlight: theme, isDark } = useCodeTheme();
  const highlighter = use(getSyntaxHighlighterPromise(getFiletypeFromFileName(currentPath), theme));
  const highlighting = { highlighter, theme, name: info.name };
  const [filters, setFilters] = useState(defaultUsageFilters);
  const [scope, setScope] = useState<UsageScope>("all");
  const scopes = {
    all: gt`All Places`,
    changed: gt`Changed Files`,
    production: gt`Production Files`,
    tests: gt`Test Files`,
  };
  const rows = usageRows(info.references, workspace.data.changes, scope, filters);
  const total = info.references.length;
  const filteredOut = total - rows.length;
  const { index, setSelected, list } = useListNavigation(
    rows.length + Number(filteredOut > 0),
    activate,
    onClose,
  );
  const selected = rows[index]?.hit;
  function reset() {
    setScope("all");
    setFilters(defaultUsageFilters);
    setSelected(0);
  }
  function activate(i: number) {
    const row = rows[i];
    if (row) onPick(row.hit);
    else if (filteredOut) reset();
  }
  const popup = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The scope menu is portaled outside the anchored popup.
  useEffect(() => {
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Element && event.target.closest("[data-usage-scope]")) return;
      if (!event.composedPath().includes(popup.current!)) onClose();
    }
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [onClose]);
  const toggles = [
    {
      key: "imports",
      label: gt`Show import statements`,
      icon: (
        <svg
          aria-hidden
          viewBox="0 0 16 16"
          className="size-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        >
          <path d="M2 8v5h12V8M8 1v9m-4-4 4 4 4-4" />
        </svg>
      ),
    },
    { key: "reads", label: gt`Show read access`, icon: <AccessIcon /> },
    { key: "writes", label: gt`Show write access`, icon: <AccessIcon write /> },
    { key: "directories", label: gt`Show directory path`, icon: <FolderTree className="size-4" /> },
    {
      key: "comments",
      label: gt`Show comments and docs`,
      icon: <span className="font-mono font-semibold">{"//"}</span>,
    },
    { key: "preview", label: gt`Preview source`, icon: <Eye className="size-4" /> },
  ] as const;
  const selection = cn(
    "hover:bg-foreground/5 aria-selected:bg-(--code-selection)",
    isDark
      ? "aria-selected:text-white aria-selected:[&_.text-muted-foreground]:text-white/75"
      : "aria-selected:text-workbench-selected",
  );
  const preview = filters.preview && selected;
  const popupWidth = Math.min(680, window.innerWidth * 0.94);
  const estRowsHeight = Math.min(320, Math.max(1, rows.length + Number(filteredOut > 0)) * 26);
  const estHeight = 76 + estRowsHeight + (preview ? 150 : 0);
  const belowSpace = window.innerHeight - y - 8;
  const placeBelow = belowSpace >= 210 || belowSpace >= y - 32;
  const top = placeBelow ? Math.max(6, y) : Math.max(6, y - estHeight - 28);
  const listMaxHeight = placeBelow
    ? Math.min(320, Math.max(104, window.innerHeight - top - (preview ? 234 : 84)))
    : 320;
  return (
    <div
      data-usages
      ref={popup}
      role="dialog"
      aria-label={gt`Usages`}
      style={{
        left: Math.max(6, Math.min(x + 28, window.innerWidth - popupWidth - 6)),
        top,
      }}
      className="fixed z-[120] flex max-h-[calc(100vh-12px)] w-[min(680px,94vw)] flex-col overflow-hidden rounded-lg border border-foreground/15 bg-popover font-sans text-xs text-popover-foreground shadow-2xl"
    >
      <div className="flex shrink-0 items-center gap-2 px-3.5 pt-2.5 pb-1">
        <span dir="ltr" className="max-w-[62%] truncate font-semibold text-foreground">
          {info.titleSignature || info.name}
        </span>
        <span dir="ltr" className="min-w-0 flex-1 truncate text-muted-foreground">
          ({info.declarationPath || currentPath})
        </span>
        <span className="shrink-0 text-muted-foreground tabular-nums">
          {filteredOut
            ? gt`${{ visible: rows.length }} of ${{ total }} usages`
            : gt`${{ count: total }} usages`}
        </span>
        <Tool
          icon={SquareArrowOutUpRight}
          label={gt`Open in Find`}
          onClick={() => {
            onClose();
            onFind(info.name);
          }}
        />
      </div>
      <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-border px-2.5 pb-1">
        {toggles.map(({ key, label, icon }) => (
          <SharedTooltipTrigger
            key={key}
            label={label}
            render={
              <button
                type="button"
                aria-label={label}
                aria-pressed={filters[key]}
                className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/10 aria-pressed:bg-foreground/12 aria-pressed:text-foreground"
                onClick={() => {
                  setFilters({ ...filters, [key]: !filters[key] });
                  if (key !== "preview" && key !== "directories") setSelected(0);
                }}
              >
                {icon}
              </button>
            }
          />
        ))}
        <span className="mx-1.5 h-4 w-px bg-border" />
        <Menu>
          <MenuTrigger
            render={
              <button
                type="button"
                className="flex h-6 min-w-0 items-center gap-1 rounded-sm px-1 hover:bg-foreground/10"
              />
            }
          >
            <SquareMinus className="size-3.5 shrink-0" />
            <span className="truncate">{scopes[scope]}</span>
            <ChevronDown className="size-3 shrink-0" />
          </MenuTrigger>
          <MenuPopup data-usage-scope align="start" width="content">
            {(["all", "changed", "production", "tests"] as const).map((key) => (
              <MenuItem
                key={key}
                onClick={() => {
                  setScope(key);
                  setSelected(0);
                }}
              >
                {scopes[key]}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
        <div className="ml-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="max-sm:hidden">{gt`Usages`}</span>
          <Tool label={gt`Reset filters`} icon={Settings} onClick={reset} />
        </div>
      </div>
      <div
        role="listbox"
        tabIndex={-1}
        ref={list}
        style={{ maxHeight: listMaxHeight }}
        className="min-h-0 overflow-auto overscroll-contain"
      >
        {!total && <div className="p-3 text-center text-muted-foreground">{gt`No results`}</div>}
        {rows.map(({ hit, kind, label }, i) => (
          <button
            key={hit.path + ":" + hit.line + ":" + hit.column}
            type="button"
            role="option"
            aria-selected={index === i}
            data-result-path={hit.path}
            data-usage-kind={kind}
            className={cn(
              "grid h-[26px] w-full grid-cols-[minmax(190px,38%)_38px_18px_minmax(0,1fr)] items-center gap-1.5 px-2.5 text-left text-xs",
              selection,
            )}
            onPointerMove={() => setSelected(i)}
            onClick={() => activate(i)}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <FileIcon path={hit.path} />
              <span dir="ltr" className="truncate">
                {label}
              </span>
            </span>
            <span className="text-right text-2xs text-muted-foreground tabular-nums">
              {hit.line}
            </span>
            <span>
              <UsageGlyph kind={kind} />
            </span>
            <span dir="ltr" className="truncate font-mono">
              <Snippet hit={hit} {...highlighting} />
            </span>
          </button>
        ))}
        {filteredOut > 0 && (
          <button
            type="button"
            role="option"
            aria-selected={index === rows.length}
            className={cn("h-[26px] w-full px-2.5 text-left font-semibold", selection)}
            onPointerMove={() => setSelected(rows.length)}
            onClick={reset}
          >
            {gt`${{ count: filteredOut }} usages were filtered out`}
          </button>
        )}
      </div>
      {preview && <SourcePreview {...workspace} {...highlighting} hit={preview} />}
    </div>
  );
}
