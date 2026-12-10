/// <reference lib="webworker" />

import "@t3tools/client-runtime/highlighting-extensions";
import {
  DIFF_THEME_NAMES,
  PREFERRED_HIGHLIGHTER,
  registerSyntaxZedTheme,
} from "../../lib/readableSyntaxTheme";

import {
  getSharedHighlighter,
  hasResolvedThemes,
  resolveTheme,
  type DiffsHighlighter,
  type SupportedLanguages,
} from "@pierre/diffs";

import {
  createIncrementalHighlightStream,
  type IncrementalHighlightStream,
} from "../../lib/incrementalHighlighting";
import { wordsHast } from "../../markdown/wordsHast";
import { splitMarkdownBlocks } from "./markdownStreamBlocks";
import {
  diffProjectedBlocks,
  type MarkdownProjectedBlock,
  type MarkdownWorkerRequest,
  type MarkdownWorkerResponse,
  type WorkerSyntaxTheme,
} from "./markdownWorkerProtocol";

const DEFAULT_THEMES = Object.values(DIFF_THEME_NAMES);
const MAX_HIGHLIGHTER_CACHE_ENTRIES = 256;

interface StoredProjection {
  readonly optionsKey: string;
  readonly splitBlocks: boolean;
  readonly blocks: MarkdownProjectedBlock[];
}

interface StoredHighlightStream {
  readonly language: string;
  readonly themeName: string;
  readonly stream: IncrementalHighlightStream;
}

const projections = new Map<string, StoredProjection>();
const highlightStreams = new Map<string, StoredHighlightStream>();
// Tracks only keys with an in-flight async highlight request; removed on settle, error, or dispose.
const activeHighlightRequestIds = new Map<string, number>();
const highlighterPromises = new Map<string, Promise<DiffsHighlighter>>();
const registeredThemes = new Set<string>(DEFAULT_THEMES);

function post(response: MarkdownWorkerResponse) {
  self.postMessage(response, { transfer: [] });
}

function disposeHighlightStreamOnly(key: string) {
  const entry = highlightStreams.get(key);
  if (entry) {
    entry.stream.dispose();
    highlightStreams.delete(key);
  }
}

function disposeHighlightStream(key: string) {
  activeHighlightRequestIds.delete(key);
  disposeHighlightStreamOnly(key);
}

async function ensureWorkerTheme(themeName: string, customTheme?: WorkerSyntaxTheme) {
  if (!customTheme) return;
  if (!registeredThemes.has(customTheme.name)) {
    registeredThemes.add(customTheme.name);
    registerSyntaxZedTheme(customTheme);
  }
  if (!hasResolvedThemes([themeName], PREFERRED_HIGHLIGHTER)) {
    await resolveTheme(themeName, PREFERRED_HIGHLIGHTER);
  }
}

function getWorkerHighlighter(language: string, themeName: string): Promise<DiffsHighlighter> {
  const cacheKey = `${language}\u0000${themeName}`;
  const cached = highlighterPromises.get(cacheKey);
  if (cached) return cached;

  const themes = DEFAULT_THEMES.includes(themeName as (typeof DEFAULT_THEMES)[number])
    ? [...DEFAULT_THEMES]
    : [...DEFAULT_THEMES, themeName];

  const promise = getSharedHighlighter({
    themes,
    langs: [language as SupportedLanguages],
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
  }).catch((error) => {
    if (language === "text") {
      highlighterPromises.delete(cacheKey);
      throw error;
    }
    return getWorkerHighlighter("text", themeName).catch((fallbackError) => {
      highlighterPromises.delete(cacheKey);
      throw fallbackError;
    });
  });
  if (highlighterPromises.size >= MAX_HIGHLIGHTER_CACHE_ENTRIES) {
    const oldestKey = highlighterPromises.keys().next().value;
    if (oldestKey !== undefined) highlighterPromises.delete(oldestKey);
  }
  highlighterPromises.set(cacheKey, promise);
  return promise;
}

function handleProject(request: Extract<MarkdownWorkerRequest, { type: "project" }>) {
  try {
    const sources = request.splitBlocks
      ? (splitMarkdownBlocks(request.text) ?? [request.text])
      : [request.text];
    const previous = projections.get(request.key);
    const sameOptions =
      previous?.optionsKey === request.optionsKey && previous.splitBlocks === request.splitBlocks;
    const from = sameOptions ? diffProjectedBlocks(previous.blocks, sources) : 0;

    const changed: MarkdownProjectedBlock[] = [];
    for (let index = from; index < sources.length; index += 1) {
      const source = sources[index]!;
      changed.push({
        source,
        tree: wordsHast(source, request.options),
      });
    }

    const nextBlocks =
      from === 0 || !sameOptions ? changed : [...previous.blocks.slice(0, from), ...changed];

    projections.set(request.key, {
      optionsKey: request.optionsKey,
      splitBlocks: request.splitBlocks,
      blocks: nextBlocks,
    });

    post({
      type: "project",
      id: request.id,
      key: request.key,
      optionsKey: request.optionsKey,
      from,
      blocks: changed,
    });
  } catch (error) {
    projections.delete(request.key);
    post({
      type: "error",
      id: request.id,
      key: request.key,
      target: "project",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleHighlight(request: Extract<MarkdownWorkerRequest, { type: "highlight" }>) {
  activeHighlightRequestIds.set(request.key, request.id);
  try {
    await ensureWorkerTheme(request.themeName, request.customTheme);
    const highlighter = await getWorkerHighlighter(request.language, request.themeName);
    if (activeHighlightRequestIds.get(request.key) !== request.id) {
      return;
    }

    if (!request.incremental) {
      disposeHighlightStreamOnly(request.key);
      let html: string;
      try {
        html = highlighter.codeToHtml(request.code, {
          lang: request.language,
          theme: request.themeName,
        });
      } catch {
        html = highlighter.codeToHtml(request.code, {
          lang: "text",
          theme: request.themeName,
        });
      }
      activeHighlightRequestIds.delete(request.key);
      post({
        type: "highlight-html",
        id: request.id,
        key: request.key,
        html,
      });
      return;
    }

    let entry = highlightStreams.get(request.key);
    if (!entry || entry.language !== request.language || entry.themeName !== request.themeName) {
      entry?.stream.dispose();
      entry = {
        language: request.language,
        themeName: request.themeName,
        stream: createIncrementalHighlightStream(highlighter, request.language, request.themeName, {
          fallbackToPlainText: true,
        }),
      };
      highlightStreams.set(request.key, entry);
    }

    const delta = entry.stream.update(request.code);
    activeHighlightRequestIds.delete(request.key);
    post({
      type: "highlight-incremental",
      id: request.id,
      key: request.key,
      reset: delta.reset,
      rootStyle: delta.rootStyle,
      stableLines: delta.stableLines,
      unstableLines: delta.unstableLines,
    });
  } catch (error) {
    if (activeHighlightRequestIds.get(request.key) !== request.id) {
      return;
    }
    activeHighlightRequestIds.delete(request.key);
    disposeHighlightStreamOnly(request.key);
    post({
      type: "error",
      id: request.id,
      key: request.key,
      target: "highlight",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

self.onmessage = (event: MessageEvent<MarkdownWorkerRequest>) => {
  const message = event.data;
  if (message.type === "dispose") {
    if (message.target === "project") {
      projections.delete(message.key);
    } else {
      disposeHighlightStream(message.key);
    }
    return;
  }
  if (message.type === "project") {
    handleProject(message);
    return;
  }
  void handleHighlight(message);
};
