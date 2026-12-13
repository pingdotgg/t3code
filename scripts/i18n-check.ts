#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const TRANSLATED_SOURCES = ["apps/web/src", "apps/mobile/src"];
const APPS = ["apps/web", "apps/mobile", "apps/desktop"];

// JSX entries (`<T>`) are arrays and objects, so values compare by their JSON text.
type Catalog = Record<string, unknown>;
const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const missingFrom = (from: Catalog, catalog: Catalog) =>
  Object.keys(from).filter((key) => !Object.hasOwn(catalog, key));

// GT stores placeholders in two serializations: message trees use `["name"]` nodes, while JSX
// `<T>` entries hold `{ i, v }` objects. en.json is already validated by `gt generate --check`, so
// it distinguishes the two: validate every non-JSX entry as a message tree, which makes a stray
// empty-text node or a malformed placeholder fail the check instead of silently rendering English.
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
// ICU writes an argument name as one identifier character run.
const IDENTIFIER_BOUNDARY =
  /[\t-\r \x85\xA0\u1680\u2000-\u200A\u200E\u200F\u2028\u2029\u202F\u205F\u3000\x21-\x2F\x3A-\x40\x5B-\x5E\x60\x7B-\x7E\xA1-\xA7\xA9\xAB\xAC\xAE\xB0\xB1\xB6\xBB\xBF\xD7\xF7\u2010-\u2027\u2030-\u203E\u2041-\u2053\u2055-\u205E\u2190-\u245F\u2500-\u2775\u2794-\u2BFF\u2E00-\u2E7F\u3001-\u3003\u3008-\u3020\u3030\uFD3E-\uFD3F\uFE45-\uFE46]/u;
const isArgumentName = (name: string) => name.length > 0 && !IDENTIFIER_BOUNDARY.test(name);
const isJsxEntry = (value: unknown): boolean =>
  isRecord(value) || (Array.isArray(value) && value.some(isRecord));

const branchProblem = (branches: unknown, inPlural: boolean): string | undefined => {
  if (!isRecord(branches)) return "expected an object of branches";
  for (const [key, branch] of Object.entries(branches)) {
    const exact =
      key.startsWith("=") &&
      key === `=${Number(key.slice(1))}` &&
      Number.isSafeInteger(Number(key.slice(1)));
    if (!isArgumentName(key) && !(inPlural && exact))
      return `expected an ICU branch key, got ${JSON.stringify(key)}`;
    const problem = treeProblem(branch, inPlural);
    if (problem) return `branch ${JSON.stringify(key)}: ${problem}`;
  }
  return Object.hasOwn(branches, "other") ? undefined : "expected an other branch";
};

const placeholderProblem = (
  node: ReadonlyArray<unknown>,
  inPlural: boolean,
): string | undefined => {
  switch (node[1]) {
    case "number":
    case "date":
    case "time":
      if (node[2] !== undefined && typeof node[2] !== "string" && !isRecord(node[2]))
        return "expected a style name or options";
      return node.length > 3 ? "expected no more entries" : undefined;
    case "select":
      return node.length > 3 ? "expected no more entries" : branchProblem(node[2], false);
    case "plural":
    case "selectordinal": {
      if (node[3] !== undefined && (!Number.isSafeInteger(node[3]) || node[3] === 0))
        return "expected offset to be a non-zero safe integer";
      return node.length > 4 ? "expected no more entries" : branchProblem(node[2], true);
    }
    case "tag":
      return node.length > 3 ? "expected no more entries" : treeProblem(node[2], inPlural);
    default:
      return `unknown placeholder kind ${JSON.stringify(node[1])}`;
  }
};

const nodeProblem = (node: unknown, inPlural: boolean): string | undefined => {
  if (node === 0)
    return inPlural ? undefined : "expected 0, the plural count, only in a plural branch";
  if (!Array.isArray(node)) return "expected text, 0, or a placeholder array";
  if (typeof node[0] !== "string") return "expected a variable name";
  if (node.length === 1)
    return isArgumentName(node[0]) ? undefined : "expected an ICU variable name";
  if (node[1] === "tag" ? node[0].length === 0 : !isArgumentName(node[0]))
    return `expected an ICU ${node[1] === "tag" ? "tag" : "variable"} name`;
  return placeholderProblem(node, inPlural);
};

function treeProblem(value: unknown, inPlural: boolean): string | undefined {
  if (typeof value === "string") return undefined;
  if (!Array.isArray(value)) return "expected text or an array of nodes";
  let hasPlaceholder = false;
  for (let index = 0; index < value.length; index += 1) {
    const node = value[index];
    if (typeof node === "string") {
      if (node === "") return "expected text; leave out empty text";
      if (typeof value[index - 1] === "string")
        return "expected a placeholder; write adjacent text as one string";
      continue;
    }
    hasPlaceholder = true;
    const problem = nodeProblem(node, inPlural);
    if (problem) return problem;
  }
  return hasPlaceholder ? undefined : "expected a string for text without placeholders";
}

const root = NodePath.resolve(import.meta.dirname, "..");
// Computed so the scripts project does not need to list the shared sources in its composite.
const uiLocaleModule = (await import(
  new URL("../packages/shared/src/uiLocale.ts", import.meta.url).href
)) as {
  readonly hasUiTranslation: (message: string) => boolean;
  readonly translateUi: (locale: "zh-CN", message: string) => string;
};
const { hasUiTranslation, translateUi } = uiLocaleModule;
const syncForkChinese = process.argv.includes("--sync-fork-zh");
const problems: string[] = [];

// A catalog entry is a message tree only when en.json says so: JSX `<T>` entries hold `{ i, v }`
// objects, and `gt generate --check` already validated en.json. Text that en.json keeps as a plain
// string must stay a plain string in translations, or the placeholder tree was lost.
const checkMessageTrees = (app: string, file: string, catalog: Catalog, source: Catalog) => {
  for (const [key, value] of Object.entries(catalog)) {
    if (!Object.hasOwn(source, key) || isJsxEntry(source[key])) continue;
    const label = `${app}: ${NodePath.basename(file)} entry ${key}`;
    if (typeof source[key] === "string" && typeof value !== "string") {
      problems.push(`${label} must stay plain text\n  ${JSON.stringify(value)}`);
      continue;
    }
    const problem = treeProblem(value, false);
    if (problem) {
      problems.push(`${label} is not a message tree: ${problem}\n  ${JSON.stringify(value)}`);
    }
  }
};

// Upstream disambiguates one English text used with different meanings through `$context` on `msg`
// and `context=` on `<T>`. Each variant gets its own key and upstream's own Chinese translation, so
// the shared dictionary's single translation cannot decide them; only enforce it for plain messages.
const CONTEXT_PATTERNS = [
  /\b(?:msg|gt)\(\s*("(?:[^"\\]|\\.)*")\s*,\s*\{[^}]*\$context\s*:/g,
  /\b(?:msg|gt)\(\s*\{[^}]*\bcontext\s*:[^}]*\}\s*\)\s*`([^`$]*)`/g,
  /<T\b[^>]*\bcontext\s*=\s*"[^"]*"[^>]*>([^<]*)<\/T>/g,
];
const sourceFilesIn = (baseDir: string, globs: ReadonlyArray<string>): string[] => {
  const files = new Set<string>();
  for (const glob of globs) {
    if (glob.startsWith("!")) continue;
    const wildcard = glob.indexOf("/**");
    const dir = NodePath.resolve(
      baseDir,
      wildcard === -1 ? NodePath.dirname(glob) : glob.slice(0, wildcard),
    );
    let entries: string[];
    try {
      entries = NodeFS.readdirSync(dir, { recursive: true, encoding: "utf8" });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (/\.(ts|tsx)$/.test(entry)) files.add(NodePath.join(dir, entry));
    }
  }
  return [...files];
};
const contextualMessages = (appDir: string, globs: ReadonlyArray<string>): Set<string> => {
  const messages = new Set<string>();
  for (const file of sourceFilesIn(appDir, globs)) {
    const text = NodeFS.readFileSync(file, "utf8");
    for (const pattern of CONTEXT_PATTERNS) {
      for (const match of text.matchAll(pattern)) {
        let message = match[1]!.trim();
        if (message.startsWith('"')) {
          try {
            message = JSON.parse(message);
          } catch {
            continue;
          }
        }
        if (message.length > 0) messages.add(message);
      }
    }
  }
  return messages;
};

for (const app of APPS) {
  const appDir = NodePath.join(root, app);
  const config = readJson(NodePath.join(appDir, "gt.config.json"));
  const contextual = contextualMessages(appDir, config.src ?? []);
  const catalogDir = NodePath.join(appDir, NodePath.dirname(config.files.gt.output));
  const sourcePath = NodePath.join(catalogDir, `${config.defaultLocale}.json`);
  const source: Catalog = readJson(sourcePath);
  checkMessageTrees(app, sourcePath, source, source);

  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", "--check"],
    { cwd: appDir, encoding: "utf8" },
  );
  if (gt.status !== 0) {
    problems.push(`${app}: catalogs are out of date\n${gt.stdout}${gt.stderr}`);
    continue;
  }

  for (const locale of config.locales) {
    const catalogPath = NodePath.join(catalogDir, `${locale}.json`);
    const catalog: Catalog = readJson(catalogPath);
    if (locale === "zh") {
      let changed = false;
      for (const [key, message] of Object.entries(source)) {
        if (typeof message !== "string" || !hasUiTranslation(message) || contextual.has(message))
          continue;
        const forkMessage = translateUi("zh-CN", message);
        if (catalog[key] === forkMessage) continue;
        if (syncForkChinese) {
          catalog[key] = forkMessage;
          changed = true;
        } else {
          problems.push(
            `${app}: ${key} must keep the fork translation of ${JSON.stringify(message)}`,
          );
        }
      }
      if (changed) {
        NodeFS.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
      }
    }
    checkMessageTrees(app, catalogPath, catalog, source);
    for (const key of missingFrom(source, catalog)) {
      problems.push(`${app}: ${locale}.json is missing ${key} ${JSON.stringify(source[key])}`);
    }
    for (const key of missingFrom(catalog, source)) {
      problems.push(`${app}: ${locale}.json has ${key}, which en.json lacks`);
    }
  }
}

// The shared dictionary backs `useUiTranslation()` / `translateUi()`. A key that is not in it
// renders English at runtime and never shows up in the GT catalogs, so scan its call sites here.
const sourceFiles = (dir: string): string[] => {
  const absolute = NodePath.join(root, dir);
  return NodeFS.readdirSync(absolute, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(ts|tsx)$/.test(file))
    .filter((file) => !/\.(test|spec)\.(ts|tsx)$/.test(file) && !/\.browser\.test\./.test(file))
    .filter((file) => !file.includes(`${NodePath.sep}node_modules${NodePath.sep}`))
    .map((file) => NodePath.join(absolute, file));
};
const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;
const literalKey = (source: string): string | null => {
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
};
const dictionaryProblems = new Map<string, string>();
for (const dir of TRANSLATED_SOURCES) {
  for (const file of sourceFiles(dir)) {
    const text = NodeFS.readFileSync(file, "utf8");
    const scans: RegExp[] = [];
    if (text.includes("const t = useUiTranslation()")) scans.push(/\bt\(\s*("(?:[^"\\]|\\.)*")/g);
    if (text.includes("translateUi(")) scans.push(/\btranslateUi\([^,\n]+,\s*("(?:[^"\\]|\\.)*")/g);
    for (const pattern of scans) {
      for (const match of text.matchAll(pattern)) {
        const key = literalKey(match[1]!);
        if (key === null || hasUiTranslation(key)) continue;
        const line = lineAt(text, match.index ?? 0);
        const relative = NodePath.relative(root, file);
        dictionaryProblems.set(
          `${relative}:${line}:${key}`,
          `${relative}:${line}: ${JSON.stringify(key)} has no Simplified Chinese entry in packages/shared/src/uiLocale.ts`,
        );
      }
    }
  }
}
problems.push(...dictionaryProblems.values());

if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error(
    "\nRun `vp run i18n:generate` in the app, translate any new keys, and run `vp run i18n:check --sync-fork-zh` to keep existing Simplified Chinese translations.",
  );
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs and the shared dictionary match the source in ${APPS.join(", ")}.`);
}
