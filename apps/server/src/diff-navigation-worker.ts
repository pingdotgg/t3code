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

function project(workspace: Workspace) {
  const { cwd, files } = workspace;
  const allowed = new Set(files);
  const changed = new Set(workspace.changed);
  const relative = (file: string) => slash(NodePath.relative(cwd, file));
  const absolute = (file: string) => NodePath.join(cwd, file);
  function readable(file: string) {
    const name = relative(file);
    if (
      !allowed.has(name) &&
      !(NodePath.dirname(file) === libDir && /^lib.*\.d\.ts$/.test(NodePath.basename(file))) &&
      !(/^node_modules\//.test(name) && /(?:\.d\.[cm]?ts|\/package\.json)$/.test(name))
    )
      return false;
    try {
      return NodeFS.realpathSync(file) === file && NodeFS.statSync(file).size <= 1024 * 1024;
    } catch {
      return false;
    }
  }
  function read(file: string) {
    if (!readable(file)) return undefined;
    return ts.sys.readFile(file);
  }
  const services = new Map<string, ts.LanguageService>();
  function language(path: string) {
    const file = absolute(path);
    const config = ts.findConfigFile(NodePath.dirname(file), readable);
    const root = config ? NodePath.dirname(config) : cwd;
    const cached = services.get(root);
    if (cached) return cached;
    const raw = config ? ts.readConfigFile(config, read).config : undefined;
    const parsed = ts.parseJsonConfigFileContent(
      raw ?? {},
      {
        useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
        readFile: read,
        fileExists: readable,
        readDirectory: (dir) =>
          files
            .filter((f) => supported.test(f))
            .map(absolute)
            .filter((f) => f.startsWith(dir + NodePath.sep)),
      },
      root,
      { allowJs: true, noEmit: true },
      config,
    );
    const names = new Set(parsed.fileNames);
    for (const name of files)
      if (supported.test(name) && absolute(name).startsWith(root + NodePath.sep))
        names.add(absolute(name));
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
  const texts = new Map<string, { stamp: number; text: string }>();
  let cachedChars = 0;
  function searchText(path: string) {
    const file = absolute(path);
    if (!readable(file)) return undefined;
    const stamp = ts.sys.getModifiedTime?.(file)?.getTime();
    const cached = texts.get(path);
    if (cached && stamp === cached.stamp) return cached.text;
    const text = ts.sys.readFile(file);
    if (!text || text.includes("\0")) return undefined;
    if (cached) {
      texts.delete(path);
      cachedChars -= cached.text.length;
    }
    if (stamp !== undefined && cachedChars + text.length <= 16_000_000) {
      texts.set(path, { stamp, text });
      cachedChars += text.length;
    }
    return text;
  }
  function search(
    input: Pick<typeof SearchRequest.Type, "query" | "changed">,
    mode: "text" | "identifier" | "supplemental" = "text",
  ) {
    const exact = mode !== "text";
    const query = exact ? input.query : input.query.toLowerCase();
    const rows: CodeLocation[] = [];
    for (const path of files) {
      if ((input.changed && !changed.has(path)) || !searchable.test(path)) continue;
      const text = searchText(path);
      if (!text || !(exact ? text : text.toLowerCase()).includes(query)) continue;
      const commentsOnly = mode === "supplemental" && supported.test(path);
      const scanner = commentsOnly
        ? ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text)
        : null;
      let offset = 0;
      for (const [index, line] of text.split("\n").entries()) {
        const start = offset;
        offset += line.length + 1;
        const lower = exact ? line : line.toLowerCase();
        for (
          let col = lower.indexOf(query);
          col >= 0;
          col = lower.indexOf(query, col + query.length)
        ) {
          if (
            exact &&
            (/[\p{L}\d_$]/u.test(line[col - 1] ?? "") ||
              /[\p{L}\d_$]/u.test(line[col + query.length] ?? ""))
          )
            continue;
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
          if (!exact) break;
        }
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
