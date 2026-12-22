import type { IsoDateTime, LearningEvidence, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  replaceComposerContextReferences,
  UNTRUSTED_DATA_NOTICE,
} from "@t3tools/shared/composerContextReferences";

import type { DreamItem, DreamThread } from "./dreamThreads.ts";

/** Something a learning may quote as evidence. */
export interface DreamSource {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly kind: LearningEvidence["sourceKind"];
  readonly sourceId: string;
  /** What the model was sent of it, without anything pasted. A quote must occur in this. */
  readonly text: string;
  readonly observedAt: IsoDateTime;
  /** Null for a message. */
  readonly outcome: "succeeded" | "failed" | "stopped" | null;
}

export interface RenderedThread {
  readonly thread: DreamThread;
  readonly lines: ReadonlyArray<string>;
  /** The user's own words, to find learnings that may relate to them. */
  readonly said: string;
}

const PASTED = "[pasted]";
const OPENING_TAG = /<([A-Za-z][\w:.-]*)\b[^<>]*>/gu;
/** Tags apps wrap context in. Cut off before the closing tag, one still covers all that follows. */
const CONTEXT_TAG = /paste|_/iu;
const FENCE = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})/u;

/**
 * Splits what the user typed from what they brought in: tagged blocks, code fences, quoted lines
 * and paragraphs the app wrote around a stranger's words, such as a pull request title. A tagged block runs to the last closing tag, so pasted text cannot end its own block.
 * shortcut: an unmarked paste looks typed, until the composer records what was pasted.
 */
const splitPasted = (text: string) => {
  const pasted: Array<string> = [];
  const closings = new Map<string, number>();
  let typed = "";
  let at = 0;
  for (const match of text.matchAll(OPENING_TAG)) {
    if (match.index < at) continue;
    const closing = `</${match[1]}>`;
    const last = closings.get(closing) ?? text.lastIndexOf(closing);
    closings.set(closing, last);
    if (last < match.index && !CONTEXT_TAG.test(match[1] ?? "")) continue;
    const end = last < match.index ? text.length : last + closing.length;
    pasted.push(text.slice(match.index, end));
    typed += `${text.slice(at, match.index)}\n${PASTED}\n`;
    at = end;
  }
  typed += text.slice(at);
  typed = typed
    .split(/(\n\s*\n)/u)
    .map((paragraph) => {
      if (!paragraph.includes(UNTRUSTED_DATA_NOTICE)) return paragraph;
      pasted.push(paragraph);
      return PASTED;
    })
    .join("");

  const kept: Array<string> = [];
  let block: Array<string> = [];
  let fence: string | null = null;
  const closeBlock = () => {
    if (block.length === 0) return;
    pasted.push(block.join("\n"));
    kept.push(PASTED);
    block = [];
  };
  for (const line of typed.split("\n")) {
    const mark: string | undefined = FENCE.exec(line)?.[1];
    if (fence !== null) {
      block.push(line);
      if (mark?.startsWith(fence) && line.trim() === mark) {
        fence = null;
        closeBlock();
      }
    } else if (mark !== undefined) {
      closeBlock();
      fence = mark;
      block.push(line);
    } else if (/^\s*>/u.test(line)) {
      block.push(line);
    } else {
      closeBlock();
      kept.push(line);
    }
  }
  closeBlock();
  return { typed: kept.join("\n").trim(), pasted };
};

/** `</` escaped, so no text can close the tag the transcript is in. It is still valid JSON. */
export const jsonLine = (value: unknown) => JSON.stringify(value).replaceAll("</", "<\\/");

/**
 * One JSON object per line, so text cannot pass for another line. Only lines with an `id` may
 * serve as evidence. Null when nothing in the thread could.
 */
export const renderThread = (input: {
  readonly thread: DreamThread;
  readonly items: ReadonlyArray<DreamItem>;
  readonly mask: (text: string) => string;
  /** Gives the source its id. */
  readonly addSource: (source: DreamSource) => string;
}): (RenderedThread & { readonly clippedCount: number }) | null => {
  const { thread, mask, addSource } = input;
  let clippedCount = 0;
  let sources = 0;
  const said: Array<string> = [];

  const lines = input.items.flatMap((item) => {
    let clipped = false;
    const clip = (text: string, head: number, tail: number) => {
      const trimmed = text.trim();
      const left = trimmed.length - head - tail;
      if (left <= 0) return trimmed;
      clipped = true;
      const end = tail === 0 ? "" : trimmed.slice(-tail);
      return `${trimmed.slice(0, head)}\n[${left} characters left out]\n${end}`.trimEnd();
    };
    const render = () => {
      switch (item.type) {
        case "assistant":
          return { assistant: clip(mask(item.text), 1_200, 600) };
        case "automated":
          return { automated: clip(mask(item.text), 600, 200) };
        case "user": {
          const split = splitPasted(
            mask(replaceComposerContextReferences(item.text, ({ kind }) => `[attached ${kind}]`)),
          );
          const user = clip(split.typed, 4_000, 2_000);
          const pasted = split.pasted.map((block) => clip(block, 300, 200));
          const context = pasted.length === 0 ? {} : { pasted };
          if (user.replaceAll(PASTED, "").trim() === "") return { automated: user, ...context };
          sources += 1;
          said.push(user);
          const id = addSource({
            threadId: thread.id,
            projectId: thread.projectId,
            kind: "user_message",
            sourceId: item.messageId,
            text: user,
            observedAt: item.observedAt,
            outcome: null,
          });
          return { id, user, ...context };
        }
        case "command": {
          const command = clip(mask(item.command), 500, 0);
          const failed = item.outcome === "failed";
          const output = clip(mask(item.output), failed ? 300 : 150, failed ? 900 : 150);
          if (command === "") return { automated: "(command not recorded)", output };
          sources += 1;
          const id = addSource({
            threadId: thread.id,
            projectId: thread.projectId,
            kind: "command",
            sourceId: item.itemId,
            text: command,
            observedAt: item.observedAt,
            outcome: item.outcome,
          });
          return { id, command, result: item.outcome, output };
        }
      }
    };
    const line = render();
    if (clipped) clippedCount += 1;
    return Object.values(line).every((value) => value === "") ? [] : [jsonLine(line)];
  });
  return sources === 0 ? null : { thread, lines, said: said.join("\n"), clippedCount };
};

interface BatchPart extends RenderedThread {
  /** The thread's earlier lines are in the batch before. */
  readonly continued: boolean;
}

/** Splits by size and drops nothing. A thread is split only when it alone exceeds a batch. */
export const batchThreads = (
  threads: ReadonlyArray<RenderedThread>,
  maxChars: number,
): ReadonlyArray<ReadonlyArray<BatchPart>> => {
  const batches: Array<Array<BatchPart>> = [];
  let room = 0;
  for (const rendered of threads) {
    const size = rendered.lines.reduce((total, line) => total + line.length + 1, 0);
    if (batches.length === 0 || (size > room && room < maxChars)) {
      batches.push([]);
      room = maxChars;
    }
    let lines: Array<string> = [];
    let continued = false;
    const close = () => {
      if (lines.length > 0) batches.at(-1)?.push({ ...rendered, lines, continued });
      lines = [];
    };
    for (const line of rendered.lines) {
      if (line.length + 1 > room && lines.length > 0) {
        close();
        continued = true;
        batches.push([]);
        room = maxChars;
      }
      lines.push(line);
      room -= line.length + 1;
    }
    close();
  }
  return batches;
};
