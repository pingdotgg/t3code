/**
 * The words that are not worth a decision: hesitations, a bare "ok", and Tandem's own voice picked
 * up by the microphone. They stay in the transcript, so the next decision reads them; everything
 * else is the model's to judge. The cluster call applies the same rule, so keep it the same as
 * TruSphere's ml/tandem-call/tandem_call/relevance.py.
 */
import { split, wordKey } from "./TandemTranscript.ts";

const HESITATIONS: ReadonlyArray<string> = [
  "uh",
  "um",
  "uhm",
  "umm",
  "er",
  "erm",
  "ah",
  "hmm",
  "hm",
  "mm",
  "mhm",
];
/** Answers when Tandem asked something or an approval waits, and otherwise only "I heard you". */
const ACKNOWLEDGEMENTS: ReadonlyArray<string> = [
  "yes",
  "yeah",
  "yep",
  "yup",
  "ok",
  "okay",
  "sure",
  "right",
  "alright",
  "mm",
  "mhm",
  "mhmm",
  "mmhm",
  "mmhmm",
  "uhhuh",
];
const hesitates = new Set(HESITATIONS);
const acknowledges = new Set(ACKNOWLEDGEMENTS);
/** An echo is at least this many words, with at least this share of them in what Tandem said. */
const ECHO_WORDS = 3;
const ECHO_SHARE = 0.8;
/** An echo begins while Tandem speaks, or just after: about this long a word, and this on top. */
const SPEAKING_MS_PER_WORD = 450;
const ECHO_AFTER_MS = 2_000;

/** What Tandem last told the user. */
export interface Told {
  readonly asked: boolean;
  /** The words it last said aloud, and until when an echo of them can begin. */
  readonly aloud: ReadonlyArray<string>;
  readonly echoUntil: number;
}

export const NOTHING_TOLD: Told = { asked: false, aloud: [], echoUntil: 0 };

const keysOf = (words: ReadonlyArray<string>) => words.map(wordKey);

export const tell = (
  text: string,
  how: { readonly aloud: boolean; readonly at: number },
  before: Told = NOTHING_TOLD,
): Told => {
  const asked = text.includes("?");
  if (!how.aloud) return { ...before, asked };
  const aloud = keysOf(split(text));
  return {
    asked,
    aloud,
    echoUntil: how.at + aloud.length * SPEAKING_MS_PER_WORD + ECHO_AFTER_MS,
  };
};

export interface Utterance {
  /** All its words so far. */
  readonly utterance: ReadonlyArray<string>;
  /** The end of it that is new or changed. */
  readonly fresh: ReadonlyArray<string>;
  readonly startedAt: number;
  readonly approvalWaits: boolean;
}

export const isEcho = (told: Told, input: Utterance): boolean => {
  const heard = keysOf(input.utterance);
  const said = new Set(told.aloud);
  if (
    heard.length < ECHO_WORDS ||
    input.startedAt > told.echoUntil ||
    !keysOf(input.fresh).every((key) => said.has(key))
  ) {
    return false;
  }
  // A word heard more often than Tandem said it is the user's, in the same breath as the echo.
  const repeats = input.fresh.some((_, index) => {
    const upTo = heard.slice(0, heard.length - index);
    const key = upTo.at(-1);
    const times = (words: ReadonlyArray<string>) => words.filter((word) => word === key).length;
    return times(upTo) > times(told.aloud);
  });
  if (repeats) return false;
  // "Send it to Sam" answers "Shall I send it to Sam?" in its own words.
  const answering = told.asked || input.approvalWaits;
  if (answering && !(heard[0] === told.aloud[0] && heard[1] === told.aloud[1])) return false;
  return heard.filter((key) => said.has(key)).length >= ECHO_SHARE * heard.length;
};

export const skips = (told: Told, input: Utterance): boolean => {
  const fresh = keysOf(input.fresh);
  if (fresh.length === 0) return false;
  if (isEcho(told, input)) return true;
  const answering = told.asked || input.approvalWaits;
  if (answering && fresh.some((key) => acknowledges.has(key))) return false;
  if (fresh.every((key) => hesitates.has(key))) return true;
  return (
    !answering &&
    keysOf(input.utterance).every((key) => acknowledges.has(key) || hesitates.has(key))
  );
};
