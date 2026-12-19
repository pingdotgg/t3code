// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem has no streaming opendir; opendir caps brand-folder scans cleanly without buffering large directories.
import * as NodeFSP from "node:fs/promises";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { routineSpan } from "@t3tools/shared/observability";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import { characterEntities } from "character-entities";
import { characterEntitiesLegacy } from "character-entities-legacy";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const FAVICON_CACHE_CAPACITY = 512;
const ICON_SOURCE_SCAN_BYTES = 128 * 1024;
const README_LOGO_SCAN_BYTES = 4096;
const MAX_BRAND_LOGO_BYTES = 2_000_000;
const MAX_BRAND_DIRECTORY_ENTRIES = 512;
const FAVICON_POSITIVE_CACHE_TTL = Duration.minutes(10);
const FAVICON_NEGATIVE_CACHE_TTL = Duration.minutes(1);

function faviconCacheKey(cwd: string, faviconPath?: string): string {
  return `${faviconPath ?? ""}\0${cwd}`;
}

function parseFaviconCacheKey(key: string): {
  readonly cwd: string;
  readonly faviconPath?: string;
} {
  const separatorIndex = key.indexOf("\0");
  if (separatorIndex === -1) {
    return { cwd: key };
  }
  const faviconPath = key.slice(0, separatorIndex);
  const cwd = key.slice(separatorIndex + 1);
  return faviconPath.length === 0 ? { cwd } : { cwd, faviconPath };
}

const FAVICON_CANDIDATES = [
  "favicon.svg",
  "favicon.ico",
  "favicon.png",
  "public/favicon.svg",
  "public/favicon.ico",
  "public/favicon.png",
  "web/public/favicon.svg",
  "web/public/favicon.ico",
  "web/public/favicon.png",
  "app/favicon.ico",
  "app/favicon.png",
  "app/icon.svg",
  "app/icon.png",
  "app/icon.ico",
  "src/favicon.ico",
  "src/favicon.svg",
  "src/app/favicon.ico",
  "src/app/icon.svg",
  "src/app/icon.png",
  "assets/icon.svg",
  "assets/icon.png",
  "assets/logo.svg",
  "assets/logo.png",
  ".idea/icon.svg",
  "Resources/AppIcon.icns",
  "AppIcon.icns",
] as const;

// Flutter's default favicon ranks below icons a project declares in its source. SvelteKit's
// `static/` and template `src/lib/assets/` icons come last so no earlier winner changes.
const FALLBACK_FAVICON_CANDIDATES = [
  "web/favicon.png",
  "static/favicon.svg",
  "static/favicon.ico",
  "static/favicon.png",
  "src/lib/assets/favicon.svg",
] as const;

const ICON_SOURCE_FILES = [
  "index.html",
  "public/index.html",
  "app/routes/__root.tsx",
  "src/routes/__root.tsx",
  "app/root.tsx",
  "src/root.tsx",
  "src/index.html",
  "web/index.html",
] as const;

const BRAND_LOGO_FOLDERS = [
  "",
  "public",
  "app",
  "src/app",
  "assets",
  ".github/assets",
  "brand",
  "public/brand",
  "website/public",
  "website/public/brand",
  "website/assets",
] as const;
const BRAND_LOGO_STEMS = ["favicon", "app-icon", "icon", "app-mark", "logo", "mark"] as const;
const BRAND_LOGO_EXTENSIONS: ReadonlySet<string> = new Set([".svg", ".png", ".ico"]);
const README_CANDIDATES = ["README.md", "readme.md"] as const;
const README_IMAGE_RE = /<img\b[^>]*?src=["']([^"']+)["']|!\[[^\]]*\]\(([^ )\r\n]+)/gi;
const README_LOGO_NAME_RE = /logo|icon|mark|brand/i;

interface BrandLogoCandidate {
  readonly rank: number;
  readonly brandedOnly: number;
  readonly nonSvg: number;
  readonly absolutePath: string;
}

function isBetterBrandCandidate(
  candidate: BrandLogoCandidate,
  currentBest: BrandLogoCandidate | null,
): boolean {
  if (currentBest === null) return true;
  return (
    (candidate.rank - currentBest.rank ||
      candidate.brandedOnly - currentBest.brandedOnly ||
      candidate.nonSvg - currentBest.nonSvg ||
      candidate.absolutePath.localeCompare(currentBest.absolutePath)) < 0
  );
}

function normalizeReadmeImagePath(rawCandidate: string): string | null {
  const trimmed = rawCandidate.trim();
  if (!trimmed || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(trimmed)) {
    return null;
  }
  const withoutQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? "";
  const decoded = safeDecodeURIComponent(withoutQueryOrHash).replace(/^\//, "");
  if (!decoded || decoded.includes("\0") || decoded.includes(":") || decoded.includes("\\")) {
    return null;
  }
  return decoded;
}

// A quote opens a value only right after `=`; the lookahead+backreference keeps it atomic so
// backtracking cannot re-read the value as plain text.
// A comment (to `-->`, `--!>` or the end) hides the links inside it, as in a browser.
const HTML_LINK_RE =
  /<!--(?:-?>|[\s\S]*?--!?>|[\s\S]*)|<link\b(?:[^<>=]|=(?=([\t\n\f\r ]*(?:"[^"]*"|'[^']*')|))\1)*>/gi;
// `rel` is an unordered, whitespace-separated token list; any `icon` token marks an icon link.
const ICON_REL_VALUE = String.raw`(?:"(?:[^"]*[\t\n\f\r ])?icon(?=[\t\n\f\r "])|'(?:[^']*[\t\n\f\r ])?icon(?=[\t\n\f\r ']))`;
// HTML attribute syntax: a name, then an optional double-quoted, single-quoted, or unquoted value.
const HTML_ATTRIBUTE_RE =
  /([^\t\n\f\r "'<>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+)))?/g;
const ICON_REL_RE = new RegExp(
  String.raw`(?:^|[\s,{]|\*\/)(?:"rel"|'rel'|rel)\s*:\s*${ICON_REL_VALUE}`,
  "i",
);
const ICON_HREF_RE =
  /(?:^|[\s,{]|\*\/)(?:"href"|'href'|href)\s*:\s*(["'])((?:\\[^?#]|(?!\1)[^\\?#])+)/i;
const JS_WORD_RE = /[\w$\u0080-\uffff]+/y;
// After these words a `/` or `<` starts an operand; after any other word it is an operator.
const JS_EXPRESSION_KEYWORDS = new Set([
  "await",
  "case",
  "default",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);
const JS_STATEMENT_HEAD_KEYWORDS = new Set(["for", "if", "while", "with"]);
// A fragment or element name; `<T,>`, `<T = X>` and `<T extends X>` open a generic arrow instead.
const JSX_OPEN_RE = /<(?:>|[A-Za-z_$][\w$.:-]*(?![\w$.:-])(?!\s*(?:[,=]|extends\s)))/y;
// https://html.spec.whatwg.org/multipage/parsing.html#numeric-character-reference-end-state
const HTML_C1_REPLACEMENTS: Readonly<Partial<Record<number, number>>> = {
  0x80: 0x20ac,
  0x82: 0x201a,
  0x83: 0x0192,
  0x84: 0x201e,
  0x85: 0x2026,
  0x86: 0x2020,
  0x87: 0x2021,
  0x88: 0x02c6,
  0x89: 0x2030,
  0x8a: 0x0160,
  0x8b: 0x2039,
  0x8c: 0x0152,
  0x8e: 0x017d,
  0x91: 0x2018,
  0x92: 0x2019,
  0x93: 0x201c,
  0x94: 0x201d,
  0x95: 0x2022,
  0x96: 0x2013,
  0x97: 0x2014,
  0x98: 0x02dc,
  0x99: 0x2122,
  0x9a: 0x0161,
  0x9b: 0x203a,
  0x9c: 0x0153,
  0x9e: 0x017e,
  0x9f: 0x0178,
};

export class ProjectFaviconResolutionError extends Schema.TaggedError<ProjectFaviconResolutionError>()(
  "ProjectFaviconResolutionError",
  {
    operation: Schema.Literals([
      "normalize-workspace",
      "resolve-path",
      "stat-candidate",
      "read-source",
    ]),
    workspaceRoot: Schema.String,
    relativePath: Schema.optional(Schema.String),
    absolutePath: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to resolve project favicon during ${this.operation} for workspace ${this.workspaceRoot}.`;
  }
}

const isWorkspaceRootNotExistsError = Schema.is(WorkspacePaths.WorkspaceRootNotExistsError);

export const isMissingWorkspaceRoot = (error: ProjectFaviconResolutionError): boolean =>
  error.operation === "normalize-workspace" && isWorkspaceRootNotExistsError(error.cause);

export class ProjectFaviconResolver extends Context.Service<
  ProjectFaviconResolver,
  {
    readonly resolvePath: (
      cwd: string,
      faviconPath?: string,
    ) => Effect.Effect<string | null, ProjectFaviconResolutionError>;
    /** Forgets cached lookups for a workspace whose files changed, such as a finished clone. */
    readonly invalidate: (cwd: string) => Effect.Effect<void>;
  }
>()("t3/project/ProjectFaviconResolver") {}

export function decodeHtmlAttribute(value: string, html: boolean): string {
  return value.replace(
    /&(?:([a-z][a-z\d]*)([;=]?)|#(?:(\d+)|x([a-f\d]+));?)/gi,
    (reference, name?: string, terminator?: string, decimal?: string, hex?: string) => {
      if (name !== undefined) {
        // HTML attributes, unlike JSX, decode legacy names without `;` unless `=` or an alphanumeric follows.
        const decoded =
          terminator === ";"
            ? Object.hasOwn(characterEntities, name)
            : terminator === "" && html && characterEntitiesLegacy.includes(name);
        return decoded ? characterEntities[name]! : reference;
      }
      const codePoint = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        return "\uFFFD";
      }
      return String.fromCodePoint(HTML_C1_REPLACEMENTS[codePoint] ?? codePoint);
    },
  );
}

type JsLexFrame =
  | { readonly kind: "code"; readonly closesOnBrace: boolean; depth: number }
  | { readonly kind: "template" }
  | { readonly kind: "tag"; readonly closing: boolean }
  | { readonly kind: "children" };

function quotedEnd(source: string, start: number, javascript: boolean): number {
  const quote = source[start];
  for (let index = start + 1; index < source.length; index++) {
    const char = source[index];
    if (char === quote) return index + 1;
    if (!javascript) continue;
    if (char === "\\") index++;
    else if (char === "\n") return index;
  }
  return source.length;
}

function regexLiteralEnd(source: string, start: number): number {
  let inClass = false;
  for (let index = start + 1; index < source.length; index++) {
    const char = source[index];
    if (char === "\n") return -1;
    if (char === "\\") index++;
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) return index + 1;
  }
  return -1;
}

// Replaces JS and JSX comments with a space, so a commented-out icon is not read as declared.
// `//` and `/*` are ordinary text inside strings, templates, regex literals and JSX text, so the
// scan tracks those; a `/` or `<` is a regex or JSX opener only where an expression can start.
function maskJsComments(source: string): string {
  const kept: Array<string> = [];
  let keptUntil = 0;
  let index = 0;
  let expressionNext = true;
  let lastWord: string | undefined;
  // One entry per open `(`: whether it is a statement head such as `if (...)`, after which a
  // statement, and so a regex, can start.
  const statementHeads: Array<boolean> = [];
  // A `/` that opened no regex on its line stops later ones there from rescanning the line.
  let noRegexBefore = 0;
  const stack: Array<JsLexFrame> = [{ kind: "code", closesOnBrace: false, depth: 0 }];
  const openExpression = () => {
    stack.push({ kind: "code", closesOnBrace: true, depth: 0 });
    expressionNext = true;
  };
  const skipComment = (): boolean => {
    const next = source[index + 1];
    if (source[index] !== "/" || (next !== "/" && next !== "*")) return false;
    const close = next === "/" ? source.indexOf("\n", index) : source.indexOf("*/", index + 2);
    kept.push(source.slice(keptUntil, index), " ");
    index = keptUntil = close === -1 ? source.length : next === "/" ? close : close + 2;
    return true;
  };

  while (index < source.length) {
    const frame = stack.at(-1)!;
    const char = source[index]!;
    if (frame.kind === "template") {
      if (char === "`") {
        stack.pop();
        expressionNext = false;
      } else if (char === "$" && source[index + 1] === "{") {
        openExpression();
        index++;
      } else if (char === "\\") {
        index++;
      }
      index++;
    } else if (frame.kind === "children") {
      if (char === "{") {
        openExpression();
      } else if (char === "<") {
        const closing = source[index + 1] === "/";
        stack.push({ kind: "tag", closing });
        if (closing) index++;
      }
      index++;
    } else if (frame.kind === "tag") {
      if (skipComment()) continue;
      if (char === '"' || char === "'") {
        index = quotedEnd(source, index, false);
        continue;
      }
      const selfClosing = char === "/" && source[index + 1] === ">";
      if (char === "{") {
        openExpression();
      } else if (selfClosing || (char === ">" && frame.closing)) {
        stack.pop();
        if (!selfClosing && stack.at(-1)!.kind === "children") stack.pop();
        expressionNext = false;
        if (selfClosing) index++;
      } else if (char === ">") {
        stack[stack.length - 1] = { kind: "children" };
      }
      index++;
    } else {
      if (skipComment()) continue;
      if (char === '"' || char === "'") {
        index = quotedEnd(source, index, true);
        expressionNext = false;
        continue;
      }
      JS_WORD_RE.lastIndex = index;
      const word = JS_WORD_RE.exec(source)?.[0];
      if (word !== undefined) {
        lastWord = source[index - 1] === "." ? undefined : word;
        expressionNext = lastWord !== undefined && JS_EXPRESSION_KEYWORDS.has(lastWord);
        index += word.length;
        continue;
      }
      if (char === "/" && expressionNext && index >= noRegexBefore) {
        const end = regexLiteralEnd(source, index);
        if (end !== -1) {
          index = end;
          expressionNext = false;
          continue;
        }
        const lineEnd = source.indexOf("\n", index);
        noRegexBefore = lineEnd === -1 ? source.length : lineEnd;
      }
      JSX_OPEN_RE.lastIndex = index;
      if (char === "`") {
        stack.push({ kind: "template" });
      } else if (char === "<" && expressionNext && JSX_OPEN_RE.test(source)) {
        stack.push({ kind: "tag", closing: false });
      } else if (char === "}" && frame.closesOnBrace && frame.depth === 0) {
        stack.pop();
        expressionNext = false;
      } else if (!/\s/.test(char)) {
        if (char === "{") frame.depth++;
        else if (char === "}" && frame.depth > 0) frame.depth--;
        else if (char === "(") {
          statementHeads.push(lastWord !== undefined && JS_STATEMENT_HEAD_KEYWORDS.has(lastWord));
        }
        expressionNext = char === ")" ? (statementHeads.pop() ?? false) : char !== "]";
        lastWord = undefined;
      }
      index++;
    }
  }
  kept.push(source.slice(keptUntil));
  return kept.join("");
}

function* extractIconHrefs(text: string, html: boolean): Generator<string> {
  const source = html ? text : maskJsComments(text);
  for (const [tag] of source.matchAll(HTML_LINK_RE)) {
    if (tag.startsWith("<!--")) continue;
    const attributes = new Map<string, { value: string; quoted: boolean }>();
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of tag
      .slice("<link".length)
      .matchAll(HTML_ATTRIBUTE_RE)) {
      const key = name!.toLowerCase();
      if (attributes.has(key)) continue;
      const quotedValue = doubleQuoted ?? singleQuoted;
      attributes.set(key, {
        value: quotedValue ?? unquoted ?? "",
        quoted: quotedValue !== undefined,
      });
    }
    const rawRel = attributes.get("rel")?.value;
    if (rawRel === undefined) continue;
    const rel = (html ? decodeHtmlAttribute(rawRel, true) : rawRel)
      .toLowerCase()
      .split(/[\t\n\f\r ]+/);
    if (!rel.includes("icon")) continue;
    const href = attributes.get("href");
    // An unquoted `{...}` is a JSX expression, not a path.
    if (!href || (!href.quoted && href.value.startsWith("{"))) continue;
    const path = decodeHtmlAttribute(href.value, html).split(/[?#]/, 1)[0];
    if (path) yield path;
  }
  for (const run of source.split("}")) {
    if (!ICON_REL_RE.test(run)) continue;
    const [, quote, href] = run.match(ICON_HREF_RE) ?? [];
    if (href) {
      yield href.replace(/\\([\s\S])/g, (escape, character: string) =>
        character === quote ? character : escape,
      );
    }
  }
}

export const optionOnNotFound = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
): Effect.Effect<Option.Option<A>, PlatformError.PlatformError, R> =>
  effect.pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(Option.none<A>()) : Effect.fail(error),
    }),
  );

// A path through a file (ENOTDIR) or a symlink loop names no file either.
const optionOnMissing = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
): Effect.Effect<Option.Option<A>, PlatformError.PlatformError, R> =>
  optionOnNotFound(effect).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "BadResource",
      () => Effect.succeedNone,
    ),
  );

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const projectFileLoader = yield* T3ProjectFileLoader.T3ProjectFileLoader;

  const resolveIconHref = (href: string, sourceFile: string): ReadonlyArray<string> => {
    // `data:`, `https:` and `//host` icons name no project file, and a long data URL fails `stat`.
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href.trim())) return [];
    // Browsers strip surrounding whitespace from URL attributes; file paths keep theirs.
    const clean = safeDecodeURIComponent(href.trim().replace(/^\//, ""));
    // A decoded NUL fails `stat` instead of missing.
    if (clean.includes("\0")) return [];
    const candidates = [path.join("public", clean), clean];
    // HTML in a subfolder is a Vite `root` (e.g. "src", "web"): a relative href resolves against
    // that folder, and an absolute one is served from the folder's own `public/`.
    const htmlDir = sourceFile.endsWith(".html") ? path.dirname(sourceFile) : ".";
    if (htmlDir !== ".") {
      candidates.push(
        path.join(htmlDir, href.trim().startsWith("/") ? path.join("public", clean) : clean),
      );
    }
    return candidates;
  };

  const findExistingFile = Effect.fn("ProjectFaviconResolver.findExistingFile", {
    attributes: routineSpan,
  })(function* (
    projectCwd: string,
    relativeCandidates: ReadonlyArray<string>,
    candidateScope: "workspace" | "filesystem",
  ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
    for (const relativePath of relativeCandidates) {
      const candidate = yield* (
        candidateScope === "filesystem" && path.isAbsolute(relativePath)
          ? Effect.succeed({ absolutePath: relativePath, relativePath })
          : workspacePaths.resolveRelativePathWithinRoot({
              workspaceRoot: projectCwd,
              relativePath,
            })
      ).pipe(
        Effect.asSome,
        Effect.catchTags({
          WorkspacePathOutsideRootError: () =>
            Effect.succeed(
              Option.none<{ readonly absolutePath: string; readonly relativePath: string }>(),
            ),
        }),
      );
      if (Option.isNone(candidate)) {
        continue;
      }
      const stats = yield* optionOnMissing(fileSystem.stat(candidate.value.absolutePath)).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectFaviconResolutionError({
              operation: "stat-candidate",
              workspaceRoot: projectCwd,
              relativePath,
              absolutePath: candidate.value.absolutePath,
              cause,
            }),
        ),
      );
      if (Option.isSome(stats) && stats.value.type === "File") {
        return candidate.value.absolutePath;
      }
    }
    return null;
  });

  const findIconFromSource = Effect.fn("ProjectFaviconResolver.findIconFromSource")(function* (
    projectCwd: string,
    sourceFile: string,
  ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
    const sourcePath = yield* workspacePaths
      .resolveRelativePathWithinRoot({
        workspaceRoot: projectCwd,
        relativePath: sourceFile,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectFaviconResolutionError({
              operation: "resolve-path",
              workspaceRoot: projectCwd,
              relativePath: sourceFile,
              cause,
            }),
        ),
      );
    const stats = yield* optionOnMissing(fileSystem.stat(sourcePath.absolutePath)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectFaviconResolutionError({
            operation: "stat-candidate",
            workspaceRoot: projectCwd,
            relativePath: sourceFile,
            absolutePath: sourcePath.absolutePath,
            cause,
          }),
      ),
    );
    if (Option.isNone(stats) || stats.value.type !== "File") {
      return null;
    }
    const source = yield* optionOnMissing(
      fileSystem.open(sourcePath.absolutePath, { flag: "r" }).pipe(
        Effect.flatMap((file) => file.readAlloc(ICON_SOURCE_SCAN_BYTES)),
        Effect.scoped,
      ),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectFaviconResolutionError({
            operation: "read-source",
            workspaceRoot: projectCwd,
            relativePath: sourceFile,
            absolutePath: sourcePath.absolutePath,
            cause,
          }),
      ),
    );
    if (Option.isNone(source) || Option.isNone(source.value)) {
      return null;
    }
    const hrefs = Array.from(
      extractIconHrefs(new TextDecoder().decode(source.value.value), sourceFile.endsWith(".html")),
    );
    const candidates = hrefs.flatMap((href) => resolveIconHref(href, sourceFile));
    return yield* findExistingFile(projectCwd, candidates, "workspace");
  });

  const resolveConfinedBrandImage = Effect.fn("ProjectFaviconResolver.resolveConfinedBrandImage", {
    attributes: routineSpan,
  })(function* (
    projectCwd: string,
    realRoot: string,
    relativeName: string,
  ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
    if (
      !relativeName ||
      relativeName.includes(":") ||
      relativeName.startsWith("/") ||
      relativeName.startsWith("\\")
    ) {
      return null;
    }
    if (!BRAND_LOGO_EXTENSIONS.has(path.extname(relativeName).toLowerCase())) {
      return null;
    }
    const candidate = yield* workspacePaths
      .resolveRelativePathWithinRoot({
        workspaceRoot: projectCwd,
        relativePath: relativeName,
      })
      .pipe(
        Effect.asSome,
        Effect.catchTags({
          WorkspacePathOutsideRootError: () =>
            Effect.succeed(
              Option.none<{ readonly absolutePath: string; readonly relativePath: string }>(),
            ),
        }),
      );
    if (Option.isNone(candidate)) {
      return null;
    }
    const stats = yield* optionOnMissing(fileSystem.stat(candidate.value.absolutePath)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectFaviconResolutionError({
            operation: "stat-candidate",
            workspaceRoot: projectCwd,
            relativePath: relativeName,
            absolutePath: candidate.value.absolutePath,
            cause,
          }),
      ),
    );
    if (Option.isNone(stats) || stats.value.type !== "File") {
      return null;
    }
    const size = Number(stats.value.size);
    if (size <= 0 || size > MAX_BRAND_LOGO_BYTES) {
      return null;
    }
    const realCandidate = yield* fileSystem
      .realPath(candidate.value.absolutePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (realCandidate === null || !isSameOrInsideProjectPath(realRoot, realCandidate)) {
      return null;
    }
    return candidate.value.absolutePath;
  });

  const findBrandOrReadmeLogo = Effect.fn("ProjectFaviconResolver.findBrandOrReadmeLogo", {
    attributes: routineSpan,
  })(function* (
    projectCwd: string,
  ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
    const realRoot = yield* fileSystem
      .realPath(projectCwd)
      .pipe(Effect.orElseSucceed(() => projectCwd));

    const readBoundedBrandEntries = Effect.fn("ProjectFaviconResolver.readBoundedBrandEntries")(
      function* (directoryPath: string, folder: string) {
        return yield* Effect.tryPromise({
          try: async (signal) => {
            const dir = await NodeFSP.opendir(directoryPath);
            try {
              const names: Array<string> = [];
              for await (const dirent of dir) {
                if (signal.aborted) break;
                names.push(dirent.name);
                if (names.length >= MAX_BRAND_DIRECTORY_ENTRIES) break;
              }
              return names;
            } finally {
              await dir.close().catch(() => {});
            }
          },
          catch: (cause) =>
            new ProjectFaviconResolutionError({
              operation: "read-source",
              workspaceRoot: projectCwd,
              relativePath: folder || ".",
              absolutePath: directoryPath,
              cause,
            }),
        }).pipe(
          Effect.catchIf(
            (error) => {
              const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
              return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
            },
            () => Effect.succeed([] as ReadonlyArray<string>),
          ),
        );
      },
    );

    const scanBrandFolder = Effect.fn("ProjectFaviconResolver.scanBrandFolder")(function* (
      folder: string,
    ): Effect.fn.Return<BrandLogoCandidate | null, ProjectFaviconResolutionError> {
      const directoryPath = folder === "" ? projectCwd : path.join(projectCwd, folder);
      const directoryStat = yield* optionOnMissing(fileSystem.stat(directoryPath)).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectFaviconResolutionError({
              operation: "stat-candidate",
              workspaceRoot: projectCwd,
              relativePath: folder || ".",
              absolutePath: directoryPath,
              cause,
            }),
        ),
      );
      if (Option.isNone(directoryStat) || directoryStat.value.type !== "Directory") {
        return null;
      }
      const realDir = yield* fileSystem
        .realPath(directoryPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (realDir === null || !isSameOrInsideProjectPath(realRoot, realDir)) {
        return null;
      }
      const isBrandFolder = folder.split("/").includes("brand");
      if (!isBrandFolder) {
        for (let rank = 0; rank < BRAND_LOGO_STEMS.length; rank++) {
          const targetStem = BRAND_LOGO_STEMS[rank]!;
          for (const ext of [".svg", ".ico", ".png"] as const) {
            const entry = `${targetStem}${ext}`;
            const relativeName = folder === "" ? entry : `${folder}/${entry}`;
            const resolved = yield* resolveConfinedBrandImage(projectCwd, realRoot, relativeName);
            if (resolved !== null) {
              return {
                rank,
                brandedOnly: 0,
                nonSvg: ext === ".svg" ? 0 : 1,
                absolutePath: resolved,
              };
            }
          }
        }
        return null;
      }
      const entries = yield* readBoundedBrandEntries(directoryPath, folder);
      let best: BrandLogoCandidate | null = null;
      for (const entry of entries) {
        const ext = path.extname(entry).toLowerCase();
        if (!BRAND_LOGO_EXTENSIONS.has(ext)) {
          continue;
        }
        const stem = path.basename(entry, path.extname(entry)).toLowerCase();
        for (let rank = 0; rank < BRAND_LOGO_STEMS.length; rank++) {
          const targetStem = BRAND_LOGO_STEMS[rank]!;
          const exact = stem === targetStem;
          const branded = isBrandFolder && stem.endsWith(`-${targetStem}`);
          if (!exact && !branded) {
            continue;
          }
          const relativeName = `${folder}/${entry}`;
          const resolved = yield* resolveConfinedBrandImage(projectCwd, realRoot, relativeName);
          if (resolved !== null) {
            const candidate: BrandLogoCandidate = {
              rank,
              brandedOnly: exact ? 0 : 1,
              nonSvg: ext === ".svg" ? 0 : 1,
              absolutePath: resolved,
            };
            if (isBetterBrandCandidate(candidate, best)) {
              best = candidate;
            }
          }
          break;
        }
      }
      return best;
    });

    const folderWinners = yield* Effect.forEach(BRAND_LOGO_FOLDERS, scanBrandFolder, {
      concurrency: 4,
    });
    let bestOverall: BrandLogoCandidate | null = null;
    for (const candidate of folderWinners) {
      if (candidate !== null && isBetterBrandCandidate(candidate, bestOverall)) {
        bestOverall = candidate;
      }
    }
    if (bestOverall !== null) {
      return bestOverall.absolutePath;
    }

    for (const readmeName of README_CANDIDATES) {
      const readmePath = path.join(projectCwd, readmeName);
      const readmeInfo = yield* optionOnMissing(fileSystem.lstat(readmePath)).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectFaviconResolutionError({
              operation: "stat-candidate",
              workspaceRoot: projectCwd,
              relativePath: readmeName,
              absolutePath: readmePath,
              cause,
            }),
        ),
      );
      if (Option.isNone(readmeInfo) || readmeInfo.value.type !== "File") {
        continue;
      }
      const readmeBytes = yield* optionOnMissing(
        fileSystem.open(readmePath, { flag: "r" }).pipe(
          Effect.flatMap((file) => file.readAlloc(README_LOGO_SCAN_BYTES)),
          Effect.scoped,
        ),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectFaviconResolutionError({
              operation: "read-source",
              workspaceRoot: projectCwd,
              relativePath: readmeName,
              absolutePath: readmePath,
              cause,
            }),
        ),
      );
      if (Option.isNone(readmeBytes) || Option.isNone(readmeBytes.value)) {
        return null;
      }
      const intro = new TextDecoder().decode(readmeBytes.value.value);
      for (const match of intro.matchAll(README_IMAGE_RE)) {
        const rawCandidate = match[1] ?? match[2] ?? "";
        const normalizedCandidate = normalizeReadmeImagePath(rawCandidate);
        if (normalizedCandidate === null || !README_LOGO_NAME_RE.test(normalizedCandidate)) {
          continue;
        }
        const found = yield* resolveConfinedBrandImage(projectCwd, realRoot, normalizedCandidate);
        if (found !== null) {
          return found;
        }
      }
      return null;
    }
    return null;
  });

  // Probe concurrently but join in list order so lower-ranked probes cannot delay a hit.
  // A failure surfaces only if no earlier probe found a file. Probes are short file checks, so the
  // rest finish on their own after a hit rather than being interrupted into failed trace spans.
  const firstInOrder = Effect.fn("ProjectFaviconResolver.firstInOrder")(function* <A>(
    items: ReadonlyArray<A>,
    probe: (item: A) => Effect.Effect<string | null, ProjectFaviconResolutionError>,
  ) {
    const fibers = yield* Effect.forEach(items, (item) => Effect.forkDetach(probe(item)));
    for (const fiber of fibers) {
      const found = yield* Fiber.join(fiber);
      if (found) {
        return found;
      }
    }
    return null;
  });

  const resolvePathUncached = Effect.fn("ProjectFaviconResolver.resolvePathUncached")(function* (
    cwd: string,
    faviconPath?: string,
  ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
    const projectCwd = yield* workspacePaths.normalizeWorkspaceRoot(cwd).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectFaviconResolutionError({
            operation: "normalize-workspace",
            workspaceRoot: cwd,
            cause,
          }),
      ),
    );
    if (faviconPath !== undefined) {
      const existing = yield* findExistingFile(projectCwd, [faviconPath], "filesystem");
      if (existing) {
        return existing;
      }
    }

    const projectFile = yield* projectFileLoader.load(projectCwd);
    if (Option.isSome(projectFile) && projectFile.value.iconPath !== undefined) {
      const existing = yield* findExistingFile(
        projectCwd,
        [projectFile.value.iconPath],
        "workspace",
      );
      if (existing) {
        return existing;
      }
    }

    const wellKnown = yield* firstInOrder(FAVICON_CANDIDATES, (candidate) =>
      findExistingFile(projectCwd, [candidate], "workspace"),
    );
    if (wellKnown) {
      return wellKnown;
    }

    const sourceDeclared = yield* firstInOrder(ICON_SOURCE_FILES, (sourceFile) =>
      findIconFromSource(projectCwd, sourceFile),
    );
    if (sourceDeclared) {
      return sourceDeclared;
    }

    const brandOrReadme = yield* findBrandOrReadmeLogo(projectCwd);
    if (brandOrReadme) {
      return brandOrReadme;
    }

    return yield* findExistingFile(projectCwd, FALLBACK_FAVICON_CANDIDATES, "workspace");
  });

  const faviconCache = yield* Cache.makeWith<string, string | null, ProjectFaviconResolutionError>(
    (key) => {
      const { cwd, faviconPath } = parseFaviconCacheKey(key);
      return resolvePathUncached(cwd, faviconPath);
    },
    {
      capacity: FAVICON_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (value: string | null) =>
          value === null ? FAVICON_NEGATIVE_CACHE_TTL : FAVICON_POSITIVE_CACHE_TTL,
        onFailure: (cause) =>
          Option.exists(Cause.findErrorOption(cause), isMissingWorkspaceRoot)
            ? FAVICON_NEGATIVE_CACHE_TTL
            : Duration.zero,
      }),
    },
  );

  const resolvePath: ProjectFaviconResolver["Service"]["resolvePath"] = Effect.fn(
    "ProjectFaviconResolver.resolvePath",
  )(function* (cwd, faviconPath) {
    const key = faviconCacheKey(cwd, faviconPath);
    const cached = yield* Cache.get(faviconCache, key);
    if (cached === null) {
      return null;
    }

    const stats = yield* optionOnMissing(fileSystem.stat(cached)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectFaviconResolutionError({
            operation: "stat-candidate",
            workspaceRoot: cwd,
            absolutePath: cached,
            cause,
          }),
      ),
    );
    if (Option.isSome(stats) && stats.value.type === "File") {
      return cached;
    }

    yield* Cache.invalidate(faviconCache, key);
    return yield* Cache.get(faviconCache, key);
  });

  const invalidate: ProjectFaviconResolver["Service"]["invalidate"] = (cwd) =>
    Cache.keys(faviconCache).pipe(
      Effect.flatMap((keys) =>
        Effect.forEach(
          Array.from(keys).filter((key) => parseFaviconCacheKey(key).cwd === cwd),
          (key) => Cache.invalidate(faviconCache, key),
          { discard: true },
        ),
      ),
    );

  return ProjectFaviconResolver.of({ resolvePath, invalidate });
});

export const layer = Layer.effect(ProjectFaviconResolver, make);
