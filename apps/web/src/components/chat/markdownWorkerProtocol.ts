import type { ThemeSyntax } from "@t3tools/shared/themePalettes";
import type { Root } from "hast";

import type { HighlightedLines } from "../../lib/incrementalHighlighting";
import type { DIFF_THEME_NAMES } from "../../lib/readableSyntaxTheme";
import type { MarkdownExtensions, WordsHastOptions } from "../../markdown/wordsHast";

export interface WorkerSyntaxTheme {
  readonly name: string;
  readonly baseTheme: (typeof DIFF_THEME_NAMES)[keyof typeof DIFF_THEME_NAMES];
  readonly syntax: ThemeSyntax;
}

type SerializableMarkdownExtensions = Omit<MarkdownExtensions, "changeRequest"> & {
  readonly changeRequest?: { readonly repositoryUrl: string; readonly autolinks: null };
};

export interface SerializableWordsHastOptions {
  readonly math: boolean;
  readonly breaks: boolean;
  readonly escapeHtml: boolean;
  readonly insights: boolean;
  readonly extensions: SerializableMarkdownExtensions;
}

export interface MarkdownProjectedBlock {
  readonly source: string;
  readonly tree: Root;
}

export type MarkdownWorkerLane = "project" | "highlight";

export type MarkdownWorkerRequest =
  | {
      readonly type: "project";
      readonly id: number;
      readonly key: string;
      readonly text: string;
      readonly splitBlocks: boolean;
      readonly options: SerializableWordsHastOptions;
      readonly optionsKey: string;
    }
  | {
      readonly type: "highlight";
      readonly id: number;
      readonly key: string;
      readonly code: string;
      readonly language: string;
      readonly themeName: string;
      readonly customTheme?: WorkerSyntaxTheme | undefined;
      readonly incremental: boolean;
    }
  | {
      readonly type: "dispose";
      readonly target: MarkdownWorkerLane;
      readonly key: string;
    };

export type MarkdownWorkerResponse =
  | {
      readonly type: "project";
      readonly id: number;
      readonly key: string;
      readonly optionsKey: string;
      readonly from: number;
      readonly blocks: ReadonlyArray<MarkdownProjectedBlock>;
    }
  | {
      readonly type: "highlight-html";
      readonly id: number;
      readonly key: string;
      readonly html: string;
    }
  | {
      readonly type: "highlight-incremental";
      readonly id: number;
      readonly key: string;
      readonly reset: boolean;
      readonly rootStyle: string | undefined;
      readonly stableLines: HighlightedLines;
      readonly unstableLines: HighlightedLines;
    }
  | {
      readonly type: "error";
      readonly id: number;
      readonly key: string;
      readonly target: MarkdownWorkerLane;
      readonly message: string;
    };

export function canOffloadWordsOptions(
  options: WordsHastOptions,
): options is SerializableWordsHastOptions {
  return options.extensions.changeRequest?.autolinks == null;
}

export function serializeWordsOptionsKey(options: SerializableWordsHastOptions): string {
  const { extensions } = options;
  return JSON.stringify([
    options.math,
    options.breaks,
    options.escapeHtml,
    options.insights,
    extensions.userMessage ?? false,
    extensions.leadingWhitespace ?? false,
    extensions.inert ?? false,
    extensions.githubEmoji ?? false,
    extensions.footnotes ?? null,
    extensions.preview ?? null,
    extensions.changeRequest?.repositoryUrl ?? null,
  ]);
}

export function diffProjectedBlocks(
  previous: ReadonlyArray<MarkdownProjectedBlock> | undefined,
  nextSources: ReadonlyArray<string>,
): number {
  if (!previous) return 0;
  const limit = Math.min(previous.length, nextSources.length);
  for (let index = 0; index < limit; index += 1) {
    if (previous[index]!.source !== nextSources[index]) return index;
  }
  return limit;
}

export function applyProjectedBlockDiff(
  previous: ReadonlyArray<MarkdownProjectedBlock> | undefined,
  from: number,
  changed: ReadonlyArray<MarkdownProjectedBlock>,
): ReadonlyArray<MarkdownProjectedBlock> {
  if (from === 0) return changed;
  return [...(previous ?? []).slice(0, from), ...changed];
}
