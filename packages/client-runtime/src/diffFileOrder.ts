import jsTokens from "js-tokens";

import { classifyChangedFile } from "@t3tools/shared/changedFileKind";

interface OrderableDiffFile {
  readonly hunks?: ReadonlyArray<{
    readonly collapsedBefore?: number;
    readonly hunkContext?: string;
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

// A hunk can start inside JSDoc. Keep namespace imports and generator methods named import or export.
const JSDOC_DECLARATION = /^[ \t]*\*[ \t]+(?:import|export)\b[ \t]*[{*"'\w]/gm;
const MODULE_CANDIDATE = /\b(?:(?:import|from)\s*(?=["'/])|(?:import|require)\s*(?=[(/]))/g;

// Git can omit the beginning of a template literal.
const TEMPLATE_END = /^(?:[^`=({]*\n)?[ \t]*(?:\w*`[ \t]*;|`[ \t]*\r?\n)/;

function skipTemplateTail(hunk: string) {
  const tick = hunk.indexOf("`");
  if (tick < 0 || !TEMPLATE_END.test(hunk) || hunk.slice(0, tick).search(MODULE_CANDIDATE) >= 0) {
    return hunk;
  }
  const [template] = jsTokens(hunk.slice(tick));
  return template?.type === "NoSubstitutionTemplate" && !template.closed
    ? hunk.slice(tick + 1)
    : hunk;
}

function isTrivia(type: string) {
  return type === "WhiteSpace" || type === "LineTerminatorSequence" || type.endsWith("Comment");
}

// A single name followed by "}" could also end a block. Git sometimes keeps
// the opening import in the hunk heading. Otherwise look for list syntax.
function startsInBindingList(source: string, heading: string) {
  let listed = /^(?:import|export)\b\s*(?:type\s*)?(?:[\w$]+\s*,\s*)?\{[^}]*$/.test(heading);
  let sawName = false;
  for (const { value, type } of jsTokens(source)) {
    if (isTrivia(type)) continue;
    if (value === "}") return listed || (!sawName && !heading.endsWith("{"));
    if (value === "," || value === "as" || (!sawName && value === "type")) {
      listed = true;
      sawName = false;
    } else if (!sawName && (type === "IdentifierName" || type === "StringLiteral")) {
      sawName = true;
    } else {
      break;
    }
  }
  return false;
}

function maskTypeParameter(head: string) {
  let sawName = false;
  let constraint = false;
  for (const { type, value } of jsTokens(head.slice(1))) {
    if (isTrivia(type)) continue;
    if (!sawName) {
      if (type !== "IdentifierName") break;
      sawName = value !== "const";
      continue;
    }
    if (value === "extends") {
      constraint = true;
      continue;
    }
    const generic = constraint ? value !== "=" && value !== "/" : value === "," || value === "=";
    return generic ? " " + head.slice(1) : head;
  }
  return head;
}

// A TSX generic looks like an unclosed JSX tag, but JSX can have a boolean
// "extends" prop. A closing tag before the arrow rules out a generic. Git may omit both.
function maskGenericArrows(source: string, end: number) {
  const prefix = source.slice(0, end);
  if (!prefix.includes("<")) return source;
  const boundary = /=>|<\/(?![*/])/g;
  let next = boundary.exec(source);
  const masked = prefix.replace(/<[^<>]+(?=<|=>|>\s*[(/]|$)/g, (head, start) => {
    while (next && next.index < start) next = boundary.exec(source);
    return next && next[0] !== "=>" ? head : maskTypeParameter(head);
  });
  return masked + source.slice(end);
}

// Only a default binding, namespace or named list can introduce a module's `from` clause.
function nextModuleClause(clause: string, value: string, identifier: boolean) {
  if (clause === "{") return value === "}" ? "binding" : "{";
  if (identifier && (value === "import" || value === "export")) return value;
  if (!clause) return "";
  if (clause === "binding") return value === "," ? "," : "";
  if (clause === "*") return value === "as" ? "as" : "";
  if (value === "{" || value === "*" || value === "type") return value;
  return clause !== "export" && identifier ? "binding" : "";
}

function* moduleSpecifiers(hunk: string, path: string, heading: string | undefined) {
  // Most hunks have no imports, and in large ones they usually end near the top.
  if (!hunk.includes("from") && !hunk.includes("import") && !hunk.includes("require")) return;
  const text = heading !== undefined ? skipTemplateTail(hunk) : hunk;
  const source = text.replace(JSDOC_DECLARATION, "//$&");
  let lastCandidate = -1;
  for (const match of source.matchAll(MODULE_CANDIDATE)) lastCandidate = match.index;
  if (lastCandidate < 0) return;

  const jsx = /\.[jt]sx$/.test(path);
  const code = path.endsWith(".tsx") ? maskGenericArrows(source, lastCandidate) : source;
  let offset = 0;
  let member = false;
  let keyword = "";
  let inCall = false;
  let atBoundary = heading !== undefined;
  let clause =
    heading !== undefined && source.includes("from") && startsInBindingList(source, heading)
      ? "{"
      : "";
  for (const token of jsTokens(code, { jsx })) {
    if (offset > lastCandidate && !keyword) break;
    offset += token.value.length;
    if (isTrivia(token.type)) {
      // Without a visible binding, a line break can start a separate string statement.
      if (keyword === "leadingFrom" && /[\r\n\u2028\u2029]/.test(token.value)) keyword = "";
      continue;
    }

    const { value } = token;
    if (!inCall && value === "(" && (keyword === "require" || keyword === "import")) {
      inCall = true;
      clause = "";
      continue;
    }
    if (
      keyword &&
      (inCall || keyword !== "require") &&
      token.type === "StringLiteral" &&
      token.closed
    ) {
      yield {
        path: source.slice(offset - value.length + 1, offset - 1),
        isRequire: keyword === "require",
      };
    }
    const identifier = !member && token.type === "IdentifierName";
    const from = value === "from" && (clause === "binding" || clause === "*" || clause === "type");
    keyword = identifier && (from || value === "import" || value === "require") ? value : "";
    if (atBoundary && !from && identifier && value === "from") keyword = "leadingFrom";
    atBoundary = heading !== undefined && value === "}";
    clause = nextModuleClause(clause, value, identifier);
    member = value === "." || value === "?.";
    inCall = false;
  }
}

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

function importedPaths(
  path: string,
  files: ReadonlyArray<OrderableDiffFile>,
  exactPaths: ReadonlySet<string>,
  byModulePath: ReadonlyMap<string, string>,
  byModuleName: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const imported = new Set<string>();
  const scan = (hunk: string, heading: string | undefined) => {
    for (const spec of moduleSpecifiers(hunk, path, heading)) {
      // Bundler queries such as `?worker` or `?url` name the same file.
      const request = spec.path.replace(/\?.*$/, "");
      const isRelative = request.startsWith(".");
      const isRelativeRequire = isRelative && spec.isRequire;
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
      if (target !== undefined && target !== path) imported.add(target);
    }
  };
  // A new hunk can put a quoted line next to an unrelated import or require call.
  const scanSide = (
    file: OrderableDiffFile,
    lines: ReadonlyArray<string>,
    hunkStart: "additionLineIndex" | "deletionLineIndex",
  ) => {
    let start = 0;
    let heading: string | undefined;
    for (const hunk of [...(file.hunks ?? []), undefined]) {
      const end = hunk?.[hunkStart] ?? lines.length;
      if (end > start) {
        const separator = lines[start]?.endsWith("\n") ? "" : "\n";
        scan(lines.slice(start, end).join(separator), heading);
      }
      start = end;
      heading = (hunk?.collapsedBefore ?? 0) > 0 ? (hunk?.hunkContext ?? "") : undefined;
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
