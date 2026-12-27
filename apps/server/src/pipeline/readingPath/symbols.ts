// oxlint-disable-next-line effecttsgo/node-builtin-import -- module resolution uses POSIX paths from Git on every host.
import * as NodePath from "node:path";
import ts from "typescript";

import { sourceLines } from "./diffBuilder.ts";

const posix = NodePath.posix;
const typescriptPath = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const fallbackPath = /\.(?:go|py|rs|java|cs|cpp|c|swift|kt|rb|php)$/i;

export interface SymbolSpan {
  readonly path: string;
  readonly name: string;
  readonly line: number;
  readonly end: number;
}

export interface SymbolIndex {
  readonly symbols: ReadonlyMap<string, SymbolSpan>;
  readonly calls: ReadonlyMap<string, ReadonlySet<string>>;
}

function modulePath(files: ReadonlySet<string>, from: string, name: string) {
  if (!name.startsWith("./") && !name.startsWith("../")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(from), name));
  const stem = base.replace(/\.[cm]?jsx?$/, "");
  return [
    base,
    stem + ".ts",
    stem + ".tsx",
    stem + ".mts",
    stem + ".cts",
    stem + ".js",
    stem + ".jsx",
    base + "/index.ts",
    base + "/index.tsx",
    base + "/index.js",
  ].find((candidate) => files.has(candidate));
}

export function localImports(available: ReadonlySet<string>, path: string, text: string) {
  if (!typescriptPath.test(path)) return [];
  return ts.preProcessFile(text, true, true).importedFiles.flatMap(({ fileName }) => {
    const resolved = modulePath(available, path, fileName);
    return resolved === undefined ? [] : [resolved];
  });
}

function callable(node: ts.Node, source: ts.SourceFile) {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const decl = node.parent;
    if (
      (ts.isVariableDeclaration(decl) ||
        ts.isPropertyDeclaration(decl) ||
        ts.isPropertyAssignment(decl)) &&
      decl.initializer === node
    )
      return { node: decl, name: decl.name.getText(source) };
    if (ts.isExportAssignment(decl)) return { node: decl, name: "default" };
  }
  if (ts.isConstructorDeclaration(node) && node.body) return { node, name: "constructor" };
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.body
  ) {
    return { node, name: node.name?.getText(source) ?? "default" };
  }
  return undefined;
}

function addCall(calls: Map<string, Set<string>>, caller: string, callee: string) {
  if (caller === callee) return;
  const out = calls.get(caller);
  if (out) out.add(callee);
  else calls.set(caller, new Set([callee]));
}

function scanTypeScript(
  inputs: ReadonlyMap<string, string>,
  symbols: Map<string, SymbolSpan>,
  calls: Map<string, Set<string>>,
) {
  const sources = new Map<string, ts.SourceFile>();
  for (const [path, text] of inputs) {
    if (!typescriptPath.test(path)) continue;
    const name = "/" + path;
    sources.set(name, ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true));
  }
  if (sources.size === 0) return;
  // The checker resolves aliases and methods inside the snapshot, without loading libraries,
  // executing project configuration, or looking at the server's own filesystem.
  const program = ts.createProgram(
    [...sources.keys()],
    {
      noLib: true,
      types: [],
      allowJs: true,
      target: ts.ScriptTarget.Latest,
      module: ts.ModuleKind.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.Preserve,
    },
    {
      getSourceFile: (name) => sources.get(name),
      getDefaultLibFileName: () => "/lib.d.ts",
      writeFile: () => {},
      getCurrentDirectory: () => "/",
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: (name) => sources.has(name),
      readFile: (name) => sources.get(name)?.text,
    },
  );
  const declarations = new Map<ts.Node, string>();
  const callSites: { readonly caller: string; readonly expression: ts.Expression }[] = [];
  for (const [virtualPath, source] of sources) {
    const path = virtualPath.slice(1);
    const ordinals = new Map<string, number>();
    const visit = (node: ts.Node, prefix: string, enclosing?: string) => {
      const fn = callable(node, source);
      const className =
        ts.isClassDeclaration(node) || ts.isClassExpression(node) ? node.name?.text : undefined;
      const name = fn ? prefix + fn.name : undefined;
      let owner = enclosing;
      if (name !== undefined && fn !== undefined) {
        const ordinal = ordinals.get(name) ?? 0;
        ordinals.set(name, ordinal + 1);
        owner = JSON.stringify([path, name, ordinal]);
        declarations.set(node, owner);
        declarations.set(fn.node, owner);
        symbols.set(owner, {
          path,
          name,
          line: source.getLineAndCharacterOfPosition(fn.node.getStart(source)).line + 1,
          end: source.getLineAndCharacterOfPosition(node.end).line + 1,
        });
      }
      if (owner !== undefined) {
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          callSites.push({ caller: owner, expression: node.expression });
        } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          if (ts.isIdentifier(node.tagName) || ts.isPropertyAccessExpression(node.tagName))
            callSites.push({ caller: owner, expression: node.tagName });
        }
      }
      const childPrefix = name ? name + "." : className ? prefix + className + "." : prefix;
      ts.forEachChild(node, (child) => visit(child, childPrefix, owner));
    };
    visit(source, "");
  }
  const checker = program.getTypeChecker();
  for (const { caller, expression } of callSites) {
    let target = checker.getSymbolAtLocation(
      ts.isPropertyAccessExpression(expression) ? expression.name : expression,
    );
    if (target && target.flags & ts.SymbolFlags.Alias) target = checker.getAliasedSymbol(target);
    for (const declaration of target?.declarations ?? []) {
      const callee = declarations.get(declaration);
      if (callee !== undefined) addCall(calls, caller, callee);
    }
  }
}

const functionHeader =
  /^(\s*)(?:(?:pub(?:\([^)]*\))?|public|private|protected|static|async|export|unsafe|const|final)\s+)*(?:func\s+(?:\([^)]*\)\s*)?|(?:def|fn|fun|function)\s+)([\w$]+)\s*(?:<[^>]*>)?\s*\(/;
const methodHeader =
  /^(\s*)(?:(?:public|private|protected|static|final|async|override|virtual|internal|inline)\s+)*(?:[\w.:<>[\],*?&]+\s+)+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?:throws\s+[\w., ]+\s*)?\{/;
const withoutLiterals = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$|#.*$/g;

function scanFallback(
  inputs: ReadonlyMap<string, string>,
  symbols: Map<string, SymbolSpan>,
  calls: Map<string, Set<string>>,
) {
  const names = new Map<string, string[]>();
  const bodies = new Map<string, string>();
  for (const [path, text] of inputs) {
    if (!fallbackPath.test(path)) continue;
    const lines = sourceLines(text);
    const declarations = lines.flatMap((line, index) => {
      const match = functionHeader.exec(line) ?? methodHeader.exec(line);
      return match?.[2] ? [{ index, name: match[2], indent: match[1]?.length ?? 0 }] : [];
    });
    for (const [ordinal, { index, name, indent }] of declarations.entries()) {
      const limit = declarations[ordinal + 1]?.index ?? lines.length;
      let end = limit;
      let depth = 0;
      let hasBody = false;
      for (let i = index; i < limit; i++) {
        const line = (lines[i] ?? "").replace(withoutLiterals, "");
        if (path.endsWith(".py")) {
          if (i > index && line.trim() && line.search(/\S/) <= indent) {
            end = i;
            break;
          }
        } else {
          const open = line.match(/\{/g)?.length ?? 0;
          hasBody ||= open > 0;
          depth += open - (line.match(/}/g)?.length ?? 0);
          if (hasBody && depth <= 0) {
            end = i + 1;
            break;
          }
        }
      }
      const id = JSON.stringify([path, name, ordinal]);
      symbols.set(id, { path, name, line: index + 1, end });
      bodies.set(
        id,
        lines
          .slice(index, end)
          .map((line) => line.replace(withoutLiterals, ""))
          .join("\n"),
      );
      const key = posix.extname(path) + ":" + name;
      const sameName = names.get(key) ?? [];
      sameName.push(id);
      names.set(key, sameName);
    }
  }
  for (const [id, body] of bodies) {
    const caller = symbols.get(id);
    if (!caller) continue;
    for (const [, name] of body.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
      const candidates = names.get(posix.extname(caller.path) + ":" + name) ?? [];
      const local = candidates.find((candidate) => symbols.get(candidate)?.path === caller.path);
      const callee = local ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (callee) addCall(calls, id, callee);
    }
  }
}

export function indexSymbols(inputs: ReadonlyMap<string, string>): SymbolIndex {
  const symbols = new Map<string, SymbolSpan>();
  const calls = new Map<string, Set<string>>();
  scanTypeScript(inputs, symbols, calls);
  scanFallback(inputs, symbols, calls);
  return { symbols, calls };
}
