import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

// apps/web's ThemeJsonEditor: a transparent textarea over a highlighted copy of its text.

const MAX_HIGHLIGHTED_JSON_LENGTH = 20_000;

const TOKEN_PATTERN =
  /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;

const KEY_CLASS = "text-[var(--app-theme-accent,var(--color-blue-600))]";
const STRING_CLASS = "text-[var(--app-theme-message-action,var(--color-emerald-600))]";
const LITERAL_CLASS = "text-[var(--app-theme-accent-surface-foreground,var(--color-violet-600))]";
const NUMBER_CLASS = "text-[var(--app-theme-secondary-foreground,var(--color-amber-600))]";

interface JsonSegment {
  readonly text: string;
  readonly className: string | null;
}

export function highlightJsonSegments(value: string): ReadonlyArray<JsonSegment> {
  const segments: JsonSegment[] = [];
  let cursor = 0;
  for (const match of value.matchAll(TOKEN_PATTERN)) {
    const token = match[0];
    const index = match.index ?? 0;
    if (index > cursor) segments.push({ text: value.slice(cursor, index), className: null });
    cursor = index + token.length;
    // Comments are matched only so quotes inside them cannot open a string; they stay unstyled.
    if (token.startsWith("/")) {
      segments.push({ text: token, className: null });
      continue;
    }
    segments.push({
      text: token,
      className: token.startsWith('"')
        ? /^\s*:/.test(value.slice(index + token.length))
          ? KEY_CLASS
          : STRING_CLASS
        : token === "true" || token === "false" || token === "null"
          ? LITERAL_CLASS
          : NUMBER_CLASS,
    });
  }
  if (cursor < value.length) segments.push({ text: value.slice(cursor), className: null });
  return segments;
}

/** Keeps the highlighted copy scrolled with the textarea it sits under. */
const SyncHighlightScroll = Mount.makeStream(
  "SyncHighlightScroll",
  { args: {} },
  (node: HTMLTextAreaElement) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const sync = () => {
            const highlight = node.previousElementSibling;
            if (!(highlight instanceof HTMLElement)) return;
            highlight.scrollTop = node.scrollTop;
            highlight.scrollLeft = node.scrollLeft;
          };
          node.addEventListener("scroll", sync);
          return () => node.removeEventListener("scroll", sync);
        }),
        (remove) => Effect.sync(remove),
      ),
    ).pipe(Stream.map(() => Component.noop)),
);

export function ThemeJsonEditor<Msg>(
  h: Html.H<Msg>,
  options: {
    readonly id: string;
    readonly label: string;
    readonly placeholder: string;
    readonly value: string;
    readonly onInput: (value: string) => Msg;
  },
) {
  const plain = options.value.length > MAX_HIGHLIGHTED_JSON_LENGTH;
  // A <pre> draws no line box after one trailing newline, where the <textarea> draws a blank line.
  // CSS does not break a line at a lone \r, so it needs two.
  const value = options.value;
  const trailingNewline = value.endsWith("\r") ? "\n\n" : value.endsWith("\n") ? "\n" : "";
  return h.div
    .class(
      "relative overflow-hidden rounded-xl border border-input bg-background shadow-xs/5 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/24 focus-within:ring-inset",
    )
    .children(
      plain
        ? null
        : h.pre
            .attr("aria-hidden", "true")
            .class(
              "pointer-events-none absolute inset-0 m-0 overflow-hidden p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-foreground",
            )
            .children(
              h.code.children(
                ...highlightJsonSegments(value).map((segment, index) =>
                  segment.className === null
                    ? segment.text
                    : h.span.key(String(index)).class(segment.className).children(segment.text),
                ),
                trailingNewline,
              ),
            ),
      h.textarea
        .attr("id", options.id)
        .attr("aria-label", options.label)
        .attr("spellcheck", "false")
        .attr("placeholder", options.placeholder)
        .class(
          "relative z-10 block min-h-44 w-full resize-y overflow-auto bg-transparent p-3 font-mono text-xs leading-5 caret-foreground outline-none selection:bg-primary selection:text-primary-foreground placeholder:text-muted-foreground",
          plain ? "text-foreground" : "text-transparent",
        )
        .onMount(SyncHighlightScroll({}))
        .value(options.value)
        .on("input", ({ value }) => options.onInput(value)),
    );
}
