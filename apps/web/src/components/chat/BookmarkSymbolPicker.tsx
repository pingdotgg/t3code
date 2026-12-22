import { emojiOptions } from "@t3tools/client-runtime/emoji";
import { useGT } from "gt-react";
import { use, useState, type ReactNode } from "react";
import { SearchIcon } from "lucide-react";
import { observeResize } from "~/lib/observeResize";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { lucideIconByName, lucideIconNames } from "~/lib/lucideIconByName";
import { QuoteDockContext } from "./QuoteDock";
import unicodeNames from "~/lib/unicodeSymbols.txt?raw";
import { Button } from "../ui/button";

const symbols = [
  ["check yes no status", "✓✔✕✖✗☑☒✩★☆✦✧❖⚑⚐"],
  ["question exclamation punctuation", "?!‽⁇‼⁈⁉`¶※†‡…•‣"],
  ["arrows direction", "←↑→↓↔↕↖↗↘↙↩↪↻↺⇦⇧⇨⇩⇄⇆⇐⇒⇔➜➝➞➟"],
  ["shape circle square triangle", "○●◯◉◎◌⊙◐◑□■▪▫▣▤◆◇◈△▲▽▼◀▶▷◁◢◣◤◥"],
  ["math operators logic", "±×÷≠≈≤≥≡∞∑∆∇∂√∫∝∅∈∉⊂⊃⊆⊇∩∪∧∨¬⊕⊗∀∃"],
  ["keyboard command control", "⌘⌥⌃⇧⎋↵⌫⌦⇥⇪␣⌨"],
  ["weather music games", "☀☁☂☃☄☾☼♠♣♥♦♪♫♬♭♯♔♕♖♗♘♙"],
  ["letters greek", "αβγδεζηθικλμνξοπρστυφχψωΓΔΘΛΞΠΣΦΨΩ"],
  ["numbers", "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳"],
] as const;

const recentKey = "t3.recentSymbols.v1";

type Choice = { value: string; label: string; search: string };
const unicode = new Map<string, Choice>();
for (const [label, chars] of symbols) {
  for (const value of chars)
    unicode.set(value, { value, label: value, search: label + " " + value });
}
// Names from the Unicode symbol blocks U+2190–27FF, U+2900–297F and U+2B00–2BFF.
for (const line of unicodeNames.trim().split("\n")) {
  const value = line[0]!;
  const label = line.slice(2);
  unicode.set(value, { value, label, search: label + " " + (unicode.get(value)?.search ?? value) });
}
for (const [words, chars] of [
  ["clockwise arrow refresh reload rotate repeat redo retry sync right", "↻⟳⤵"],
  ["counterclockwise anticlockwise arrow rotate repeat undo back left", "↺⟲⤴"],
  ["done complete pass ok accept tick approve", "✓✔☑"],
  ["stop fail reject close delete cancel", "✕✖✗☒"],
  ["important favorite feature mark bookmark", "★☆⚑"],
  ["enter return reply newline", "↵⏎↩"],
  ["next forward continue proceed", "→⇒➜➝➞➟"],
  ["previous back", "←⇐"],
] as const) {
  for (const char of chars) {
    const option = unicode.get(char);
    if (option) option.search += " " + words;
  }
}
const icons = lucideIconNames.map((label) => ({
  label,
  value: "lucide:" + label,
  search:
    label.replaceAll("-", " ") +
    (label.endsWith("-ccw")
      ? " counterclockwise anticlockwise arrow"
      : label.endsWith("-cw")
        ? " clockwise arrow"
        : ""),
}));
function unicodeCategory({ value, label }: Choice) {
  const code = value.charCodeAt(0);
  if (label.includes("arrow") || (code >= 0x2190 && code < 0x2200)) return "arrows";
  if (code >= 0x2200 && code < 0x2300) return "math";
  if (code >= 0x2300 && code < 0x2440) return "technical";
  if (code < 0x2190 || (code >= 0x2460 && code < 0x2500)) return "letters";
  if ((code >= 0x2500 && code < 0x2600) || /circle|triangle|square|diamond|rectangle/.test(label))
    return "shapes";
  return "symbols";
}

const emojiGroups = [
  "faces",
  "people",
  "people",
  "nature",
  "food",
  "travel",
  "activities",
  "objects",
  "symbols",
  "flags",
] as const;
const iconCategories = [
  ["arrows", /arrow|chevron|move|rotate|undo|redo|refresh|repeat|corner|step-/],
  ["files", /file|folder|archive|book|clipboard|copy|notebook|library|paperclip/],
  [
    "technical",
    /code|git-|terminal|computer|cpu|device|server|keyboard|database|plug|mouse|monitor|laptop|smartphone|network|wifi|cloud/,
  ],
  ["people", /user|person|people|contact|baby|hand|accessibility/],
  ["messages", /message|mail|send|phone|bell|inbox|speech|at-sign|megaphone/],
  ["media", /music|sound|mic|volume|video|camera|image|headphone|play|pause|film|audio/],
  ["shapes", /circle|square|triangle|diamond|hexagon|octagon|rectangle|star|heart/],
  [
    "text",
    /align|text|list|type|format|font|heading|table|quote|indent|bold|italic|underline|strikethrough|pen-/,
  ],
  ["travel", /map|car-|train|plane|bike|bus|ship|compass|globe|house|building|navigation/],
  ["nature", /sun|moon|snow|rain|tree|leaf|flower|bird|fish|dog|cat|wind/],
] as const;
const groups = [
  Array.from(unicode.values(), (item) => ({ ...item, category: unicodeCategory(item) })),
  emojiOptions.map(({ group, ...item }) => ({
    ...item,
    category: emojiGroups[group ?? 8] ?? "symbols",
  })),
  icons.map((item) => ({
    ...item,
    category: iconCategories.find(([, pattern]) => pattern.test(item.label))?.[0] ?? "other",
  })),
];
const groupCategories = groups.map((group) => new Set(group.map((item) => item.category)));
const byValue = new Map(groups.flat().map((option) => [option.value, option]));

function loadRecent(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(recentKey) ?? "[]");
    return Array.isArray(raw)
      ? raw.filter((v): v is string => typeof v === "string" && v.length <= 80).slice(0, 24)
      : [];
  } catch {
    return [];
  }
}

function frequentSymbols(messages: readonly { text: string }[]) {
  // Only inspect loaded text when a picker opens. Never subscribe the composer to streaming updates.
  let budget = 256 * 1024;
  const counts = new Map<string, number>();
  for (let i = messages.length - 1; i >= 0 && budget > 0; i--) {
    const text = messages[i]!.text.slice(-budget);
    budget -= text.length;
    for (const [value] of text.matchAll(
      /:lucide-[a-z0-9-]+:|\p{Regional_Indicator}{2}|[\p{Extended_Pictographic}\p{Sm}\p{So}]\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*/gu,
    )) {
      const key = value.startsWith(":lucide-") ? "lucide:" + value.slice(8, -1) : value;
      if (byValue.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 24)
    .map(([v]) => v);
}

function resultsFor(query: string, tab: number, preferred: string[], category: string) {
  const term = query.trim().toLowerCase().replaceAll("-", " ");
  const tokens = term.split(/\s+/);
  const hits = (option: Choice & { category: string }) =>
    (!category || category === option.category) &&
    (!term || tokens.every((t) => option.search.includes(t)));
  const results = new Map<string, Choice>();
  if (/^(?:u\+|0x)?[a-f\d]{2,6}$/.test(term)) {
    const code = Number.parseInt(term.replace(/^(?:u\+|0x)/, ""), 16);
    if (!category && code <= 0x10ffff && (!tab || tab === 1)) {
      const value = String.fromCodePoint(code);
      if (!/[\p{C}\p{Z}]/u.test(value))
        results.set(value, { value, label: "U+" + code.toString(16).toUpperCase(), search: term });
    }
  }
  for (const key of preferred) {
    const choice = byValue.get(key);
    if (!choice) {
      if (!category && (!tab || tab === 1) && (!term || key.includes(term)))
        results.set(key, { value: key, label: key, search: key });
    } else if (hits(choice) && (!tab || groups[tab - 1]?.some((option) => option.value === key)))
      results.set(key, choice);
  }
  const buckets = groups.map((group, i) => {
    if (tab && tab !== i + 1) return [];
    if (!term) return category ? group.filter(hits) : group;
    const matches = group.filter(hits);
    const rank = (item: Choice) => (item.label === term ? 0 : item.label.startsWith(term) ? 1 : 2);
    return matches.sort((a, b) => rank(a) - rank(b));
  });
  for (let i = 0; buckets.some((bucket) => i < bucket.length); i++) {
    for (const bucket of buckets) {
      const choice = bucket[i];
      if (choice && !results.has(choice.value)) results.set(choice.value, choice);
    }
  }
  return Array.from(results.values());
}

export default function BookmarkSymbolPicker({
  onPick,
  children,
  selected,
  disabled,
  textOnly,
}: {
  onPick: (value: string) => void;
  children?: ReactNode;
  selected?: string;
  disabled?: boolean;
  textOnly?: boolean;
}) {
  const gt = useGT();
  const dock = use(QuoteDockContext);
  const [preferred] = useState(() => [
    ...loadRecent(),
    ...frequentSymbols(dock?.readMessages() ?? []),
  ]);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState(0);
  const [category, setCategory] = useState("");
  const categories: Record<string, string> = {
    arrows: gt`Arrows`,
    shapes: gt`Shapes`,
    math: gt`Math`,
    technical: gt`Technology`,
    letters: gt`Letters and numbers`,
    symbols: gt`Symbols`,
    faces: gt`Smileys`,
    people: gt`People`,
    nature: gt`Nature`,
    food: gt`Food and drink`,
    travel: gt`Travel`,
    activities: gt`Activities`,
    objects: gt`Objects`,
    flags: gt`Flags`,
    files: gt`Files`,
    messages: gt`Communication`,
    media: gt`Media`,
    text: gt`Text`,
    other: gt`Other`,
  };
  const results = resultsFor(query, tab, preferred, category);
  const pick = (value: string) => {
    if (disabled) return;
    try {
      localStorage.setItem(
        recentKey,
        JSON.stringify([...new Set([value, ...loadRecent()])].slice(0, 24)),
      );
    } catch {
      /* Storage can be blocked in a guest browser. */
    }
    onPick(textOnly && value.startsWith("lucide:") ? ":lucide-" + value.slice(7) + ":" : value);
  };
  return (
    <div className="flex w-full min-w-0 shrink-0 flex-col gap-1">
      <div className="flex min-w-0 items-start justify-between gap-2">
        {children}
        <label className="ms-auto flex max-w-[43%] min-w-0 items-center gap-1.5">
          <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            type="search"
            autoFocus={!children}
            disabled={disabled}
            aria-label={gt`Search symbols`}
            placeholder={gt`Search or U+…`}
            className="h-7 w-32 min-w-0 rounded-md border border-border bg-transparent px-2 text-xs focus:border-ring focus:outline-none"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setTab(0);
              setCategory("");
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (!event.repeat && results[0]) pick(results[0].value);
              }
            }}
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {[gt`All`, gt`Unicode`, gt`Emoji`, "Lucide"].map((label, index) => (
          <Button
            key={label}
            type="button"
            size="xs-pill"
            variant={tab === index ? "secondary" : "ghost"}
            aria-pressed={tab === index}
            onClick={() => {
              setTab(index);
              setCategory("");
            }}
          >
            {label}
          </Button>
        ))}
        <div className="ms-auto">
          <Select value={category} onValueChange={(value) => setCategory(value ?? "")}>
            <SelectTrigger size="xs" variant="ghost" aria-label={gt`Category`}>
              {categories[category] ?? gt`All categories`}
            </SelectTrigger>
            <SelectPopup
              data-symbol-categories=""
              align="end"
              alignItemWithTrigger={false}
              matchTriggerWidth={false}
            >
              <SelectItem value="">{gt`All categories`}</SelectItem>
              {Object.entries(categories).map(([id, label]) =>
                !tab || groupCategories[tab - 1]?.has(id) ? (
                  <SelectItem key={id} value={id}>
                    {label}
                  </SelectItem>
                ) : null,
              )}
            </SelectPopup>
          </Select>
        </div>
      </div>
      <SymbolGrid
        key={tab + ":" + category + ":" + query}
        results={results}
        selected={selected}
        textOnly={textOnly}
        disabled={disabled}
        onPick={pick}
      />
    </div>
  );
}

const cell = 32;
function SymbolGrid({
  results,
  selected,
  textOnly,
  disabled,
  onPick,
}: {
  results: Choice[];
  selected: string | undefined;
  textOnly: boolean | undefined;
  disabled: boolean | undefined;
  onPick: (value: string) => void;
}) {
  const gt = useGT();
  const [columns, setColumns] = useState(12);
  const [row, setRow] = useState(0);
  const start = Math.max(0, row - 1) * columns;
  return (
    <div
      data-symbol-grid=""
      ref={(el) => {
        if (!el) return;
        const measure = () => setColumns(Math.max(1, Math.floor(el.clientWidth / cell)));
        measure();
        return observeResize([el], measure);
      }}
      className="h-[96px] overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
      onScroll={({ currentTarget }) => setRow(Math.floor(currentTarget.scrollTop / cell))}
    >
      {!results.length && (
        <span className="block p-2 text-xs text-muted-foreground">{gt`No results`}</span>
      )}
      <div
        style={{
          height: Math.ceil(results.length / columns) * cell,
          paddingTop: (start / columns) * cell,
        }}
      >
        <div
          className="grid auto-rows-[32px] place-items-center"
          style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
        >
          {results.slice(start, start + 5 * columns).map(({ label, value }) => {
            const Icon = value.startsWith("lucide:") ? lucideIconByName(label) : null;
            const title = Icon && textOnly ? ":lucide-" + label + ":" : label;
            return (
              <Button
                key={value}
                type="button"
                size="icon-sm"
                disabled={disabled}
                variant={selected === value ? "secondary" : "ghost"}
                title={title}
                aria-label={Icon ? label : value}
                aria-pressed={selected ? selected === value : undefined}
                onClick={() => onPick(value)}
              >
                {Icon ? <Icon /> : <span className="text-base">{value}</span>}
              </Button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
