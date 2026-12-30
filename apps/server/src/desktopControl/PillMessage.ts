import { classifyPillRequest } from "./PillAnswer.ts";

/** One stage of a request that is still being spoken: drafts, then the finished words. */
export interface UtteranceRevision {
  readonly id: string;
  readonly rev: number;
  readonly final: boolean;
  /** The cluster call counted `rev`, and the Mac can count the same one. */
  readonly byCall?: boolean;
}

export const openTasks = (summary: string) => `[Open Tandem tasks:\n${summary}]`;

const requestMarker = (request: string) => `[Tandem · ${classifyPillRequest(request)}]`;

// Orchestration cannot take back a sent message, so the agent is told which request this replaces.
const REPLACES_LAST =
  "[This replaces my last message from the pill, which was sent before I finished. Act on this one.]";

const utteranceMarker = (utterance: UtteranceRevision) =>
  utterance.final
    ? `[Tandem ${utterance.id} · finished: you may now send, delete, buy or change roles]`
    : `[Tandem ${utterance.id} · draft ${utterance.rev}]`;

/**
 * A request from the pill. The message shows only what the user said; rules, open tasks and the
 * draft or finished marker travel in `agentNote`, which only the agent reads.
 */
export const pillMessage = (input: {
  readonly text: string;
  readonly utterance?: UtteranceRevision | undefined;
  readonly revises?: boolean | undefined;
  /** What the live session knows about these words that the agent has to. */
  readonly sessionNote?: string | undefined;
  /** Sent with a thread's first message; they already hold its open tasks. */
  readonly rules?: string | undefined;
  readonly tasks?: string | undefined;
}) => {
  const { text, utterance, rules, tasks, sessionNote } = input;
  const marker = requestMarker(text);
  const note = [
    ...(tasks === undefined ? [] : [openTasks(tasks)]),
    ...(rules === undefined ? [] : [rules]),
    ...(utterance === undefined
      ? [
          ...(rules === undefined ? ["[From the Tandem pill.]"] : []),
          marker,
          ...(input.revises === true ? [REPLACES_LAST] : []),
        ]
      : [`${utteranceMarker(utterance)} ${marker}`]),
    ...(sessionNote === undefined ? [] : [sessionNote]),
  ];
  return { text, context: { version: 1 as const, records: [], agentNote: note.join("\n\n") } };
};
