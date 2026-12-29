// oxlint-disable effecttsgo/node-builtin-import -- TypeScript's synchronous compiler host runs entirely inside this Node worker.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import ts from "typescript";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import type {
  CodeLocation,
  Inspection,
  InspectRequest,
  SearchRequest,
} from "@t3tools/contracts/pipelineReadingPath";
import type { NavigationMessage } from "./pipeline/readingPath/navigation.ts";

type Workspace = NonNullable<NavigationMessage["workspace"]>;
const workspaces = new Map<string, Workspace>();
const supported = /\.[cm]?[jt]sx?$/i;
const searchable =
  /\.(?:[cm]?[jt]sx?|jsonc?|py|go|rs|java|kt|swift|wxml|wxss|html?|css|s[ac]ss|vue|svelte|rb|php|sql|mdx?|markdown|rst|adoc|txt|ya?ml|toml|sh|c|cpp|h|cs|xml|graphql|proto)$/i;
const slash = (path: string) => path.split(NodePath.sep).join("/");
const libDir = NodePath.dirname(ts.getDefaultLibFilePath({}));
function nodeAt(node: ts.Node, position: number): ts.Node {
  const child = node.forEachChild((entry) =>
    entry.pos <= position && position < entry.end ? entry : undefined,
  );
  return child ? nodeAt(child, position) : node;
}

function describeSymbol(identifier: ts.Node, checker: ts.TypeChecker) {
  const node = identifier.parent;
  if (!node || !ts.isIdentifier(identifier)) return {};
  const name = identifier.text;
  const callable = ts.isVariableDeclaration(node) && node.initializer ? node.initializer : node;
  if (
    ts.isFunctionDeclaration(callable) ||
    ts.isMethodDeclaration(callable) ||
    ts.isMethodSignature(callable) ||
    ts.isArrowFunction(callable) ||
    ts.isFunctionExpression(callable)
  ) {
    const symbolKind =
      ts.isMethodDeclaration(callable) || ts.isMethodSignature(callable) ? "Method" : "Function";
    const types = callable.parameters.map((param) => {
      const type = param.type?.getText() ?? checker.typeToString(checker.getTypeAtLocation(param));
      return type.replace(/\s+/g, " ").slice(0, 60);
    });
    return {
      symbolKind,
      titleSignature: symbolKind + " " + name + "(" + types.join(", ").slice(0, 140) + ")",
    };
  }
  const symbolKind = ts.isClassDeclaration(node)
    ? "Class"
    : ts.isInterfaceDeclaration(node)
      ? "Interface"
      : ts.isTypeAliasDeclaration(node)
        ? "Type"
        : ts.isEnumDeclaration(node)
          ? "Enum"
          : ts.isVariableDeclaration(node) && node.parent.flags & ts.NodeFlags.Const
            ? "Const"
            : "Variable";
  return { symbolKind, titleSignature: symbolKind + " " + name };
}

function usageKind(node: ts.Node, entry: ts.ReferencedSymbolEntry): CodeLocation["kind"] {
  if (entry.isInString) return "read";
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isImportDeclaration(parent) || ts.isImportEqualsDeclaration(parent)) return "import";
    if (ts.isExportDeclaration(parent) || ts.isExportAssignment(parent)) return "export";
    if (ts.isTypeNode(parent)) return "type";
    if (
      (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      parent.expression.end === node.end
    )
      return "call";
    if (ts.isStatement(parent)) break;
  }
  return entry.isWriteAccess ? "write" : "read";
}

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_INDEX_CHARS = 192_000_000;
const GRAM4_BUCKETS = 1 << 19;
const GRAM4_MASK = GRAM4_BUCKETS - 1;
const SATURATED_BUCKET_LIMIT = 2048;
const SATURATED: number[] = [];
const SMALL_WORKSPACE_STAT_LIMIT = 250;
const IDENTIFIER_CHAR = /[\p{L}\d_$]/u;
const NON_ASCII_CASED = /[\u00c0-\u052f\u1e00-\u24ff\uff21-\uff3a]/;
const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/g;

function foldAscii(code: number) {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function gram4Hash(c0: number, c1: number, c2: number, c3: number) {
  let h = Math.imul(((c0 * 37 + c1) * 37 + c2) | 0, 37) + c3;
  h ^= h >>> 16;
  return h & GRAM4_MASK;
}

function escapeRegExp(text: string) {
  return text.replace(REGEXP_SPECIAL, "\\$&");
}

function pushSorted(list: number[], value: number) {
  const len = list.length;
  if (len === 0 || list[len - 1]! < value) {
    list.push(value);
    return;
  }
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const current = list[mid]!;
    if (current === value) return;
    if (current < value) lo = mid + 1;
    else hi = mid - 1;
  }
  list.splice(lo, 0, value);
}

function intersectSorted(a: readonly number[], b: readonly number[]): number[] {
  const result: number[] = [];
  if (a.length === 0 || b.length === 0) return result;
  if (a.length * 8 < b.length) {
    let lo = 0;
    for (let i = 0; i < a.length; i++) {
      const target = a[i]!;
      let hi = b.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const val = b[mid]!;
        if (val === target) {
          result.push(target);
          lo = mid + 1;
          break;
        }
        if (val < target) lo = mid + 1;
        else hi = mid - 1;
      }
      if (lo >= b.length) break;
    }
    return result;
  }
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const va = a[i]!;
    const vb = b[j]!;
    if (va === vb) {
      result.push(va);
      i++;
      j++;
    } else if (va < vb) {
      i++;
    } else {
      j++;
    }
  }
  return result;
}

function project(workspace: Workspace) {
  const { cwd, files } = workspace;
  const allowed = new Set(files);
  const changed = new Set(workspace.changed);
  const relative = (file: string) => slash(NodePath.relative(cwd, file));
  const absolute = (file: string) => NodePath.join(cwd, file);
  const realDirCache = new Map<string, boolean>();
  function isCanonicalDir(dir: string) {
    const cached = realDirCache.get(dir);
    if (cached !== undefined) return cached;
    let ok = false;
    try {
      ok = NodeFS.realpathSync(dir) === dir;
    } catch {
      ok = false;
    }
    realDirCache.set(dir, ok);
    return ok;
  }
  function lstatReadable(file: string): NodeFS.Stats | null {
    try {
      const stat = NodeFS.lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
      return isCanonicalDir(NodePath.dirname(file)) ? stat : null;
    } catch {
      return null;
    }
  }
  function readable(file: string) {
    const name = relative(file);
    if (
      !allowed.has(name) &&
      !(NodePath.dirname(file) === libDir && /^lib.*\.d\.ts$/.test(NodePath.basename(file))) &&
      !(/^node_modules\//.test(name) && /(?:\.d\.[cm]?ts|\/package\.json)$/.test(name))
    )
      return false;
    return lstatReadable(file) !== null;
  }
  function read(file: string) {
    if (!readable(file)) return undefined;
    return ts.sys.readFile(file);
  }
  let supportedAbsolute: string[] | undefined;
  const services = new Map<string, ts.LanguageService>();
  function language(path: string) {
    const file = absolute(path);
    const config = ts.findConfigFile(NodePath.dirname(file), readable);
    const root = config ? NodePath.dirname(config) : cwd;
    const cached = services.get(root);
    if (cached) return cached;
    supportedAbsolute ??= files.filter((f) => supported.test(f)).map(absolute);
    const raw = config ? ts.readConfigFile(config, read).config : undefined;
    const parsed = ts.parseJsonConfigFileContent(
      raw ?? {},
      {
        useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
        readFile: read,
        fileExists: readable,
        readDirectory: (dir) => {
          const prefix = dir + NodePath.sep;
          return supportedAbsolute!.filter((f) => f.startsWith(prefix));
        },
      },
      root,
      { allowJs: true, noEmit: true },
      config,
    );
    const names = new Set(parsed.fileNames);
    const rootPrefix = root + NodePath.sep;
    for (const full of supportedAbsolute) if (full.startsWith(rootPrefix)) names.add(full);
    const host: ts.LanguageServiceHost = {
      getCompilationSettings: () => parsed.options,
      getCurrentDirectory: () => root,
      getDefaultLibFileName: ts.getDefaultLibFilePath,
      getScriptFileNames: () => [...names],
      getScriptVersion: (name) => String(ts.sys.getModifiedTime?.(name)?.getTime() ?? 0),
      getScriptSnapshot: (name) => {
        const text = read(name);
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      readFile: read,
      fileExists: readable,
    };
    const service = ts.createLanguageService(host);
    services.set(root, service);
    if (services.size > 3) {
      const oldest = services.keys().next().value!;
      services.get(oldest)?.dispose();
      services.delete(oldest);
    }
    return service;
  }
  function location(
    path: string,
    line: number,
    column: number,
    text: string,
    usage?: CodeLocation["kind"],
  ): CodeLocation {
    const kind =
      usage ??
      (/\.(?:mdx?|markdown|rst|txt|adoc)$/i.test(path) ||
      /^\s*(?:\/\/|#|\/\*|\*|<!--|--)/.test(text)
        ? "comment"
        : /^\s*(?:import\b|from\b|use\b|.*\brequire\s*\()/.test(text)
          ? "import"
          : /^\s*export\s*[{*]/.test(text)
            ? "export"
            : /^[\p{L}\d_$]+\s*\(/u.test(text.slice(column - 1))
              ? "call"
              : "read");
    const offset = Math.max(0, column - 121);

    return {
      path,
      line,
      column,
      snippet: text.slice(offset, offset + 360).trim(),
      imported: kind === "import" || kind === "export",
      kind,
      inTests: isTestChangedFile(path),
    };
  }

  interface SearchIndex {
    readonly paths: string[];
    readonly absolutes: string[];
    readonly idByPath: Map<string, number>;
    readonly changedIds: number[];
    readonly allIds: number[];
    readonly rawTexts: (string | undefined)[];
    readonly stamps: Float64Array;
    readonly sizes: Float64Array;
    readonly postings: (number[] | undefined)[];
    readonly seenStamp: Uint16Array;
    readonly dirtyIds: Set<number>;
    watcher: NodeFS.FSWatcher | null;
    watchActive: boolean;
    seenGen: number;
    cachedChars: number;
  }

  let searchIndex: SearchIndex | null = null;

  function indexFileGrams(idx: SearchIndex, id: number, text: string, initialBuild: boolean) {
    const source = NON_ASCII_CASED.test(text) ? text.toLowerCase() : text;
    const len = source.length;
    if (len < 4) return;
    let gen = idx.seenGen + 1;
    if (gen >= 65_535) {
      idx.seenStamp.fill(0);
      gen = 1;
    }
    idx.seenGen = gen;
    const seen = idx.seenStamp;
    const postings = idx.postings;
    let c0 = foldAscii(source.charCodeAt(0));
    let c1 = foldAscii(source.charCodeAt(1));
    let c2 = foldAscii(source.charCodeAt(2));
    for (let i = 3; i < len; i++) {
      const c3 = foldAscii(source.charCodeAt(i));
      if (c3 === 10 || c3 === 13) {
        if (i + 3 >= len) break;
        c0 = foldAscii(source.charCodeAt(i + 1));
        c1 = foldAscii(source.charCodeAt(i + 2));
        c2 = foldAscii(source.charCodeAt(i + 3));
        i += 3;
        continue;
      }
      if (c0 !== 10 && c1 !== 10 && c2 !== 10 && c0 !== 13 && c1 !== 13 && c2 !== 13) {
        const key = gram4Hash(c0, c1, c2, c3);
        if (seen[key] !== gen) {
          seen[key] = gen;
          const list = postings[key];
          if (list === SATURATED) {
            // Saturated common 4-gram; skipped during intersection.
          } else if (list === undefined) {
            postings[key] = [id];
          } else if (list.length >= SATURATED_BUCKET_LIMIT) {
            postings[key] = SATURATED;
          } else if (initialBuild) {
            list.push(id);
          } else {
            pushSorted(list, id);
          }
        }
      }
      c0 = c1;
      c1 = c2;
      c2 = c3;
    }
  }

  function loadAndIndexFile(
    idx: SearchIndex,
    id: number,
    initialBuild = false,
    preStat?: NodeFS.Stats | null,
  ) {
    const file = idx.absolutes[id]!;
    const stat = preStat !== undefined ? preStat : lstatReadable(file);
    if (!stat) {
      const prev = idx.rawTexts[id];
      if (prev !== undefined) {
        idx.cachedChars -= prev.length;
        idx.rawTexts[id] = undefined;
      }
      idx.stamps[id] = -1;
      idx.sizes[id] = -1;
      return undefined;
    }
    const unchanged = idx.stamps[id] === stat.mtimeMs && idx.sizes[id] === stat.size;
    if (unchanged) {
      const cached = idx.rawTexts[id];
      if (cached !== undefined) return cached;
    }
    let text: string;
    try {
      text = NodeFS.readFileSync(file, "utf8");
    } catch {
      idx.stamps[id] = -1;
      idx.sizes[id] = -1;
      return undefined;
    }
    if (!text || text.includes("\0")) {
      const prev = idx.rawTexts[id];
      if (prev !== undefined) {
        idx.cachedChars -= prev.length;
        idx.rawTexts[id] = undefined;
      }
      idx.stamps[id] = stat.mtimeMs;
      idx.sizes[id] = stat.size;
      return undefined;
    }
    if (unchanged) return text;
    const prev = idx.rawTexts[id];
    if (prev !== undefined) idx.cachedChars -= prev.length;
    if (idx.cachedChars + text.length <= MAX_INDEX_CHARS) {
      idx.rawTexts[id] = text;
      idx.cachedChars += text.length;
    } else {
      idx.rawTexts[id] = undefined;
    }
    idx.stamps[id] = stat.mtimeMs;
    idx.sizes[id] = stat.size;
    indexFileGrams(idx, id, text, initialBuild);
    return text;
  }

  function ensureSearchIndex(): SearchIndex {
    if (searchIndex) return searchIndex;
    const paths: string[] = [];
    const absolutes: string[] = [];
    const idByPath = new Map<string, number>();
    const changedIds: number[] = [];
    const allIds: number[] = [];
    for (const path of files) {
      if (!searchable.test(path)) continue;
      const id = paths.length;
      paths.push(path);
      absolutes.push(absolute(path));
      idByPath.set(path, id);
      allIds.push(id);
      if (changed.has(path)) changedIds.push(id);
    }
    const idx: SearchIndex = {
      paths,
      absolutes,
      idByPath,
      changedIds,
      allIds,
      rawTexts: new Array<string | undefined>(paths.length),
      stamps: new Float64Array(paths.length).fill(-2),
      sizes: new Float64Array(paths.length).fill(-2),
      postings: new Array<number[] | undefined>(GRAM4_BUCKETS),
      seenStamp: new Uint16Array(GRAM4_BUCKETS),
      dirtyIds: new Set(),
      watcher: null,
      watchActive: false,
      seenGen: 0,
      cachedChars: 0,
    };
    try {
      const watcher = NodeFS.watch(cwd, { recursive: true }, (_event, filename) => {
        if (!filename) {
          idx.watchActive = false;
          return;
        }
        const rel = slash(String(filename));
        const id = idx.idByPath.get(rel);
        if (id !== undefined) idx.dirtyIds.add(id);
      });
      watcher.on("error", () => {
        idx.watchActive = false;
      });
      watcher.unref?.();
      idx.watcher = watcher;
      idx.watchActive = true;
    } catch {
      idx.watchActive = false;
    }
    for (let id = 0; id < paths.length; id++) {
      loadAndIndexFile(idx, id, true);
    }
    searchIndex = idx;
    return idx;
  }

  function refreshBeforeSearch(idx: SearchIndex, changedOnly: boolean) {
    if (changedOnly) {
      for (const id of idx.changedIds) loadAndIndexFile(idx, id);
      idx.dirtyIds.clear();
      return;
    }
    if (idx.paths.length <= SMALL_WORKSPACE_STAT_LIMIT || !idx.watchActive) {
      for (let id = 0; id < idx.paths.length; id++) loadAndIndexFile(idx, id);
      idx.dirtyIds.clear();
      return;
    }
    if (idx.dirtyIds.size > 0) {
      for (const id of idx.dirtyIds) loadAndIndexFile(idx, id);
      idx.dirtyIds.clear();
    }
    if (idx.changedIds.length <= SMALL_WORKSPACE_STAT_LIMIT) {
      for (const id of idx.changedIds) loadAndIndexFile(idx, id);
    }
  }

  function selectCandidates(
    idx: SearchIndex,
    lowerQuery: string,
    changedOnly: boolean,
  ): readonly number[] {
    if (lowerQuery.length < 4) return changedOnly ? idx.changedIds : idx.allIds;
    const lists: (readonly number[])[] = [];
    const seen = new Set<readonly number[]>();
    if (changedOnly) {
      if (idx.changedIds.length === 0) return [];
      lists.push(idx.changedIds);
      seen.add(idx.changedIds);
    }
    const postings = idx.postings;
    let c0 = foldAscii(lowerQuery.charCodeAt(0));
    let c1 = foldAscii(lowerQuery.charCodeAt(1));
    let c2 = foldAscii(lowerQuery.charCodeAt(2));
    for (let i = 3; i < lowerQuery.length; i++) {
      const c3 = foldAscii(lowerQuery.charCodeAt(i));
      const list = postings[gram4Hash(c0, c1, c2, c3)];
      if (list === undefined) return [];
      if (list !== SATURATED) {
        if (list.length === 0) return [];
        if (!seen.has(list)) {
          seen.add(list);
          lists.push(list);
        }
      }
      c0 = c1;
      c1 = c2;
      c2 = c3;
    }
    if (lists.length === 0) return changedOnly ? idx.changedIds : idx.allIds;
    if (lists.length === 1) return lists[0]!;
    lists.sort((a, b) => a.length - b.length);
    let current = lists[0]!;
    for (let i = 1; i < lists.length; i++) {
      current = intersectSorted(current, lists[i]!);
      if (current.length === 0) return [];
    }
    return current;
  }

  function search(
    input: Pick<typeof SearchRequest.Type, "query" | "changed">,
    mode: "text" | "identifier" | "supplemental" = "text",
  ) {
    if (!input.query || input.query.includes("\n")) return [];
    const exact = mode !== "text";
    const lowerQuery = input.query.toLowerCase();
    const query = exact ? input.query : lowerQuery;
    const useRegex = !exact && !NON_ASCII_CASED.test(input.query);
    const regex = useRegex ? new RegExp(escapeRegExp(input.query), "ig") : null;
    const idx = ensureSearchIndex();
    refreshBeforeSearch(idx, input.changed);
    const candidates = selectCandidates(idx, lowerQuery, input.changed);
    const rows: CodeLocation[] = [];
    for (let ci = 0; ci < candidates.length; ci++) {
      const id = candidates[ci]!;
      const path = idx.paths[id]!;
      const text = loadAndIndexFile(idx, id);
      if (!text) continue;
      const commentsOnly = mode === "supplemental" && supported.test(path);
      const scanner = commentsOnly
        ? ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text)
        : null;
      if (regex) {
        regex.lastIndex = 0;
        let match = regex.exec(text);
        if (!match) continue;
        let lineNo = 1;
        let countedUntil = 0;
        while (match) {
          const pos = match.index;
          const lineStart = pos === 0 ? 0 : text.lastIndexOf("\n", pos - 1) + 1;
          while (countedUntil < lineStart) {
            const nl = text.indexOf("\n", countedUntil);
            if (nl < 0 || nl >= lineStart) break;
            lineNo++;
            countedUntil = nl + 1;
          }
          const rawEnd = text.indexOf("\n", pos);
          const lineEnd = rawEnd < 0 ? text.length : rawEnd;
          const line = text.slice(lineStart, lineEnd);
          const col = pos - lineStart;
          rows.push(location(path, lineNo, col + 1, line));
          if (rows.length === 300) return rows;
          if (lineEnd >= text.length) break;
          regex.lastIndex = lineEnd + 1;
          match = regex.exec(text);
        }
        continue;
      }
      const haystack = exact ? text : text.toLowerCase();
      let pos = haystack.indexOf(query);
      if (pos < 0) continue;
      if (!exact && haystack.length !== text.length) {
        let offset = 0;
        for (const [index, line] of text.split("\n").entries()) {
          const start = offset;
          offset += line.length + 1;
          const lower = line.toLowerCase();
          for (
            let col = lower.indexOf(query);
            col >= 0;
            col = lower.indexOf(query, col + query.length)
          ) {
            if (scanner) {
              while (scanner.getTextPos() <= start + col) scanner.scan();
              const token = scanner.getToken();
              if (
                token !== ts.SyntaxKind.SingleLineCommentTrivia &&
                token !== ts.SyntaxKind.MultiLineCommentTrivia
              )
                continue;
            }
            rows.push(location(path, index + 1, col + 1, line, scanner ? "comment" : undefined));
            if (rows.length === 300) return rows;
            break;
          }
        }
        continue;
      }
      let lineNo = 1;
      let countedUntil = 0;
      while (pos >= 0) {
        const lineStart = pos === 0 ? 0 : text.lastIndexOf("\n", pos - 1) + 1;
        while (countedUntil < lineStart) {
          const nl = text.indexOf("\n", countedUntil);
          if (nl < 0 || nl >= lineStart) break;
          lineNo++;
          countedUntil = nl + 1;
        }
        const rawEnd = text.indexOf("\n", pos);
        const lineEnd = rawEnd < 0 ? text.length : rawEnd;
        const line = text.slice(lineStart, lineEnd);
        const col = pos - lineStart;
        const boundaryBlocked =
          exact &&
          (IDENTIFIER_CHAR.test(line[col - 1] ?? "") ||
            IDENTIFIER_CHAR.test(line[col + query.length] ?? ""));
        let commentBlocked = false;
        if (!boundaryBlocked && scanner) {
          while (scanner.getTextPos() <= pos) scanner.scan();
          const token = scanner.getToken();
          commentBlocked =
            token !== ts.SyntaxKind.SingleLineCommentTrivia &&
            token !== ts.SyntaxKind.MultiLineCommentTrivia;
        }
        if (!boundaryBlocked && !commentBlocked) {
          rows.push(location(path, lineNo, col + 1, line, scanner ? "comment" : undefined));
          if (rows.length === 300) return rows;
          if (!exact) {
            if (lineEnd >= text.length) break;
            pos = haystack.indexOf(query, lineEnd + 1);
            continue;
          }
        }
        pos = haystack.indexOf(query, pos + query.length);
      }
    }
    return rows;
  }
  function inspect(input: typeof InspectRequest.Type): Inspection {
    const { path, line, column, operation } = input;
    const file = absolute(path);
    const text = read(file) ?? "";
    const lines = text.split("\n");
    const source = lines[line - 1] ?? "";
    const name =
      (source.slice(0, column - 1).match(/[\p{L}\d_$]+$/u)?.[0] ?? "") +
      (source.slice(column - 1).match(/^[\p{L}\d_$]+/u)?.[0] ?? "");
    const empty: Inspection = {
      engine: "Index",
      name,
      signature: "",
      documentation: "",
      definition: null,
      references: [],
      vision: [],
    };
    if (!allowed.has(path)) return empty;
    if (!supported.test(path)) {
      if (!name || operation === "vision") return empty;
      const imported = source.match(
        /(?:from\s+|import\s+|use\s+|(?:src|href)\s*=\s*)["']?([.\w:/-]+)/,
      )?.[1];
      const specifier = imported?.replaceAll("::", "/").replace(/^(?:crate|self)\//, "");
      if (operation !== "references" && specifier && specifier.split(/[./]/).includes(name)) {
        const target = specifier.includes("/") ? specifier : specifier.replaceAll(".", "/");
        const sibling = NodePath.posix.join(NodePath.posix.dirname(path), target);
        const module = files.find((candidate) => {
          const stem = candidate.replace(/\.[^./]+$/, "");
          return (
            candidate === sibling ||
            stem === sibling ||
            stem === target ||
            stem.endsWith("/" + target)
          );
        });
        if (module && module !== path)
          return {
            ...empty,
            signature: source.trim(),
            definition: location(module, 1, 1, ""),
          };
      }
      const hits = search({ query: name, changed: false }, "identifier");
      const related = path.replace(/\.[^./]+$/, "");
      const declarations = hits.filter((hit) => {
        if (hit.imported || hit.kind === "comment") return false;
        const token =
          hit.snippet.match(
            /(?:^|\s)(?:def|class|fn|func|type|struct|enum|const|let|var|function)\s+(?:\([^)]*\)\s+)?([\p{L}\d_$]+)/u,
          )?.[1] ??
          hit.snippet.match(/^\s*[."']?([\p{L}\d_$]+)["']?\s*(?:[:={]|\([^)]*\)\s*\{)/u)?.[1];
        return token === name;
      });
      const definition =
        declarations.find((hit) => hit.path.replace(/\.[^./]+$/, "") === related) ??
        declarations[0] ??
        null;
      return {
        ...empty,
        signature: definition?.snippet ?? source.trim(),
        definition,
        ...(definition ? { declarationPath: definition.path } : {}),
        references: hits.filter((hit) => hit !== definition),
      };
    }
    const service = language(path);
    const program = service.getProgram();
    const current = program?.getSourceFile(file);
    if (!current || !lines[line - 1] || column > source.length + 1) return empty;
    const position = current.getPositionOfLineAndCharacter(line - 1, column - 1);
    function locate(
      entry: ts.DocumentSpan,
      reference?: ts.ReferencedSymbolEntry,
    ): CodeLocation | null {
      const path = relative(entry.fileName);
      const doc = program?.getSourceFile(entry.fileName);
      if (!doc || !allowed.has(path)) return null;
      const at = doc.getLineAndCharacterOfPosition(entry.textSpan.start);
      const start = doc.getPositionOfLineAndCharacter(at.line, 0);
      const end = doc.text.indexOf("\n", start);
      return location(
        path,
        at.line + 1,
        at.character + 1,
        doc.text.slice(start, end < 0 ? undefined : end),
        reference ? usageKind(nodeAt(doc, entry.textSpan.start), reference) : undefined,
      );
    }
    function references(at: number, declaration?: ts.DocumentSpan) {
      const rows = new Map<string, CodeLocation>();
      for (const group of service.findReferences(file, at) ?? []) {
        for (const entry of group.references) {
          if (
            entry.fileName === declaration?.fileName &&
            entry.textSpan.start === declaration.textSpan.start
          )
            continue;
          const hit = locate(entry, entry);
          if (!hit || (entry.isDefinition && !hit.imported)) continue;
          rows.set(hit.path + ":" + hit.line + ":" + hit.column, hit);
        }
      }
      if (name && operation !== "vision") {
        for (const hit of search({ query: name, changed: false }, "supplemental"))
          rows.set(hit.path + ":" + hit.line + ":" + hit.column, hit);
      }
      const hits = [...rows.values()];
      if (operation !== "vision")
        hits.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
      return hits;
    }
    const result = { ...empty, engine: "TypeScript" as const };
    if (operation === "vision") {
      const vision: Inspection["vision"][number][] = [];
      function visit(node: ts.Node) {
        if (vision.length >= 35) return;
        if (
          (ts.isFunctionDeclaration(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isClassDeclaration(node) ||
            ts.isInterfaceDeclaration(node) ||
            ts.isTypeAliasDeclaration(node) ||
            (ts.isVariableDeclaration(node) &&
              node.initializer &&
              (ts.isArrowFunction(node.initializer) ||
                ts.isFunctionExpression(node.initializer)))) &&
          node.name &&
          ts.isIdentifier(node.name)
        ) {
          const at = node.name.getStart(current);
          const loc = current!.getLineAndCharacterOfPosition(at);
          vision.push({
            name: node.name.text,
            line: loc.line + 1,
            column: loc.character + 1,
            count: references(at).length,
          });
        }
        ts.forEachChild(node, visit);
      }
      visit(current);
      return { ...result, vision };
    }
    const span = service
      .getDefinitionAtPosition(file, position)
      ?.find((entry) => allowed.has(relative(entry.fileName)));
    const definition = span ? locate(span) : null;
    const doc = span && program?.getSourceFile(span.fileName);
    const info = service.getQuickInfoAtPosition(file, position);
    const declaration =
      definition?.path === path &&
      definition.line === line &&
      column >= definition.column &&
      column < definition.column + name.length;
    return {
      ...result,
      definition,
      ...(definition ? { declarationPath: definition.path } : {}),
      ...(span && doc && program
        ? describeSymbol(nodeAt(doc, span.textSpan.start), program.getTypeChecker())
        : {}),
      signature: ts.displayPartsToString(info?.displayParts).slice(0, 900),
      documentation: ts.displayPartsToString(info?.documentation).slice(0, 600),
      references:
        operation === "references" || (operation === "definition" && declaration)
          ? references(position, span).slice(0, 500)
          : [],
    };
  }
  return {
    inspect,
    search,
    dispose: () => {
      searchIndex?.watcher?.close();
      for (const service of services.values()) service.dispose();
    },
  };
}

const projects = new Map<string, ReturnType<typeof project>>();
NodeWorkerThreads.parentPort?.on("message", ({ id, input, workspace }: NavigationMessage) => {
  try {
    if (workspace) {
      workspaces.set(input.snapshot, workspace);
      if (workspaces.size > 12) workspaces.delete(workspaces.keys().next().value!);
    }
    const current = workspaces.get(input.snapshot);
    if (!current) {
      NodeWorkerThreads.parentPort?.postMessage({ id, missing: true }, []);
      return;
    }
    let cached = projects.get(input.snapshot);
    if (!cached) {
      cached = project(current);
      projects.set(input.snapshot, cached);
      if (projects.size > 2) {
        const oldest = projects.keys().next().value!;
        projects.get(oldest)?.dispose();
        projects.delete(oldest);
      }
    }
    const value = "query" in input ? cached.search(input) : cached.inspect(input);
    NodeWorkerThreads.parentPort?.postMessage({ id, value }, []);
  } catch {
    NodeWorkerThreads.parentPort?.postMessage({ id, value: null }, []);
  }
});
