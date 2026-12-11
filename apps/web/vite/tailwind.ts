// oxlint-disable effecttsgo/node-builtin-import -- Vite plugin runs in Node outside the Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import tailwindcss from "@tailwindcss/vite";
import type { Plugin } from "vite-plus";

const CSS_OR_CONFIG_RE =
  /\.(?:css|pcss|scss|sass|less|styl)$|(?:^|[/\\])(?:tailwind|postcss)\.config\.[^/\\]+$/i;

interface OxideScanner {
  scanFiles(
    input: ReadonlyArray<{
      readonly file?: string;
      readonly content?: string;
      readonly extension: string;
    }>,
  ): ReadonlyArray<string>;
}

interface TailwindDesignSystem {
  candidatesToCss(candidates: ReadonlyArray<string>): ReadonlyArray<string | null>;
}

interface TailwindHelpers {
  readonly Scanner: new (opts: Record<string, never>) => OxideScanner;
  readonly loadDesignSystem: (
    css: string,
    opts: { readonly base: string },
  ) => Promise<TailwindDesignSystem>;
}

interface CachedCssEntry {
  readonly cleanId: string;
  readonly inputCode: string;
  readonly resultCode: string;
  readonly result: unknown;
  readonly watchFiles: Set<string>;
  readonly rawWatchFiles: Array<string>;
  readonly dirtyFiles: Set<string>;
  readonly knownCandidates: Set<string>;
  scanner: OxideScanner | undefined;
  designSystem: Promise<TailwindDesignSystem | null> | undefined;
}

let cachedHelpers: TailwindHelpers | null | undefined;
function loadTailwindHelpers(): TailwindHelpers | null {
  if (cachedHelpers !== undefined) return cachedHelpers;
  try {
    const req = NodeModule.createRequire(import.meta.resolve("@tailwindcss/vite"));
    const oxide = req("@tailwindcss/oxide") as { readonly Scanner?: TailwindHelpers["Scanner"] };
    const node = req("@tailwindcss/node") as {
      readonly __unstable__loadDesignSystem?: TailwindHelpers["loadDesignSystem"];
    };
    cachedHelpers =
      typeof oxide.Scanner === "function" && typeof node.__unstable__loadDesignSystem === "function"
        ? { Scanner: oxide.Scanner, loadDesignSystem: node.__unstable__loadDesignSystem }
        : null;
  } catch {
    cachedHelpers = null;
  }
  return cachedHelpers;
}

function selectorLines(ruleCss: string): ReadonlyArray<string> {
  return ruleCss
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith("{") && !line.startsWith("@"));
}

async function canReuseCachedCss(
  entry: CachedCssEntry,
  dirty: ReadonlyArray<string>,
  helpers: TailwindHelpers,
): Promise<boolean> {
  for (const file of dirty) {
    if (CSS_OR_CONFIG_RE.test(file) || !entry.watchFiles.has(file)) return false;
  }
  if (dirty.length === 0) return true;

  const scanner = (entry.scanner ??= new helpers.Scanner({}));
  const unseen: Array<string> = [];
  const unseenSet = new Set<string>();
  for (const file of dirty) {
    let content: string;
    try {
      content = await NodeFSP.readFile(file, "utf8");
    } catch {
      return false;
    }
    const extension = NodePath.extname(file).slice(1) || "txt";
    for (const token of scanner.scanFiles([{ content, extension }])) {
      if (!entry.knownCandidates.has(token) && !unseenSet.has(token)) {
        unseenSet.add(token);
        unseen.push(token);
      }
    }
  }
  if (unseen.length === 0) return true;

  const designSystem = await (entry.designSystem ??= helpers
    .loadDesignSystem(entry.inputCode, { base: NodePath.dirname(NodePath.resolve(entry.cleanId)) })
    .catch(() => null));
  if (!designSystem) return false;

  const rules = designSystem.candidatesToCss(unseen);
  for (let index = 0; index < unseen.length; index += 1) {
    const token = unseen[index]!;
    const rule = rules[index];
    if (!rule) {
      entry.knownCandidates.add(token);
      continue;
    }
    const selectors = selectorLines(rule);
    if (
      selectors.length === 0 ||
      !selectors.every((selector) => entry.resultCode.includes(selector))
    ) {
      return false;
    }
    entry.knownCandidates.add(token);
  }
  return true;
}

function wrapServeGeneratorWithCandidateCache(plugin: Plugin): void {
  const originalTransform = plugin.transform;
  if (!originalTransform) return;
  const originalHandler =
    typeof originalTransform === "function" ? originalTransform : originalTransform.handler;
  const originalWatchChange = plugin.watchChange;
  const originalWatchChangeHandler =
    typeof originalWatchChange === "function" ? originalWatchChange : originalWatchChange?.handler;

  const cache = new Map<string, CachedCssEntry>();

  plugin.watchChange = function (id, change) {
    // Rolldown fires watchChange for `?rolldown-lazy` proxies on lazy chunk loads, not file edits.
    if (!id.includes("?rolldown-lazy")) {
      const resolved = NodePath.resolve(id.replace(/\?.*$/, ""));
      for (const entry of cache.values()) entry.dirtyFiles.add(resolved);
    }
    return originalWatchChangeHandler?.call(this, id, change);
  };

  // Without hotUpdate, bundledDev re-runs Tailwind on every edited watched file.
  // Reuse the compiled CSS when dirty non-CSS files introduce no new utility rules.
  const wrappedHandler: typeof originalHandler = async function (code, id, options) {
    const helpers = loadTailwindHelpers();
    const cached = helpers ? cache.get(id) : undefined;
    if (cached && helpers && cached.inputCode === code) {
      const dirty = [...cached.dirtyFiles];
      cached.dirtyFiles.clear();
      if (await canReuseCachedCss(cached, dirty, helpers)) {
        for (const file of cached.rawWatchFiles) this.addWatchFile(file);
        return cached.result as Awaited<ReturnType<typeof originalHandler>>;
      }
      cache.delete(id);
    }

    const rawWatchFiles: Array<string> = [];
    const watchFiles = new Set<string>();
    const origAddWatchFile = this.addWatchFile.bind(this);
    this.addWatchFile = (file: string) => {
      rawWatchFiles.push(file);
      watchFiles.add(NodePath.resolve(file));
      origAddWatchFile(file);
    };

    let result: Awaited<ReturnType<typeof originalHandler>>;
    try {
      result = await originalHandler.call(this, code, id, options);
    } finally {
      this.addWatchFile = origAddWatchFile;
    }

    if (
      helpers &&
      result &&
      typeof result === "object" &&
      "code" in result &&
      typeof result.code === "string"
    ) {
      cache.set(id, {
        cleanId: id.replace(/\?.*$/, ""),
        inputCode: code,
        resultCode: result.code,
        result,
        watchFiles,
        rawWatchFiles,
        dirtyFiles: new Set(),
        knownCandidates: new Set(),
        scanner: undefined,
        designSystem: undefined,
      });
    }
    return result;
  };

  plugin.transform =
    typeof originalTransform === "function"
      ? wrappedHandler
      : { ...originalTransform, handler: wrappedHandler };
}

export function tailwindPlugins(bundledDev: boolean) {
  const plugins = tailwindcss();
  if (bundledDev) {
    for (const plugin of plugins) {
      // Rolldown lacks Vite ModuleNodes/server; bundled dev rebuilds from addWatchFile dependencies instead.
      delete plugin.hotUpdate;
      if (plugin.name === "@tailwindcss/vite:generate:serve") {
        wrapServeGeneratorWithCandidateCache(plugin);
      }
    }
  }
  return plugins;
}
