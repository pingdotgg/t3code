import {
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import { readAloudSentences, readAloudSpeech } from "@t3tools/shared/read-aloud";

/** The part of a thread's projection that ties a sent message to its reply. */
export type VoiceModeThread = {
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "userMessageId" | "status">>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "runId" | "role" | "text" | "streaming">
  >;
  readonly turnItems: ReadonlyArray<{
    readonly type: string;
    readonly messageId?: MessageId | undefined;
    readonly runId?: OrchestrationV2Run["id"] | null | undefined;
    readonly text?: string | undefined;
    readonly streaming?: boolean | undefined;
    readonly phase?: string | undefined;
    readonly delivery?: string | undefined;
  }>;
};

const OPEN_RUN_STATUSES = new Set<string>(ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES);

/** A spoken message would queue or steer behind work that is not its own. */
export const isVoiceModeThreadBusy = (thread: Pick<VoiceModeThread, "runs">): boolean =>
  thread.runs.some((run) => OPEN_RUN_STATUSES.has(run.status));

const ENDED_WITHOUT_ANSWER = new Set<string>(["interrupted", "failed", "cancelled", "rolled_back"]);

const assistantItems = (thread: VoiceModeThread) =>
  new Map(
    thread.turnItems.flatMap((item) =>
      item.type === "assistant_message" && item.messageId ? [[item.messageId, item] as const] : [],
    ),
  );

/**
 * The answer of the run started by `userMessageId`, once that run completed. Commentary and
 * mid-turn async messages are not the answer; an explicit final answer wins over the last message.
 */
export function findVoiceModeReply(
  thread: VoiceModeThread,
  userMessageId: MessageId,
):
  | { readonly kind: "pending" }
  | { readonly kind: "none" }
  | { readonly kind: "reply"; readonly messageId: MessageId; readonly text: string } {
  const run = thread.runs.find((candidate) => candidate.userMessageId === userMessageId);
  if (!run) return { kind: "pending" };
  if (ENDED_WITHOUT_ANSWER.has(run.status)) return { kind: "none" };
  if (run.status !== "completed") return { kind: "pending" };
  const replies = thread.messages.filter(
    (message) => message.runId === run.id && message.role === "assistant",
  );
  if (replies.some((message) => message.streaming)) return { kind: "pending" };
  const items = assistantItems(thread);
  const answers = replies.filter((message) => {
    const item = items.get(message.id);
    return message.text.trim() && item?.phase !== "commentary" && item?.delivery !== "async";
  });
  const reply =
    answers.findLast((message) => items.get(message.id)?.phase === "final_answer") ??
    answers.at(-1);
  return reply ? { kind: "reply", messageId: reply.id, text: reply.text } : { kind: "none" };
}

/** A message of the reply as markdown; until `settled`, more text may still change its end. */
export type VoiceModeReplyPart = {
  readonly messageId: MessageId;
  readonly text: string;
  readonly settled: boolean;
};

/**
 * Read visible progress from this turn while it works. Once the answer starts, drop any
 * queued updates so the listener hears the answer next. Some providers stream visible text without a phase.
 */
export function findVoiceModeSpeech(
  thread: VoiceModeThread,
  userMessageId: MessageId,
):
  | { readonly kind: "none" }
  | {
      readonly kind: "streaming" | "complete";
      readonly parts: ReadonlyArray<VoiceModeReplyPart>;
    } {
  const reply = findVoiceModeReply(thread, userMessageId);
  if (reply.kind === "none") return reply;
  const run = thread.runs.find((candidate) => candidate.userMessageId === userMessageId);
  const items = assistantItems(thread);
  const progress: VoiceModeReplyPart[] = [];
  if (!run) return { kind: "streaming", parts: [] };
  // Codex publishes only the turn item during generation. Its conversation message
  // arrives at completion with the same id, which also keys the playback cursor.
  const messages = new Map<MessageId, VoiceModeThread["messages"][number]>();
  for (const message of thread.messages) {
    if (message.runId === run.id && message.role === "assistant") messages.set(message.id, message);
  }
  for (const [id, item] of items) {
    if (item.runId !== run.id || !item.streaming || !item.text) continue;
    const existing = messages.get(id);
    if (existing && (!existing.streaming || existing.text.length >= item.text.length)) continue;
    messages.set(id, { id, runId: run.id, role: "assistant", text: item.text, streaming: true });
  }
  const parts = [...messages.values()].flatMap((message) => {
    const item = items.get(message.id);
    if (
      item?.delivery !== "async" &&
      (item?.phase === "commentary" ||
        item?.phase === "partial_answer" ||
        (!item?.phase && message.streaming))
    ) {
      progress.push({ messageId: message.id, text: message.text, settled: !message.streaming });
    }
    const answer =
      (reply.kind === "reply" && message.id === reply.messageId) ||
      (item?.phase === "final_answer" && item.delivery !== "async");
    return answer
      ? [{ messageId: message.id, text: message.text, settled: !message.streaming }]
      : [];
  });
  return {
    kind: reply.kind === "reply" ? "complete" : "streaming",
    parts: parts.length ? parts : progress,
  };
}

// Keep this boundary even after completion: playback tracks the number of ranges consumed.
// Restrict early splitting to plain prose so we never cut a link, code span or markdown block.
export const VOICE_MODE_OPENING = /^(?:[\p{L}\p{N}’',-]+[ \t]+){7}[\p{L}\p{N}’',-]+(?=[ \t]+\S)/u;
const TERMINATED = /[.!?。！？؟۔।॥]["'”’）」』]*$/u;
const CLOSING_MARKUP = /[*_~`\])"'”’）」』]/;
// Anything after a block, or a blank line, closes it.
const CLOSED_AFTER = /\S|\n[^\S\n]*\n/;
const ENDS_LINE = /^[^\S\n]*(?:\n|$)/;

/**
 * Markdown ranges of the sentences a listener hears in `markdown`, never its code. Until the
 * message is `settled`, a sentence still being written is held back, and so are the lines of a
 * last block nothing has closed yet, which may still become a table or a heading.
 */
export function voiceModeSentences(markdown: string, settled: boolean) {
  const speech = readAloudSpeech(markdown, true);
  const last = speech.blocks.at(-1);
  const open = !settled && last !== undefined && !CLOSED_AFTER.test(markdown.slice(last.sourceEnd));
  const sentences: Array<{ readonly start: number; readonly end: number }> = [];
  const opening = VOICE_MODE_OPENING.exec(markdown)?.[0];
  const boundary = opening && speech.text.startsWith(opening) ? opening.length : 0;
  if (boundary) sentences.push({ start: 0, end: boundary });
  for (const span of readAloudSentences(speech.text)) {
    if (
      open &&
      span.end > last.spokenStart &&
      ENDS_LINE.test(speech.text.slice(span.end)) &&
      !(span.end === speech.text.length && TERMINATED.test(markdown.trimEnd()))
    )
      break;
    const start = span.start < boundary ? boundary + 1 : span.start;
    const sources = speech.sources.slice(start, span.end).filter((source) => source >= 0);
    if (!sources.length) continue;
    let end = Math.max(...sources) + 1;
    // A sentence ending inside emphasis or a link label keeps the markup that closes it.
    while (end < markdown.length && CLOSING_MARKUP.test(markdown.charAt(end))) end++;
    sentences.push({ start: Math.min(...sources), end });
  }
  const tail = sentences.at(-1);
  if (settled && tail) sentences[sentences.length - 1] = { ...tail, end: markdown.length };
  return sentences;
}
