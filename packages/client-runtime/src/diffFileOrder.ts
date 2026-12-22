import { classifyChangedFile } from "@t3tools/shared/changedFileKind";

interface OrderableDiffFile {
  readonly hunks?: ReadonlyArray<{
    readonly additionLineIndex: number;
    readonly deletionLineIndex: number;
  }>;
  readonly additionLines: ReadonlyArray<string>;
  readonly deletionLines: ReadonlyArray<string>;
}

type DiffFileTier = "source" | "test" | "generated";

// `_test` (Go, Python, Dart, Elixir), `_spec` (RSpec) and pytest's `test_x.py` name tests.
const AFFIXED_TEST_NAME = /_test\.(?:go|py|dart|exs)$|_spec\.rb$|^test_(.+)\.py$/;
// `.mts` also ends in `.ts`, so longer extensions come first.
const MODULE_EXTENSIONS = [".mts", ".cts", ".mjs", ".cjs", ".tsx", ".jsx", ".ts", ".js"];

function diffFileTier(path: string): DiffFileTier {
  // Review order puts build output and snapshots last even when the breakdown
  // counts them as code or test fixtures.
  if (/(?:^|\/)(?:__snapshots__|dist|build|vendor)\/|\.snap$/u.test(path)) return "generated";
  const kind = classifyChangedFile(path);
  if (kind === "generated") return "generated";
  return kind === "tests" || kind === "mocks" ? "test" : "source";
}

function stripExtension(path: string): string {
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  return dot > slash ? path.slice(0, dot) : path;
}

function baseName(path: string): string {
  return stripExtension(path.split("/").at(-1) ?? "");
}

// Import specifiers omit module extensions but keep dotted names such as `b.logic`, so module-map
// keys strip only the extensions an import could omit.
function stripModuleExtension(path: string): string {
  const extension = MODULE_EXTENSIONS.find((candidate) => path.endsWith(candidate));
  return extension === undefined ? path : path.slice(0, -extension.length);
}

function moduleName(path: string): string {
  return stripModuleExtension(path.split("/").at(-1) ?? "");
}

function resolveRelative(fromPath: string, specifier: string): string | null {
  const segments = fromPath.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "." || part === "") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.join("/");
}

// Up to three short block comments may sit before the path; the bounds keep each match's scan constant.
const COMMENT_GAP = String.raw`\s*(?:\/\*(?:[^*]|\*(?!\/)){0,256}\*\/\s*){0,3}`;
const IMPORT_SPECIFIER = new RegExp(
  String.raw`(?:\bfrom|\bimport|\brequire(?:\s*\.\s*resolve)?\s*\()${COMMENT_GAP}(?:\(${COMMENT_GAP})?(?:"([^"]+)"|'([^']+)')`,
  "g",
);
// A `//` line, a `/*` line whose comment stays open, or a JSDoc `*` line holding an import or
// export declaration. Any other `*` line may be code: `* as z from`, or a generator method named
// `import`, whose name is followed by `(` or `<`.
const COMMENT_LINE = new RegExp(
  String.raw`^\s*(?:\/\/|\/\*(?!.*\*\/)|\*\s+(?:import|export)\b${COMMENT_GAP}[{*"'\w])`,
);
const REQUIRE_RESOLVE = /^require\s*\./;
const JSDOC_LINE = /^\s*\*\s/;
// What follows a call's only argument or the first of two. Anything else, such as `+`, means the
// quoted text is part of a computed path.
const ARGUMENT_END = new RegExp(String.raw`${COMMENT_GAP}[),]`, "y");
const QUOTED_LINE_START = /^\s*["']/;
const DANGLING_IMPORT = /^\s*(?:import|(?:import|export)\b[^;]*\bfrom|\}\s*from)\s*$/;
const DIRECTORY_REQUEST = /(?:^|\/)\.{0,2}$/;
// Node's lookup order for a relative `require`, with the sources that compile to `.js` before it: a
// diff that converts `a.js` to `a.ts`, or `a.ts` to `a.tsx`, also lists the deleted file.
// An unchanged `.js` that shadows a changed `.json` is not in the diff, so it is missed.
const REQUIRE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".json", ".node"];
const REQUIRE_SUFFIXES = [
  "",
  ...REQUIRE_EXTENSIONS,
  ...REQUIRE_EXTENSIONS.map((extension) => `/index${extension}`),
];

// A `/` after one of these starts a regular expression; after a name, a number or a closing
// bracket it divides.
const BEFORE_REGEX = /[(,=:[!&|?{};+\-*%<>~^]/;

interface ResolveCall {
  readonly line: number;
  readonly column: number;
  readonly target: string;
}

type LexicalMode =
  | "code"
  | "lineComment"
  | "blockComment"
  | "template"
  | "regex"
  | "regexClass"
  | '"'
  | "'";

// The targets of the calls (in reading order) that one hunk shows to be code. A hunk may begin
// inside a comment or template literal opened above it, and no token rule is exact without a
// parser. The calls before a `*/` with no opening are not trusted, and none is when the hunk ends
// outside code.
function targetsCalledInCode(
  lines: ReadonlyArray<string>,
  start: number,
  end: number,
  calls: ReadonlyArray<ResolveCall>,
): ReadonlyArray<string> {
  const targets: Array<string> = [];
  let mode: LexicalMode = "code";
  let previous = "";
  // Brace depth of each `${` expression that is open around the current position.
  const expressions: Array<number> = [];
  let next = 0;
  for (let index = start; index < end; index++) {
    const text = lines[index]!;
    for (let column = 0; column < text.length; column++) {
      for (
        let call = calls[next];
        call !== undefined && call.line === index && call.column <= column;
        call = calls[++next]
      ) {
        if (mode === "code") targets.push(call.target);
      }
      const char = text[column]!;
      const after = text[column + 1];
      if (mode === "lineComment") {
        continue;
      } else if (mode === "blockComment") {
        if (char === "*" && after === "/") {
          mode = "code";
          column++;
        }
      } else if (mode === "regex" || mode === "regexClass") {
        if (char === "\\") column++;
        else if (char === "[") mode = "regexClass";
        else if (char === "]") mode = "regex";
        else if (char === "/" && mode === "regex") mode = "code";
      } else if (mode !== "code") {
        if (char === "\\") column++;
        else if (mode === "template" && char === "$" && after === "{") {
          expressions.push(0);
          mode = "code";
          previous = "{";
          column++;
        } else if (char === (mode === "template" ? "`" : mode)) mode = "code";
      } else if (char === "/" && after === "/") {
        mode = "lineComment";
      } else if (char === "/" && after === "*") {
        mode = "blockComment";
        column++;
      } else if (char === "*" && after === "/") {
        // The hunk began inside this comment, so what was read as code before here was not.
        targets.length = 0;
        expressions.length = 0;
        column++;
      } else if (char === "/" && (previous === "" || BEFORE_REGEX.test(previous))) {
        mode = "regex";
      } else if (char === '"' || char === "'") {
        mode = char;
      } else if (char === "`") {
        mode = "template";
      } else if (expressions.length > 0 && char === "}" && expressions.at(-1) === 0) {
        expressions.pop();
        mode = "template";
      } else if (expressions.length > 0 && (char === "{" || char === "}")) {
        expressions[expressions.length - 1]! += char === "{" ? 1 : -1;
      }
      if (mode !== "lineComment" && mode !== "blockComment" && char !== " " && char !== "\t") {
        previous = char;
      }
    }
    // A line comment, a quoted string and a regular expression end with their line.
    if (mode !== "blockComment" && mode !== "template") mode = "code";
  }
  return mode === "code" && expressions.length === 0 ? targets : [];
}

function importedPaths(
  path: string,
  files: ReadonlyArray<OrderableDiffFile>,
  exactPaths: ReadonlySet<string>,
  byModulePath: ReadonlyMap<string, string>,
  byModuleName: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const imported = new Set<string>();
  const scan = (line: string, onResolveCall: (column: number, target: string) => void) => {
    if (!line.includes('"') && !line.includes("'")) return;
    // Every IMPORT_SPECIFIER alternative needs one of these, so most JSX and string lines stop here.
    if (!line.includes("from") && !line.includes("import") && !line.includes("require")) return;
    if (COMMENT_LINE.test(line)) return;
    let isJsdocLine: boolean | undefined;
    for (const match of line.matchAll(IMPORT_SPECIFIER)) {
      // Bundler queries such as `?worker` or `?url` name the same file.
      const request = (match[1] ?? match[2] ?? "").replace(/\?.*$/, "");
      const isRelative = request.startsWith(".");
      const isResolve = REQUIRE_RESOLVE.test(match[0]);
      if (isResolve) {
        // A package name is not followed, and neither is a computed path or a line of a block
        // comment whose opening may lie before the hunk.
        ARGUMENT_END.lastIndex = match.index + match[0].length;
        if (!isRelative || !ARGUMENT_END.test(line)) continue;
        if ((isJsdocLine ??= JSDOC_LINE.test(line))) continue;
      }
      const isRelativeRequire = isRelative && match[0].startsWith("require");
      // CommonJS treats # as part of the filename, unlike relative ES module URLs.
      const specifier = isRelative && !isRelativeRequire ? request.replace(/#.*$/, "") : request;
      const resolvedPath = isRelative ? resolveRelative(path, specifier) : specifier;
      if (specifier === "" || resolvedPath === null) continue;
      // `.` or `..` that lands on the repository root can only mean its index file, and a directory
      // such as `.` or `./config/` never means `config.js` beside it.
      const isDirectory = resolvedPath === "" || (isRelative && DIRECTORY_REQUEST.test(specifier));
      const indexPath = resolvedPath === "" ? "index" : `${resolvedPath}/index`;
      const modulePath = isDirectory ? indexPath : resolvedPath;
      // Node never loads a directory's extensionless `index`.
      const suffixes = isDirectory ? REQUIRE_EXTENSIONS : REQUIRE_SUFFIXES;
      const required = isRelativeRequire
        ? suffixes
            .map((suffix) => modulePath + suffix)
            .find((candidate) => exactPaths.has(candidate))
        : undefined;
      const resolved = stripModuleExtension(resolvedPath);
      const target =
        required ??
        (isDirectory
          ? byModulePath.get(indexPath)
          : ((exactPaths.has(resolvedPath) ? resolvedPath : undefined) ??
            byModulePath.get(resolved) ??
            byModulePath.get(`${resolved}/index`) ??
            (isRelative ? undefined : byModuleName.get(moduleName(resolved)))));
      if (target === undefined || target === path) continue;
      if (isResolve) onResolveCall(match.index, target);
      else imported.add(target);
    }
  };
  // A path on the line after `import`, `from` or `} from` belongs to it, unless a new hunk starts
  // there and the previous line is unrelated code.
  const scanSide = (
    file: OrderableDiffFile,
    lines: ReadonlyArray<string>,
    hunkStart: "additionLineIndex" | "deletionLineIndex",
  ) => {
    const calls: Array<ResolveCall> = [];
    lines.forEach((line, index) => {
      const continuesImport =
        index > 0 &&
        QUOTED_LINE_START.test(line) &&
        DANGLING_IMPORT.test(lines[index - 1]!) &&
        !file.hunks?.some((hunk) => hunk[hunkStart] === index);
      const scanned = continuesImport ? `import ${line.trimStart()}` : line;
      scan(scanned, (column, target) => {
        calls.push({ line: index, column: column + line.length - scanned.length, target });
      });
    });
    // Example code in a comment, a string or a template literal would invent a dependency, so a
    // `require.resolve` call is followed only where its hunk shows it to be code. Only a hunk
    // holding such a call to another changed file is read for that.
    if (calls.length === 0) return;
    const hunkStarts = (file.hunks ?? [])
      .map((hunk) => hunk[hunkStart])
      .filter((start) => start > 0)
      .sort((left, right) => left - right);
    let from = 0;
    let start = 0;
    for (const end of [...hunkStarts, lines.length]) {
      let to = from;
      while (to < calls.length && calls[to]!.line < end) to++;
      if (to > from) {
        for (const target of targetsCalledInCode(lines, start, end, calls.slice(from, to))) {
          imported.add(target);
        }
      }
      from = to;
      start = end;
    }
  };
  for (const file of files) {
    scanSide(file, file.additionLines, "additionLineIndex");
    scanSide(file, file.deletionLines, "deletionLineIndex");
  }
  return imported;
}

function pushMinHeap(heap: Array<number>, value: number): void {
  heap.push(value);
  let child = heap.length - 1;
  while (child > 0) {
    const parent = (child - 1) >> 1;
    const parentValue = heap[parent]!;
    if (parentValue <= value) break;
    heap[child] = parentValue;
    child = parent;
  }
  heap[child] = value;
}

function popMinHeap(heap: Array<number>): number {
  const root = heap[0]!;
  const last = heap.pop()!;
  if (heap.length === 0) return root;
  let parent = 0;
  const half = heap.length >> 1;
  while (parent < half) {
    let child = (parent << 1) + 1;
    let childValue = heap[child]!;
    const right = child + 1;
    if (right < heap.length && heap[right]! < childValue) {
      child = right;
      childValue = heap[right]!;
    }
    if (last <= childValue) break;
    heap[parent] = childValue;
    parent = child;
  }
  heap[parent] = last;
  return root;
}

function orderByImports(
  paths: ReadonlyArray<string>,
  imports: ReadonlyMap<string, ReadonlySet<string>>,
): Array<string> {
  const sorted = [...paths].sort((left, right) => left.localeCompare(right));
  const count = sorted.length;
  const indexByPath = new Map<string, number>();
  for (let index = 0; index < count; index++) {
    indexByPath.set(sorted[index]!, index);
  }

  const inDegree = new Int32Array(count);
  const emitted = new Uint8Array(count);
  const dependents: Array<Array<number>> = Array.from({ length: count }, () => []);
  for (let index = 0; index < count; index++) {
    const dependencies = imports.get(sorted[index]!);
    if (dependencies === undefined) continue;
    for (const dependency of dependencies) {
      const dependencyIndex = indexByPath.get(dependency);
      if (dependencyIndex === undefined) continue;
      inDegree[index] = inDegree[index]! + 1;
      dependents[dependencyIndex]!.push(index);
    }
  }

  const ready: Array<number> = [];
  for (let index = 0; index < count; index++) {
    if (inDegree[index] === 0) ready.push(index);
  }

  const ordered: Array<string> = [];
  let nextRemaining = 0;
  for (let step = 0; step < count; step++) {
    let nextIndex: number;
    if (ready.length > 0) {
      nextIndex = popMinHeap(ready);
    } else {
      while (emitted[nextRemaining] === 1) nextRemaining++;
      nextIndex = nextRemaining++;
    }
    emitted[nextIndex] = 1;
    ordered.push(sorted[nextIndex]!);

    for (const dependent of dependents[nextIndex]!) {
      if (emitted[dependent] === 1) continue;
      const remainingDependencies = inDegree[dependent]! - 1;
      inDegree[dependent] = remainingDependencies;
      if (remainingDependencies === 0) pushMinHeap(ready, dependent);
    }
  }
  return ordered;
}

// `a.logic.test.ts` covers `a.logic.ts` while `a.browser.test.ts` covers `a.ts`, so the longest
// dotted prefix that names a source file wins, and a source beside the test wins over a same-named
// one in another folder.
function testedSourcePosition(
  path: string,
  sourcePositions: ReadonlyMap<string, number>,
  pathPositions: ReadonlyMap<string, number>,
): number {
  const directory = path.slice(0, path.lastIndexOf("/") + 1);
  const name = (path.split("/").at(-1) ?? "")
    .replace(/\.(?:test|spec)\..*$/, "")
    .replace(AFFIXED_TEST_NAME, "$1");
  return (
    longestPrefixPosition(name, (prefix) => pathPositions.get(directory + prefix)) ??
    longestPrefixPosition(name, (prefix) => sourcePositions.get(prefix)) ??
    Number.MAX_SAFE_INTEGER
  );
}

function longestPrefixPosition(
  name: string,
  positionOf: (prefix: string) => number | undefined,
): number | undefined {
  for (let prefix = name; ;) {
    const position = positionOf(prefix);
    if (position !== undefined) return position;
    const dot = prefix.lastIndexOf(".");
    if (dot <= 0) return undefined;
    prefix = prefix.slice(0, dot);
  }
}

function orderByImportsAndTier<F extends OrderableDiffFile>(
  files: ReadonlyArray<F>,
  pathOf: (file: F) => string,
): ReadonlyArray<F> {
  // A type change (file to symlink) is a delete and an add under one path; keep both.
  const byPath = new Map<string, F[]>();
  for (const file of files) {
    const path = pathOf(file);
    byPath.set(path, [...(byPath.get(path) ?? []), file]);
  }
  const tiers = new Map<string, DiffFileTier>();
  for (const path of byPath.keys()) tiers.set(path, diffFileTier(path));

  const sourcePaths = [...byPath.keys()].filter((path) => tiers.get(path) === "source");
  const exactPaths = new Set(sourcePaths);
  const byModulePath = new Map<string, string>();
  const ambiguousModuleNames = new Set<string>();
  const byModuleName = new Map<string, string>();
  for (const path of sourcePaths) {
    byModulePath.set(stripModuleExtension(path), path);
    const name = moduleName(path);
    if (byModuleName.has(name)) ambiguousModuleNames.add(name);
    byModuleName.set(name, path);
  }
  for (const name of ambiguousModuleNames) byModuleName.delete(name);

  // `./z` and `@pkg/z` also name `z.d.ts` when the diff holds no real `z` module.
  const declarationsByName = new Map<string, string | null>();
  for (const path of sourcePaths) {
    const typed = /^(.+)\.d\.[cm]?ts$/.exec(path)?.[1];
    if (typed === undefined) continue;
    if (!byModulePath.has(typed)) byModulePath.set(typed, path);
    const name = moduleName(typed);
    if (byModuleName.has(name) || ambiguousModuleNames.has(name)) continue;
    declarationsByName.set(name, declarationsByName.has(name) ? null : path);
  }
  for (const [name, path] of declarationsByName) {
    if (path !== null) byModuleName.set(name, path);
  }

  const imports = new Map<string, ReadonlySet<string>>();
  for (const path of sourcePaths) {
    imports.set(
      path,
      importedPaths(path, byPath.get(path)!, exactPaths, byModulePath, byModuleName),
    );
  }
  const orderedSource = orderByImports(sourcePaths, imports);

  const sourcePositions = new Map<string, number>();
  const pathPositions = new Map<string, number>();
  orderedSource.forEach((path, index) => {
    const base = baseName(path);
    if (!sourcePositions.has(base)) sourcePositions.set(base, index);
    pathPositions.set(stripExtension(path), index);
  });
  const orderedTests = [...byPath.keys()]
    .filter((path) => tiers.get(path) === "test")
    .map((path) => ({ path, position: testedSourcePosition(path, sourcePositions, pathPositions) }))
    .sort((left, right) => left.position - right.position || left.path.localeCompare(right.path))
    .map(({ path }) => path);

  const orderedGenerated = [...byPath.keys()]
    .filter((path) => tiers.get(path) === "generated")
    .sort((left, right) => left.localeCompare(right));

  return [...orderedSource, ...orderedTests, ...orderedGenerated].flatMap((path) =>
    byPath.get(path)!,
  );
}

/** Where each file, and each directory (with a trailing slash), first appears in `paths`. */
export function diffFileTreePositions(paths: ReadonlyArray<string>): ReadonlyMap<string, number> {
  const positions = new Map<string, number>();
  paths.forEach((path, index) => {
    positions.set(path, index);
    let directory = "";
    for (const segment of path.split("/").slice(0, -1)) {
      directory += `${segment}/`;
      if (!positions.has(directory)) positions.set(directory, index);
    }
  });
  return positions;
}

function orderLikeTree<F>(files: ReadonlyArray<F>, pathOf: (file: F) => string): ReadonlyArray<F> {
  const paths = files.map(pathOf);
  const positions = diffFileTreePositions(paths);
  const keys = paths.map((path) => {
    const key: number[] = [];
    let directory = "";
    for (const segment of path.split("/").slice(0, -1)) {
      directory += `${segment}/`;
      key.push(positions.get(directory)!);
    }
    key.push(positions.get(path)!);
    return key;
  });
  return files
    .map((file, index) => ({ file, key: keys[index]! }))
    .sort((left, right) => {
      const length = Math.min(left.key.length, right.key.length);
      for (let index = 0; index < length; index++) {
        const difference = left.key[index]! - right.key[index]!;
        if (difference !== 0) return difference;
      }
      return left.key.length - right.key.length;
    })
    .map(({ file }) => file);
}

/**
 * Review order shared by every client: dependencies before dependents, tests after their source,
 * generated files last, then regrouped so each directory stays contiguous and a file tree built
 * from `diffFileTreePositions` lists files in the same order.
 */
export function orderDiffFilesForReview<F extends OrderableDiffFile>(
  files: ReadonlyArray<F>,
  pathOf: (file: F) => string,
): ReadonlyArray<F> {
  return orderLikeTree(orderByImportsAndTier(files, pathOf), pathOf);
}
