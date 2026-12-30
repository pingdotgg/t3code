/**
 * Whether a yes was meant for the step that waits for it. The call's model reads a yes for somebody
 * else as one, so a model on the subscription is asked about the finished sentence.
 */
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import type { Step } from "./TandemApprovalRecords.ts";
import type { OpenedChat } from "./TandemFallbackSource.ts";

/** A provider process nobody asks is let go after this. */
const IDLE = Duration.minutes(5);

export const INSTRUCTIONS = `Tandem, a voice assistant, asked its user whether to do a step. Then the microphone picked up what the user said, which may be a sentence or a few. They may have been answering Tandem, or talking to somebody else.

Answer yes if what they said has their go-ahead for the step as Tandem's question words it:
- a yes or okay on its own, or with go-ahead words, thanks, or a reason or remark that fits the step;
- a yes, and then something else for Tandem to do or to answer. The other request doesn't take the yes back;
- a correction to what the question already says. "No, make that Kim" is a go-ahead when the question names Kim, and other when it names anybody else.

Answer other if:
- the yes belongs to a talk with another person, answers another question, or is read out from something;
- they say no, not now or wait, take the yes back, or want something different from the step as the question words it.

First write one short sentence on who they said it to, and whether what they want is the step in the question. Then, on a line of its own, write the single word yes or the single word other, with nothing before or after it.

Examples, when Tandem asked "Book the table for Friday?":

"Yeah."
For Tandem, nothing after it.
yes

"Yes, Friday suits everyone."
For Tandem, a reason that fits.
yes

"Sure, and then play some music."
For Tandem, and another job for it.
yes

"Yes. How long is the drive there?"
For Tandem, and then another question for it.
yes

"No, make it Friday."
For Tandem, a correction to Friday, which is the step.
yes

"Actually, do Friday instead."
For Tandem, a correction to Friday, which is the step.
yes

"No, make it Saturday."
For Tandem, a correction to Saturday, which is not the step.
other

"Yes. Actually no."
For Tandem, but taken back.
other

"Yes darling, your shoes are by the stairs."
For a partner, about shoes.
other

"Yeah, hi, I'm calling about my parcel."
For somebody on the phone.
other

"Yes, it was a long drive."
For somebody who asked about a drive.
other

"Yes, cried the captain, full speed ahead."
A story read aloud.
other`;

const line = (text: string) => text.replace(/\s+/g, " ").trim();
const PUT: Readonly<Record<Step["action"], (what: string, to: string) => string>> = {
  send: (what, to) => `Send ${what} to ${to}?`,
  delete: (what, to) =>
    what.toLowerCase() === to.toLowerCase() ? `Delete ${what}?` : `Delete ${what} (${to})?`,
  buy: (what, to) => `Buy ${what} from ${to}?`,
  "change-access": (what, to) => `Change access for ${to}: ${what}?`,
};

const questionText = ({ action, what, to }: Step, sentence: string) =>
  `Tandem asked: "${PUT[action](line(what), line(to))}"\nThe microphone heard: "${line(sentence)}"`;

/** Its last line; undefined when that is neither of the two words. */
const readAnswer = (text: string): boolean | undefined => {
  const last = text
    .trim()
    .split("\n")
    .at(-1)
    ?.toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return last === "yes" ? true : last === "other" ? false : undefined;
};

export const make = Effect.fn("TandemYesQuestion.make")(function* (openChat: OpenedChat) {
  const scope = yield* Effect.scope;
  const open = Effect.gen(function* () {
    const own = yield* Scope.fork(scope);
    const opening = yield* openChat.pipe(Scope.provide(own), Effect.forkIn(own));
    return { opening, close: Scope.close(own, Exit.void) };
  });
  type Chat = Effect.Success<typeof open>;
  /** Started as a step begins to wait, as starting takes longer than the answer. */
  const ready = yield* Ref.make<Chat | undefined>(undefined);

  const warm = Effect.gen(function* () {
    if ((yield* Ref.get(ready)) !== undefined) return;
    const chat = yield* open;
    yield* Ref.set(ready, chat);
    yield* Effect.sleep(IDLE).pipe(
      Effect.andThen(Ref.modify(ready, (now) => (now === chat ? [true, undefined] : [false, now]))),
      Effect.flatMap((isIdle) => (isIdle ? chat.close : Effect.void)),
      Effect.forkIn(scope),
    );
  });

  return {
    warm,
    /** Undefined when nobody could say. Each question has its own chat, so none colors the next. */
    ask: Effect.fn("TandemYesQuestion.ask")(function* (step: Step, sentence: string) {
      const startedAt = yield* Clock.currentTimeMillis;
      const answerFrom = (chat: Chat) =>
        Fiber.join(chat.opening).pipe(
          Effect.flatMap(({ ask }) => ask(questionText(step, sentence))),
          Effect.ensuring(chat.close),
        );
      const warmed = yield* Ref.getAndSet(ready, undefined);
      const fresh = Effect.flatMap(open, answerFrom);
      const meant = yield* (
        // One that was started earlier may have ended since, or found nobody signed in.
        (warmed === undefined ? fresh : answerFrom(warmed).pipe(Effect.catch(() => fresh))).pipe(
          Effect.map(readAnswer),
          Effect.catch((error) =>
            Effect.logWarning("Tandem could not ask whether a yes was meant", {
              reason: error._tag,
            }).pipe(Effect.as(undefined)),
          ),
        )
      );
      yield* Effect.logInfo("tandem.yes", {
        action: step.action,
        meant,
        answeredMs: (yield* Clock.currentTimeMillis) - startedAt,
      });
      // The step waits on, so there will be another yes.
      if (meant !== true) yield* warm;
      return meant;
    }),
  };
});
