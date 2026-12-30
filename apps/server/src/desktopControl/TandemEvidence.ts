/**
 * Which words a decision can rest on, where its answer does not quote them: by the words it has in
 * common with what was said. Pure, and never wider than the transcript's own half minute.
 */
import type { TandemAction, TandemIntentSlip } from "@t3tools/contracts/tandemSession";

import { type Step, turnsIn } from "./TandemApprovalRecords.ts";
import { endOf, split, type Transcript, wordCount, wordKey } from "./TandemTranscript.ts";

/** They say nothing about what is meant. */
const COMMON = new Set(
  "the and for you your our her his him its not now yes can get all are was with from that this what have them they then there please okay just".split(
    " ",
  ),
);
/** With one of these, new words are about what was said before. */
const BACK = new Set(["it", "that", "this", "them", "these", "those", "same"]);
const AGAIN = new Set(["again", "another", "more", "repeat", "resend", "twice", "too", "also"]);

const telling = (text: string) =>
  split(text)
    .map(wordKey)
    .filter((key) => key.length >= 3 && !COMMON.has(key));

const saidIn = (transcript: Transcript, from: number, to: number) =>
  new Set(
    transcript.words
      .slice(Math.max(0, from - transcript.dropped), Math.max(0, to - transcript.dropped))
      .map(({ text }) => wordKey(text)),
  );

const stepText = ({ action, what, to }: Step) => `${action.replace("-", " ")} ${what} ${to}`;

/** Whether `text` is about what was said before word `stop`, and nothing said since asks for it. */
const isFinished = (transcript: Transcript, stop: number, read: number, text: string) => {
  const since = saidIn(transcript, stop, read);
  if ([...BACK, ...AGAIN].some((word) => since.has(word))) return false;
  const before = saidIn(transcript, 0, stop);
  const keys = telling(text);
  return keys.some((key) => before.has(key)) && !keys.some((key) => since.has(key));
};

/**
 * An answer without what it approves or starts on words from before Stop, up to word `stop`. It
 * read up to word `read`.
 */
export const withoutFinished = (
  answer: {
    readonly actions: ReadonlyArray<TandemAction>;
    readonly slip?: TandemIntentSlip | undefined;
  },
  transcript: Transcript,
  stop: number,
  read: number,
): typeof answer => {
  if (stop === 0) return answer;
  const silent = read <= stop;
  const finished = (text: string) => silent || isFinished(transcript, stop, read, text);
  const turnOf = turnsIn(answer.actions);
  const over = new Set<TandemAction>();
  for (const action of answer.actions) {
    if (action.kind === "start" && finished(action.goal)) over.add(action);
    if (action.kind !== "approved") continue;
    const step = turnOf(action).step;
    const quoted =
      action.words === undefined ? undefined : endOf(transcript, action.words, read)?.words;
    const isOver =
      quoted !== undefined
        ? quoted <= stop
        : finished(`${action.words ?? ""} ${step === undefined ? "" : stepText(step)}`);
    if (!isOver) continue;
    over.add(action);
    for (const asked of answer.actions) if (asked === step) over.add(asked);
  }
  const { slip } = answer;
  return {
    actions: answer.actions.filter((action) => !over.has(action)),
    slip:
      slip !== undefined && finished(`${slip.action ?? ""} ${slip.target ?? ""}`)
        ? undefined
        : slip,
  };
};

/**
 * Whether the words said after word `since` can ask for this step once more. Its recipient's name
 * alone does not: people also say it as they thank or mention them.
 */
export const asksAgain = (
  transcript: Transcript,
  since: number,
  step: Step,
  quote: string | undefined,
) => {
  const said = saidIn(transcript, since, wordCount(transcript));
  const names = new Set(split(step.to).map(wordKey));
  return (
    [...AGAIN].some((word) => said.has(word)) ||
    telling(`${step.action.replace("-", " ")} ${step.what} ${quote ?? ""}`).some(
      (key) => !names.has(key) && said.has(key),
    )
  );
};
