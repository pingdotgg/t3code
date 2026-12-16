/**
 * Parses Markdown source into a `Markdown.Document`, with no dependencies.
 *
 * The parser follows CommonMark and adds GFM tables, strikethrough,
 * autolinks and task lists, and `::Name` and `:::Name` island directives.
 * Strict parsing reports the construct and line for unsupported syntax:
 * raw HTML, reference links and images, footnotes, inline
 * directives, leaf directive labels, and URLs that fail
 * `Markdown.isAllowedUrl`. A bare `:name` in prose, such as `10:30`, is
 * text.
 *
 * `parseMarkdownLenient` recovers unsupported syntax as text and returns
 * diagnostics alongside the document.
 *
 * It is a pure function of a string, so it runs in a build, a script, a
 * server or a browser. The Vite plugin in `effect/ui/html/MarkdownVite`
 * runs it for every `.md` import.
 *
 * @stability unstable
 * @since 4.2.0
 */
import * as Data from "../../Data.ts"
import * as Option from "../../Option.ts"
import * as Result from "../../Result.ts"
import * as Schema from "../../Schema.ts"
import type * as SchemaIssue from "../../SchemaIssue.ts"
import { parse, unsupported } from "./internal/markdown.ts"
import type * as Markdown from "./Markdown.ts"

/**
 * One construct that strict parsing rejects: its 1-based line, and a message
 * that names the construct and the line.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Problem {
  readonly line: number
  readonly message: string
}

/**
 * Markdown source that is outside the vocabulary or fails the options'
 * schemas. `line` is the 1-based line of the problem, and `message` names
 * the construct and the line.
 *
 * @stability unstable
 * @category errors
 * @since 4.2.0
 */
export class ParseError extends Data.TaggedError("ParseError")<Problem> {}

/**
 * The frontmatter schema: a struct over string fields.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type FrontmatterDefinition = Markdown.IslandDefinition

/**
 * Options for `parseMarkdown`, `parseMarkdownWithFrontmatter`,
 * `parseMarkdownLenient` and the Vite plugin.
 *
 * **Details**
 *
 * With `islands`, a directive whose name isn't listed, an attribute its
 * schema doesn't declare, or a value its schema rejects is a problem.
 * Without it, any island parses.
 *
 * With `frontmatter`, a leading `---` block of flat `key: value` lines is
 * checked against the schema and left out of the document. Without it, a
 * frontmatter block is a problem. Strict parsing throws on the first problem;
 * lenient parsing returns diagnostics and recovers the document.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Options {
  readonly islands?: Markdown.IslandDefinitions | undefined
  readonly frontmatter?: FrontmatterDefinition | undefined
}

/**
 * A parsed document and its frontmatter fields, when the source has a
 * frontmatter block and `frontmatter` is set.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Parsed {
  readonly document: Markdown.Document
  readonly frontmatter: Option.Option<Readonly<Record<string, string>>>
}

/**
 * A recovered document, any valid frontmatter fields, and diagnostics in
 * source order.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface LenientParsed extends Parsed {
  readonly problems: ReadonlyArray<Problem>
}

const isStruct = (value: unknown): boolean => Schema.isSchema(value) && "fields" in value

const checkOptions = (options: Options): Options => {
  for (const [name, schema] of Object.entries(options.islands ?? {})) {
    if (!isStruct(schema)) {
      throw new Error(
        `Island "${name}" in the Markdown options must map to a Schema struct describing its attributes.`
      )
    }
  }
  if (options.frontmatter !== undefined && !isStruct(options.frontmatter)) {
    throw new Error(
      "The `frontmatter` Markdown option must be a Schema struct describing the frontmatter fields."
    )
  }
  return options
}

const fieldName = (issue: SchemaIssue.Issue): string | undefined => {
  const first = issue._tag === "Composite" ? issue.issues[0] : issue
  return first._tag === "Pointer" && typeof first.path[0] === "string"
    ? first.path[0]
    : undefined
}

type FieldProblem =
  | {
    readonly _tag: "Unknown"
    readonly name: string
    readonly allowed: ReadonlyArray<string>
  }
  | {
    readonly _tag: "Invalid"
    readonly name: string | undefined
    readonly detail: string
  }

const checkFields = (
  schema: FrontmatterDefinition,
  values: Readonly<Record<string, string>>
): FieldProblem | undefined => {
  const allowed = Object.keys(schema.fields)
  const unknown = Object.keys(values).find((name) => !allowed.includes(name))
  if (unknown !== undefined) {
    return { _tag: "Unknown", name: unknown, allowed }
  }
  const decoded = Schema.decodeUnknownResult(schema)(values)
  return Result.isFailure(decoded)
    ? {
      _tag: "Invalid",
      name: fieldName(decoded.failure.issue),
      detail: decoded.failure.message
    }
    : undefined
}

const allowedText = (allowed: ReadonlyArray<string>, noun: string): string =>
  allowed.length === 0
    ? `It takes no ${noun}.`
    : `Allowed ${noun}: ${allowed.join(", ")}.`

const islandCheck = (islands: Markdown.IslandDefinitions) =>
(
  name: string,
  attributes: Readonly<Record<string, string>>,
  line: number
): string | undefined => {
  if (!Object.hasOwn(islands, name)) {
    return `Unknown island "${name}" (line ${line}). Allowed islands: ${Object.keys(islands).join(", ")}.`
  }
  const problem = checkFields(islands[name], attributes)
  if (problem === undefined) {
    return undefined
  }
  return problem._tag === "Unknown"
    ? `Unknown attribute "${problem.name}" for island "${name}" (line ${line}). ${
      allowedText(problem.allowed, "attributes")
    }`
    : `Invalid attributes for island "${name}" (line ${line}). ${problem.detail}`
}

const frontmatterFence = /^---[ \t]*$/

const splitFrontmatter = (
  source: string
): { readonly lines: Array<string>; readonly body: string } | undefined => {
  const lines = source.split(/\r\n|\n|\r/)
  if (!frontmatterFence.test(lines[0])) {
    return undefined
  }
  const end = lines.findIndex((line, index) => index > 0 && frontmatterFence.test(line))
  if (end === -1) {
    return undefined
  }
  return {
    lines: lines.slice(1, end),
    body: "\n".repeat(end + 1) + lines.slice(end + 1).join("\n")
  }
}

const frontmatterEntry = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/

const unquote = (value: string): string =>
  value.length >= 2 && (value[0] === "\"" || value[0] === "'") &&
    value.endsWith(value[0])
    ? value.slice(1, -1)
    : value

const parseFrontmatter = (
  lines: ReadonlyArray<string>,
  schema: FrontmatterDefinition
): Result.Result<Readonly<Record<string, string>>, Problem> => {
  const fields = new Map<string, string>()
  const fieldLines = new Map<string, number>()
  for (const [index, text] of lines.entries()) {
    if (text.trim() === "") {
      continue
    }
    const line = index + 2
    const entry = frontmatterEntry.exec(text)
    if (entry === null) {
      return Result.fail({
        line,
        message:
          `Invalid frontmatter entry (line ${line}). Frontmatter supports flat \`key: value\` pairs of strings only. Nesting, lists, and multi-line values are not supported.`
      })
    }
    if (fields.has(entry[1])) {
      return Result.fail({
        line,
        message: `Duplicate frontmatter field "${entry[1]}" (line ${line}).`
      })
    }
    fields.set(entry[1], unquote(entry[2].trim()))
    fieldLines.set(entry[1], line)
  }
  const values = Object.fromEntries(fields)
  const problem = checkFields(schema, values)
  if (problem === undefined) {
    return Result.succeed(values)
  }
  const line = (problem.name === undefined ? undefined : fieldLines.get(problem.name)) ?? 1
  return Result.fail({
    line,
    message: problem._tag === "Unknown"
      ? `Unknown frontmatter field "${problem.name}" (line ${line}). ${allowedText(problem.allowed, "fields")}`
      : `Invalid frontmatter (line ${line}). ${problem.detail}`
  })
}

/**
 * Parses Markdown source into a document, frontmatter fields and line
 * diagnostics. Unsupported syntax is recovered as text instead of throwing
 * a `ParseError`; invalid option schemas still throw.
 *
 * **When to use**
 *
 * Use when unsupported syntax should not prevent rendering the rest of the
 * document, such as a model's answer parsed repeatedly as it streams.
 *
 * **Details**
 *
 * Recovery preserves surrounding structure. For example, `<br>` becomes
 * text inside its table cell. Recovery depends on the construct:
 *
 * - Raw HTML, inline directives and reference definitions become literal text.
 * - Reference links, reference images, footnote references and links or images
 *   with disallowed URLs retain their source delimiters as text. Markdown
 *   inside their labels still parses. Disallowed autolinks become literal text.
 * - An invalid island becomes a paragraph containing its opening line, followed
 *   by its parsed blocks and, if present, a paragraph containing its closing line.
 * - Without a `frontmatter` schema, a frontmatter block is parsed as Markdown
 *   and reported as a problem. With a schema, the block is removed from the
 *   document; invalid fields produce a diagnostic and `frontmatter` is `None`.
 *
 * The document always decodes with the `Markdown.Document` schema, and raw
 * HTML is always a `Text` node, which `Markdown.view` renders escaped.
 * `problems[0]` is the problem `parseMarkdown` throws for the same source.
 *
 * **Gotchas**
 *
 * Pass `islands: {}` to recover unregistered directives as text. Without
 * `islands`, any valid `::Name` directive parses as an island, which renders
 * nothing unless a view is registered for it.
 *
 * **Example** (Parsing a streamed answer)
 *
 * ```ts import.meta.vitest
 * import { MarkdownParser } from "effect/ui/html"
 *
 * const { document, problems } = MarkdownParser.parseMarkdownLenient(
 *   "| Step | Note |\n| - | - |\n| 1 | first<br>second |",
 *   { islands: {} }
 * )
 *
 * document.blocks.map((block) => block._tag) // => ["Table"]
 * problems.map((problem) => problem.line) // => [3]
 * ```
 *
 * @see {@link parseMarkdown} for Markdown you author, which fails on the first problem.
 * @stability unstable
 * @category parsing
 * @since 4.2.0
 */
export const parseMarkdownLenient = (
  input: string,
  options: Options = {}
): LenientParsed => {
  const { frontmatter, islands } = checkOptions(options)
  const source = input.replace(/^\uFEFF/, "")
  const split = splitFrontmatter(source)
  const problems: Array<Problem> = []
  let fields: Parsed["frontmatter"] = Option.none()
  let body = source
  if (split !== undefined) {
    if (frontmatter === undefined) {
      problems.push({ line: 1, message: unsupported("yaml", 1) })
    } else {
      body = split.body
      const result = parseFrontmatter(split.lines, frontmatter)
      if (Result.isSuccess(result)) {
        fields = Option.some(result.success)
      } else {
        problems.push(result.failure)
      }
    }
  }
  const parsed = parse(body, { island: islands === undefined ? undefined : islandCheck(islands) })
  for (const { line, message } of parsed.problems) {
    problems.push({ line, message })
  }
  return { document: parsed.document, frontmatter: fields, problems }
}

/**
 * Parses Markdown source into a document and its frontmatter fields.
 * Throws a `ParseError` on anything outside the vocabulary.
 *
 * **Details**
 *
 * The fields are the strings the block declares, already checked against
 * `options.frontmatter`, so decoding them with that schema succeeds.
 *
 * @stability unstable
 * @category parsing
 * @since 4.2.0
 */
export const parseMarkdownWithFrontmatter = (
  input: string,
  options?: Options
): Parsed => {
  const { document, frontmatter, problems } = parseMarkdownLenient(input, options)
  if (problems.length > 0) {
    throw new ParseError(problems[0])
  }
  return { document, frontmatter }
}

/**
 * Parses Markdown source into a document. Throws a `ParseError` on anything
 * outside the vocabulary, and on frontmatter or islands that fail
 * `options`. A frontmatter block is checked and dropped; use
 * `parseMarkdownWithFrontmatter` to read it.
 *
 * **Example** (Parsing a post)
 *
 * ```ts import.meta.vitest
 * import { MarkdownParser } from "effect/ui/html"
 *
 * const document = MarkdownParser.parseMarkdown("# Hello\n\nSome *prose*.")
 *
 * document.blocks.map((block) => block._tag) // => ["Heading", "Paragraph"]
 * ```
 *
 * @see {@link parseMarkdownLenient} to recover unsupported syntax and collect diagnostics.
 * @stability unstable
 * @category parsing
 * @since 4.2.0
 */
export const parseMarkdown = (
  source: string,
  options?: Options
): Markdown.Document => parseMarkdownWithFrontmatter(source, options).document
