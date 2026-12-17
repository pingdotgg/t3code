// Ported from ponytail's band (hooks/band/metrics.ts and definition-search.mjs,
// https://github.com/DietrichGebert/ponytail, MIT) so the numbers match its Claude Code band.
// shortcut: regex, not a parser, as in ponytail; nested and dynamic definitions are missed.

const DEFINITIONS: ReadonlyArray<readonly [ReadonlyArray<string>, ReadonlyArray<RegExp>]> = [
  [[".py"], [/^(?:async\s+)?def\s+([A-Za-z]\w*)/gm, /^class\s+([A-Za-z]\w*)/gm]],
  [
    [
      ".js",
      ".jsx",
      ".ts",
      ".tsx",
      ".mjs",
      ".mjsx",
      ".mts",
      ".mtsx",
      ".cjs",
      ".cjsx",
      ".cts",
      ".ctsx",
    ],
    [
      /^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
      /^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/gm,
    ],
  ],
  [[".go"], [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z]\w*)/gm]],
  [[".rs"], [/^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/gm]],
  [[".rb"], [/^\s*def\s+(?:self\.)?([A-Za-z]\w*[?!]?)/gm]],
];

/** `git grep -E` pattern for lines that may define something; the per-language rules decide. */
export const GREP_DEFINITIONS =
  "^[[:space:]]*(export|async|def|class|function|func|pub|fn)[[:space:]]";

/** Case-sensitive globs whatever the calling shell does with paths. */
export const DEFINITION_PATH_ENV = { GIT_LITERAL_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0" };

const EXTENSIONS = DEFINITIONS.flatMap(([extensions]) => extensions);
export const DEFINITION_PATHS = [
  ...EXTENSIONS.flatMap((ext) => [`:(glob)**/*${ext}`, `:(exclude,glob)**/*.min${ext}`]),
  ":(exclude,glob)**/node_modules/**",
  ":(exclude,glob)**/vendor/**",
  ":(exclude,glob)**/dist/**",
];

// Tests, vendored and generated code are not "reuse".
const SKIP_DIR =
  /(^|\/)(node_modules|\.git|dist|build|out|vendor|venv|\.venv|__pycache__|coverage|\.next|target|migrations|fixtures|tests?|__tests__|spec)(\/|$)/;
const SKIP_FILE = /(^|\/)(test_[^/]*|[^/]*(_test|\.test|\.spec|\.gen|\.min|\.d)\.[a-z]+)$/;

// Names too generic to say anything about reuse.
const GENERIC = new Set([
  "main",
  "init",
  "run",
  "get",
  "set",
  "test",
  "setup",
  "open",
  "close",
  "read",
  "write",
  "start",
  "stop",
  "load",
  "save",
  "update",
  "create",
  "delete",
  "handle",
  "render",
  "index",
  "new",
  "call",
  "apply",
]);

const definitionRules = (file: string) => {
  const ext = file.slice(file.lastIndexOf("."));
  return DEFINITIONS.find(([extensions]) => extensions.includes(ext))?.[1];
};

const normalize = (path: string) => path.replace(/\\/g, "/");

const isSource = (file: string) => {
  const path = normalize(file);
  return definitionRules(path) !== undefined && !SKIP_DIR.test(path) && !SKIP_FILE.test(path);
};

function definitionsIn(file: string, text: string): string[] {
  const names = new Set<string>();
  for (const rule of definitionRules(normalize(file)) ?? []) {
    for (const match of text.matchAll(rule)) if (match[1]) names.add(match[1]);
  }
  return [...names];
}

/** Names defined in the repo, from `git grep -nE GREP_DEFINITIONS` output ("file:line:text" rows). */
export function parseDefinitions(stdout: string): Set<string> {
  const known = new Set<string>();
  for (const row of stdout.split("\n")) {
    const match = /^(.+?):\d+:(.*)$/.exec(row);
    if (!match?.[1] || !isSource(match[1])) continue;
    for (const name of definitionsIn(match[1], (match[2] ?? "").trimStart())) known.add(name);
  }
  return known;
}

/** Lines of `after` that `before` did not have: what an edit added. */
const addedLines = (before: string, after: string) => {
  const old = new Set(before.split("\n"));
  return after
    .split("\n")
    .filter((line) => !old.has(line))
    .join("\n");
};

/** Known names the added code calls, skipping its own new definitions. */
const callsIn = (text: string, known: ReadonlySet<string>, own: ReadonlyArray<string>) => {
  const names = new Set<string>();
  for (const match of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = match[1] ?? "";
    if (known.has(name) && !own.includes(name) && !GENERIC.has(name.toLowerCase())) names.add(name);
  }
  return [...names];
};

export interface ReuseTally {
  readonly reused: ReadonlySet<string>;
  readonly created: ReadonlySet<string>;
}

export const EMPTY_REUSE_TALLY: ReuseTally = { reused: new Set(), created: new Set() };

/** Folds one successful Edit/Write of a source file into the tally, as ponytail's band does. */
export function tallyEdit(
  tally: ReuseTally,
  edit: { readonly file: string; readonly before: string; readonly after: string },
  known: ReadonlySet<string>,
): ReuseTally {
  if (!isSource(edit.file)) return tally;
  const oldDefinitions = definitionsIn(edit.file, edit.before);
  const newDefinitions = definitionsIn(edit.file, edit.after);
  const created = newDefinitions.filter((name) => !oldDefinitions.includes(name));
  const reused = callsIn(addedLines(edit.before, edit.after), known, newDefinitions);
  return {
    reused: new Set([...tally.reused, ...reused]),
    created: new Set([...tally.created, ...created]),
  };
}

/** Share of reused names; undefined until there are 3 to judge by. */
export const reusePercent = (tally: ReuseTally) => {
  const total = tally.reused.size + tally.created.size;
  return total < 3 ? undefined : Math.round((tally.reused.size / total) * 100);
};
