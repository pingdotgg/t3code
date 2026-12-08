import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

export type MarkdownHtmlParser = Pick<
  typeof import("parse5"),
  "defaultTreeAdapter" | "parseFragment"
>;

export function loadMarkdownHtmlParser(): Promise<MarkdownHtmlParser> {
  return import("parse5");
}

class MarkdownHtmlLoadError extends Schema.TaggedError<
  MarkdownHtmlLoadError,
  { readonly brand: unique symbol }
>()("MarkdownHtmlLoadError", { cause: Schema.Defect() }) {}

const parser = Atom.make(
  Effect.tryPromise({
    try: loadMarkdownHtmlParser,
    catch: (cause) => new MarkdownHtmlLoadError({ cause }),
  }).pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 1 })),
).pipe(Atom.keepAlive);
const loadedParser = Atom.make((get) => {
  const result = get(parser);
  if (result._tag === "Initial") return null;
  return result._tag === "Success" ? result.value : undefined;
});
const unusedParser = Atom.make<MarkdownHtmlParser | undefined>(undefined);

export function markdownHtmlParserAtom(needed: boolean) {
  return needed ? loadedParser : unusedParser;
}

/** Masks Markdown while keeping source offsets so the HTML parser can pair tags across blocks. */
export function parseMarkdownHtmlRanges(
  source: string,
  ranges: readonly { readonly start: number; readonly end: number }[],
  parser: MarkdownHtmlParser,
) {
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end } of ranges) {
    parts.push(source.slice(cursor, start).replace(/[^\r\n]/g, " "), source.slice(start, end));
    cursor = end;
  }
  parts.push(source.slice(cursor).replace(/[^\r\n]/g, " "));
  return parser.parseFragment(parts.join(""), { sourceCodeLocationInfo: true }).childNodes;
}
