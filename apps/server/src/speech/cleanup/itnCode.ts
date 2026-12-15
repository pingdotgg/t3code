import { bareCase, CODE_MARK, IDENTIFIER, norm } from "./itn.ts";
import { chars, isLowercase, isUppercase, trimChars, trimEndChars } from "./text.ts";

// A model-tagged CODE span: spoken symbol joins (`foo_bar`, `src/main.rs`, `--dry-run`) and
// spoken lowerCamelCase identifiers (`useState`). Prose the span head mislabels ("tuple
// variant", "extra slash icon") lacks code syntax or identifier cues and stays as heard.

/** UI and typography nouns after a symbol name in prose ("slash command", "plus button"). */
const SYMBOL_META_NOUNS = new Set([
  "badge",
  "badges",
  "button",
  "buttons",
  "char",
  "character",
  "characters",
  "chars",
  "command",
  "commands",
  "delimiter",
  "delimiters",
  "glyph",
  "glyphs",
  "icon",
  "icons",
  "key",
  "keys",
  "literal",
  "literals",
  "mark",
  "marks",
  "menu",
  "menus",
  "operator",
  "operators",
  "pill",
  "pills",
  "prefix",
  "prefixes",
  "prompt",
  "prompts",
  "separator",
  "separators",
  "shortcut",
  "shortcuts",
  "sign",
  "signs",
  "stroke",
  "strokes",
  "suffix",
  "suffixes",
  "symbol",
  "symbols",
  "syntax",
  "token",
  "tokens",
]);
/** Prose modifiers of "slash" ("extra slash", "trailing slash"), never a path `a/b`. */
const SLASH_PROSE_MODIFIERS = new Set([
  "a",
  "an",
  "bare",
  "broken",
  "double",
  "duplicate",
  "extra",
  "leading",
  "literal",
  "missing",
  "my",
  "our",
  "random",
  "single",
  "stray",
  "that",
  "the",
  "these",
  "this",
  "those",
  "trailing",
  "unexpected",
  "weird",
  "your",
]);
/** Words that cannot appear inside an unprefixed spoken camelCase identifier. */
const PROSE_CAMEL_BLOCKLIST = new Set([
  "a",
  "already",
  "also",
  "although",
  "am",
  "an",
  "and",
  "are",
  "at",
  "be",
  "because",
  "been",
  "being",
  "but",
  "can",
  "could",
  "did",
  "do",
  "does",
  "even",
  "had",
  "have",
  "he",
  "her",
  "him",
  "his",
  "how",
  "i",
  "its",
  "just",
  "may",
  "me",
  "might",
  "must",
  "my",
  "no",
  "nor",
  "not",
  "only",
  "or",
  "our",
  "really",
  "shall",
  "she",
  "should",
  "so",
  "still",
  "that",
  "the",
  "their",
  "them",
  "these",
  "they",
  "this",
  "those",
  "though",
  "unless",
  "until",
  "us",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "whether",
  "which",
  "while",
  "who",
  "whom",
  "whose",
  "why",
  "will",
  "would",
  "yet",
  "you",
  "your",
]);
/** Clause words right after "camel case" when it is discussed in prose. */
const EXPLICIT_CAMEL_HEAD_BLOCKLIST = new Set([
  "a",
  "an",
  "and",
  "are",
  "because",
  "but",
  "could",
  "for",
  "if",
  "in",
  "of",
  "or",
  "should",
  "that",
  "the",
  "this",
  "versus",
  "vs",
  "was",
  "were",
  "when",
  "where",
  "which",
  "while",
  "will",
  "with",
  "without",
  "would",
]);
/** Nouns after "dot" that are never field accesses ("dot product"). */
const DOT_PROSE_NOUNS = new Set([
  "matrices",
  "matrix",
  "notation",
  "notations",
  "pitch",
  "plot",
  "plots",
  "product",
  "products",
]);
/** Dotfiles and extensions allowed as a bare leading ".word" ("dot env" is ".env"). */
const LEADING_DOT_ALLOWLIST = new Set([
  "bashrc",
  "cargo",
  "clangd",
  "config",
  "cpp",
  "css",
  "csv",
  "dockerignore",
  "editorconfig",
  "env",
  "eslintrc",
  "gguf",
  "git",
  "gitattributes",
  "github",
  "gitignore",
  "gitmodules",
  "go",
  "gz",
  "hpp",
  "htaccess",
  "html",
  "ini",
  "java",
  "js",
  "json",
  "jsx",
  "kt",
  "local",
  "lock",
  "log",
  "lua",
  "mailmap",
  "md",
  "mjs",
  "mp3",
  "mp4",
  "nix",
  "npmrc",
  "nvmrc",
  "onnx",
  "pdf",
  "php",
  "png",
  "prettierrc",
  "py",
  "rb",
  "rs",
  "rustfmt",
  "scss",
  "sh",
  "sql",
  "ssh",
  "svg",
  "swift",
  "tar",
  "toml",
  "ts",
  "tsx",
  "txt",
  "vimrc",
  "wasm",
  "wav",
  "webp",
  "xml",
  "yaml",
  "yml",
  "zig",
  "zip",
  "zshrc",
]);
/** React and UI hook stems for "use ..." spans. */
const REACT_HOOK_STEMS = new Set([
  "atom",
  "auth",
  "callback",
  "context",
  "debug",
  "deferred",
  "dispatch",
  "effect",
  "field",
  "focus",
  "form",
  "history",
  "hover",
  "id",
  "imperative",
  "knobs",
  "locale",
  "location",
  "memo",
  "motion",
  "mutation",
  "navigate",
  "optimistic",
  "params",
  "portal",
  "query",
  "reducer",
  "ref",
  "route",
  "router",
  "selector",
  "signal",
  "spring",
  "state",
  "store",
  "theme",
  "transition",
]);

const CODE_SYMBOLS = new Map([
  ["dot", "."],
  ["slash", "/"],
  ["backslash", "\\"],
  ["colon", ":"],
  ["dash", "-"],
  ["hyphen", "-"],
  ["minus", "-"],
  ["underscore", "_"],
  ["plus", "+"],
  ["hash", "#"],
  ["equals", "="],
  ["ampersand", "&"],
  ["tilde", "~"],
]);

/** `text` is lowercased for matching; `cased` is what the joined code emits. */
type Piece = { readonly sym: boolean; readonly text: string; readonly cased: string };

function parsePieces(pairs: ReadonlyArray<Word>): Piece[] {
  const words = pairs.map((word) => word.lower);
  const hasSlash = words.includes("slash");
  const pieces: Piece[] = [];
  const symbol = (text: string) => pieces.push({ sym: true, text, cased: text });
  for (let i = 0; i < words.length;) {
    const word = words[i]!;
    const next = words[i + 1];
    if (word === "forward" && next === "slash") {
      symbol("/");
      i += 2;
    } else if (word === "colon" && next === "colon") {
      symbol("::");
      i += 2;
    } else if (i === 0 && word === "at" && hasSlash) {
      symbol("@");
      i += 1;
    } else {
      const sym = CODE_SYMBOLS.get(word);
      const core = bareCase(pairs[i]!.raw);
      // A capitalized first word is usually sentence case from the ASR, not the identifier.
      const cased = i === 0 && core.slice(1) === core.slice(1).toLowerCase() ? word : core;
      if (sym === undefined) pieces.push({ sym: false, text: word, cased });
      else symbol(sym);
      i += 1;
    }
  }
  return pieces;
}

// The reference compares these lengths in UTF-8 bytes.
const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

export const CLI_ONLY_COMMANDS = [
  "bunx",
  "chmod",
  "chown",
  "journalctl",
  "kubectl",
  "mkdir",
  "npm",
  "npx",
  "pnpm",
  "podman",
  "pytest",
  "rustc",
  "rustup",
  "sudo",
  "systemctl",
];
export const CLI_SUBCOMMANDS = [
  "branch",
  "build",
  "check",
  "checkout",
  "clippy",
  "clone",
  "commit",
  "diff",
  "fetch",
  "fmt",
  "install",
  "log",
  "merge",
  "nextest",
  "pull",
  "push",
  "rebase",
  "run",
  "stash",
  "status",
  "test",
];
const COMMAND_WORDS = new Set([...CLI_ONLY_COMMANDS, ...CLI_SUBCOMMANDS, "cargo", "git"]);
/** Their argument is a branch or ref, where `fix--login` and `feature/fix.auth--login` are names. */
const REF_COMMANDS = new Set(["branch", "checkout", "diff", "log", "merge", "rebase", "switch"]);

const isDash = (piece: Piece | undefined) => piece?.sym === true && piece.text === "-";
const isWord = (piece: Piece | undefined) => piece?.sym === false;
const hasSymbol = (pieces: ReadonlyArray<Piece>, symbols: string) =>
  pieces.some((piece) => piece.sym && symbols.includes(piece.text));

const afterCommandWord = (prev: string | undefined) =>
  prev !== undefined && COMMAND_WORDS.has(norm(prev));

/**
 * Pieces that start a flag and so follow a space. A flag and `btn--active` are the same words, so
 * a dash pair between two words is a flag only after a file name (`app.tsx --fix`) or, after a
 * command word, a name without a slash: the branch `feature/build--release` stays joined.
 * Four dashes are always the `--` separator and a flag (`build -- --mode`).
 */
function flagStarts(pieces: ReadonlyArray<Piece>, prev: string | undefined): ReadonlySet<number> {
  const runs: Array<{ readonly start: number; readonly length: number }> = [];
  for (let i = 1; i < pieces.length; i += 1) {
    if (!isDash(pieces[i])) continue;
    const start = i;
    while (isDash(pieces[i + 1])) i += 1;
    if (isWord(pieces[start - 1]) && isWord(pieces[i + 1]))
      runs.push({ start, length: i + 1 - start });
  }
  const pair = runs.find((run) => run.length === 2);
  const head = pair === undefined ? [] : pieces.slice(0, pair.start);
  const afterCommand =
    pair !== undefined &&
    !(prev !== undefined && REF_COMMANDS.has(norm(prev))) &&
    (hasSymbol(head, ".")
      ? !hasSymbol(pieces.slice(pair.start + 2), "./\\")
      : afterCommandWord(prev) && !hasSymbol(head, "/"));
  const starts = new Set<number>();
  for (const run of runs) {
    if (run.length === 4) starts.add(run.start).add(run.start + 2);
    else if (run.length === 2 && afterCommand) starts.add(run.start);
  }
  return starts;
}

function symbolCode(
  pairs: ReadonlyArray<Word>,
  prev: string | undefined,
  next: string | undefined,
): string | undefined {
  const pieces = parsePieces(pairs);
  // The tagger can end the span inside a flag ("build dash dash", then "watch"). Joined, that is
  // `build-- watch`, so after a command word the words stay as spoken; `i--` elsewhere still joins.
  if (
    next !== undefined &&
    afterCommandWord(prev) &&
    isWord(pieces.at(-3)) &&
    isDash(pieces.at(-2)) &&
    isDash(pieces.at(-1))
  )
    return undefined;
  const symCount = pieces.filter((piece) => piece.sym).length;
  if (symCount === 0 || pieces.length < 2) return undefined;
  for (let i = 0; i + 1 < pieces.length; i += 1) {
    const a = pieces[i]!;
    const b = pieces[i + 1]!;
    if (!a.sym && !b.sym) {
      const spelled =
        byteLength(a.text) === 1 && (byteLength(b.text) === 1 || /^[0-9]*$/.test(b.text));
      if (!spelled) return undefined;
    }
  }
  if (
    pieces.some(
      (piece, i) =>
        piece.sym &&
        piece.text === "." &&
        pieces[i + 1] !== undefined &&
        !pieces[i + 1]!.sym &&
        DOT_PROSE_NOUNS.has(pieces[i + 1]!.text),
    )
  )
    return undefined;
  const embeddedCode = pieces.some((piece) => !piece.sym && CODE_MARK.test(piece.text));
  const [first, second, third] = pieces;
  if (
    !embeddedCode &&
    first?.sym &&
    first.text === "." &&
    second &&
    !second.sym &&
    byteLength(second.text) > 1 &&
    !LEADING_DOT_ALLOWLIST.has(second.text)
  )
    return undefined;
  if (symCount === 1 && !embeddedCode) {
    if (pieces.at(-1)!.sym) return undefined;
    if (pieces.length === 2 && first!.sym && !second!.sym && SYMBOL_META_NOUNS.has(second!.text))
      return undefined;
    if (
      pieces.length === 3 &&
      !first!.sym &&
      second!.sym &&
      !third!.sym &&
      second!.text !== "_" &&
      second!.text !== "::"
    ) {
      if (SYMBOL_META_NOUNS.has(third!.text)) return undefined;
      if (second!.text === "/" && SLASH_PROSE_MODIFIERS.has(first!.text)) return undefined;
      if (second!.text === "." && ["a", "an", "the", "these", "those"].includes(first!.text))
        return undefined;
    }
  }
  const flags = flagStarts(pieces, prev);
  const joined = pieces.map((piece, i) => (flags.has(i) ? " " : "") + piece.cased).join("");
  return CODE_MARK.test(joined) ? joined : undefined;
}

const trimmedCore = (raw: string) => trimEndChars(trimChars(raw, "\"'()[]{}“”‘’`"), ",.?!;:");

function hasInternalUpper(raw: string): boolean {
  const list = chars(trimmedCore(raw));
  return list.some((ch, i) => i + 1 < list.length && isLowercase(ch) && isUppercase(list[i + 1]!));
}

type Word = { readonly raw: string; readonly lower: string };

const hasCasingStyleTail = (words: ReadonlyArray<Word>) =>
  words.some(
    (word, i) =>
      words[i + 1]?.lower === "case" &&
      ["camel", "snake", "kebab", "pascal", "title", "upper", "lower"].includes(word.lower),
  );

function lowerCamel(words: ReadonlyArray<Word>): string {
  let out = "";
  words.forEach(({ raw, lower }, idx) => {
    if (hasInternalUpper(raw)) {
      const [head, ...tail] = chars(trimmedCore(raw));
      if (head !== undefined) {
        out += (idx === 0 ? head.toLowerCase() : head.toUpperCase()) + tail.join("");
        return;
      }
    }
    out += idx === 0 ? lower : lower.slice(0, 1).toUpperCase() + lower.slice(1);
  });
  return out;
}

function isUnprefixedCamelIdentifier(words: ReadonlyArray<Word>): boolean {
  if (
    words.length < 2 ||
    words.length > 6 ||
    !words.every((word) => IDENTIFIER.test(word.lower)) ||
    hasCasingStyleTail(words) ||
    words.some((word) => PROSE_CAMEL_BLOCKLIST.has(word.lower)) ||
    words.some((word, i) => words.slice(0, i).some((prev) => prev.lower === word.lower))
  )
    return false;
  if (words.some((word) => hasInternalUpper(word.raw))) return true;
  const head = words[0]!.lower;
  const tail = words.slice(1).map((word) => word.lower);
  if (head === "use")
    return (
      tail.some((word) => REACT_HOOK_STEMS.has(word)) ||
      (words.length >= 3 &&
        ((tail[0] === "layout" && tail[1] === "effect") ||
          ((tail[0] === "local" || tail[0] === "session") && tail[1] === "storage")))
    );
  if ((head === "get" || head === "set") && words.length === 2)
    return ["attribute", "immediate", "interval", "item", "property", "state", "timeout"].includes(
      tail[0]!,
    );
  if (
    [
      "get",
      "find",
      "fetch",
      "load",
      "select",
      "query",
      "delete",
      "remove",
      "lookup",
      "filter",
      "sort",
      "group",
    ].includes(head) &&
    words.length >= 4
  )
    return words.slice(2, -1).some((word) => word.lower === "by");
  if ((head === "on" || head === "handle") && words.length === 2)
    return [
      "blur",
      "change",
      "click",
      "close",
      "focus",
      "input",
      "keydown",
      "keypress",
      "keyup",
      "mousedown",
      "mousemove",
      "mouseup",
      "press",
      "submit",
    ].includes(tail[0]!);
  if ((head === "on" || head === "handle") && words.length === 3)
    return (
      ["key", "mouse", "pointer", "touch"].includes(tail[0]!) &&
      ["down", "enter", "leave", "move", "press", "up"].includes(tail[1]!)
    );
  return false;
}

/** A CODE span: "foo underscore bar" is `foo_bar`, "use state" is `useState`. */
export function code(
  tokens: ReadonlyArray<string>,
  prev: string | undefined,
  next: string | undefined,
): string | undefined {
  const pairs: Word[] = tokens
    .map((raw) => ({ raw, lower: norm(raw) }))
    .filter((word) => word.lower !== "");
  if (pairs.length === 0) return undefined;
  const words = pairs.map((word) => word.lower);
  const joined = symbolCode(pairs, prev, next);
  if (joined !== undefined) return joined;
  if (parsePieces(pairs).some((piece) => piece.sym)) return undefined;
  let rest: Word[] | undefined;
  if (words[0] === "camel" && words[1] === "case") rest = pairs.slice(2);
  else if (words[0] === "lower" && words[1] === "camel" && words[2] === "case")
    rest = pairs.slice(3);
  else if (words[0] === "camelcase") rest = pairs.slice(1);
  if (rest !== undefined) {
    return rest.length >= 2 &&
      rest.length <= 6 &&
      rest.every((word) => IDENTIFIER.test(word.lower)) &&
      !hasCasingStyleTail(rest) &&
      !EXPLICIT_CAMEL_HEAD_BLOCKLIST.has(rest[0]!.lower)
      ? lowerCamel(rest)
      : undefined;
  }
  return isUnprefixedCamelIdentifier(pairs) ? lowerCamel(pairs) : undefined;
}
