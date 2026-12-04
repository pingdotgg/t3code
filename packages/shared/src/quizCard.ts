import * as DateTime from "effect/DateTime";

export const QUIZ_CARD_TOOL_NAME = "quiz_card" as const;
export const QUESTION_CARD_TOOL_NAME = "question_card" as const;
export const MIN_CARD_REPLY_CHARS = 250;

export type CardPurpose = "opening-check" | "explain-back";

// Phrases that point at teaching earlier in this turn; refused when nothing visible was taught yet.
const POINTS_BACK =
  /\bI (?:just|already) (?:gave|defined|showed|explained|described|covered)\b|\b(?:defined|given|shown|explained) (?:just )?above\b/iu;

export function cardReplyProblem(input: {
  readonly reply: string;
  readonly source?: string;
  /** The just-answered quiz card's revealed explanation and wrong ideas: checked for copies only. */
  readonly answeredFeedback?: string;
  readonly purpose?: CardPurpose | undefined;
  readonly shownBefore: number;
  readonly shownText?: string;
  readonly numberCard?: boolean;
  /** The lesson's visible text before the learner's last message. */
  readonly earlierText?: string;
  readonly answeredCard?: boolean;
  readonly cardGraded?: boolean;
  readonly visibleSinceAnswer?: boolean;
  readonly verdict?: string | undefined;
  readonly previousText?: string | undefined;
  readonly unknownNumber?: { readonly answer: number; readonly tolerance: number };
  /** What would give the card away (`lessonCardAnswers`); a quiz's right option comes first. */
  readonly answers?: ReadonlyArray<string>;
  readonly quiz?: { readonly question: string; readonly wrongOptions: ReadonlyArray<string> };
  /** A blank card's accepted answers: checked at any length, unlike short quiz options. */
  readonly blankAnswers?: ReadonlyArray<string>;
  /** The learner's last message answered an explain-back card and nothing was saved since. */
  readonly checksExplainBack?: boolean;
}): string | undefined {
  if (input.answeredCard && !input.visibleSinceAnswer && !input.verdict?.trim()) {
    if (input.cardGraded)
      return "The card already shows right or wrong. In verdict, explain why in a line or two without repeating that judgement, then call the card again.";
    return "The learner's last message answered a card, and no verdict on it is visible; they never see your thinking. Put your verdict on that answer (right or wrong, and why, in a line or two) in verdict, then call the card again.";
  }
  if (input.unknownNumber !== undefined) {
    const numbers =
      `${input.reply}\n${input.visibleSinceAnswer ? "" : (input.verdict ?? "")}\n${input.shownText ?? ""}`
        .replace(/[−–]/gu, "-")
        .replace(/(?<=\d)(?:,|\{,\})(?=\d{3}\b)/gu, "")
        .match(/-?(?:\d+(?:\.\d*)?|\.\d+)/gu)
        ?.map(Number) ?? [];
    const tolerance = Math.max(input.unknownNumber.tolerance, 1e-9);
    if (!numbers.some((number) => Math.abs(number - input.unknownNumber!.answer) <= tolerance)) {
      return `After "I don't know", work that card's own answer out step by step in visible text${input.visibleSinceAnswer ? "" : " or verdict"} first, ending with its result as a plain decimal (like 1500 or 0.94), before showing a new card.`;
    }
  }
  if (input.purpose === undefined && input.shownBefore === 0 && POINTS_BACK.test(input.reply))
    return "Your reply points back to something, but nothing has been taught visibly since the learner's last message, and they never see your thinking or tool output. Write those facts out in reply, defining each term, then call the card again.";
  const answers = input.answers ?? [];
  if (input.checksExplainBack && input.purpose === undefined && answers.length === 0)
    return "Their last answer was an explain-back you didn't save, so this card checks your correction, which is printed right above it. Make the check one the app can verify isn't copied: a quiz_card, or a question_card with number or blanks, on a new case whose answer isn't in your verdict, reply or text above.";
  const lead = `${input.verdict ?? ""}\n${input.reply}`;
  const shown = `${lead}\n${input.source ?? ""}\n${input.answeredFeedback ?? ""}\n${input.shownText ?? ""}`;
  // A number may come from the message before the learner's answer; a named idea only from this turn.
  const answerAppears = answers.some((answer) =>
    /\d/u.test(answer)
      ? numericAnswerAppears(shown, input.previousText, answer)
      : (answer.trim().split(/\s+/u).length >= 3 || input.blankAnswers?.includes(answer)) &&
        statesAnswer(shown, answer),
  );
  if (answerAppears || answers.some((answer) => answerIsRestated(shown, answer)))
    return "The answer is stated just above; pose a new case that needs one more step.";
  if (input.quiz !== undefined && answers[0] !== undefined) {
    const pair = (option: string) => {
      const parts = option.split(/;|, (?=\p{L})/u);
      return parts.length === 2 && parts.every((part) => /\d/u.test(part));
    };
    if (
      pair(answers[0]) &&
      input.quiz.wrongOptions.some(pair) &&
      [...answers[0].matchAll(/-?(?:\d+(?:\.\d*)?|\.\d+)/gu)].every(([number]) =>
        numericAnswerAppears(shown, input.previousText, number),
      )
    )
      return "This quiz only asks which case gets which outcome, and the text above states each outcome. Ask about one case whose outcome needs a step the text doesn't do.";
    if (leadPicksOption(shown, input.quiz.question, answers[0], input.quiz.wrongOptions))
      return "The text right above this card points to its right option and to none of the others, so it can be picked by matching words. Teach the idea without pointing at one option, or ask a case that needs a step the text doesn't do.";
  }
  if (input.purpose !== undefined) return undefined;
  if (input.numberCard) {
    const shownEquations = new Set(
      generalEquations(`${input.shownText ?? ""}\n${input.earlierText ?? ""}`),
    );
    if (generalEquations(input.reply).some((equation) => shownEquations.has(equation)))
      return "This number card's reply restates a formula the learner has already seen, so the card is plug-in arithmetic. Leave the formula where you taught it, ask a case that needs a step it doesn't give (combine it with an earlier idea, or run it backwards), and give only the new case's facts in reply.";
    const earlierEquations = new Set(generalEquations(input.earlierText ?? ""));
    if (
      generalEquations(`${input.verdict ?? ""}\n${input.shownText ?? ""}`).some((equation) =>
        earlierEquations.has(equation),
      )
    )
      return "The learner has the formula restated right above, so a number card now is plug-in arithmetic. This turn, check the idea with a quiz_card on when or why it applies (or a question_card with blanks), without restating it. Next time, don't restate formulas already taught.";
  }
  if (input.shownBefore + input.reply.trim().length >= MIN_CARD_REPLY_CHARS) return undefined;
  return `The learner sees only real message text and this reply; thinking, plans, and anything you wrote while thinking are summarized away and never shown. ${input.visibleSinceAnswer ? "If your text above already gave your verdict on their answer, don't repeat it; if not, give it as visible text before the card." : input.cardGraded ? "The card already shows right or wrong; explain why without repeating that judgement." : "Give any verdict as visible text before the card."} This card was refused because too little visible text since their last answer teaches or sets it up (the verdict doesn't count). If this lesson already taught the idea, don't restate it: in reply, set up the new case in at least ${MIN_CARD_REPLY_CHARS - input.shownBefore} characters (the situation, what is given, how it differs from the last one), with no formula or solving steps. If it wasn't taught, teach it and why it holds without working this case. Then call the card again. If this card is the opening check or an explain-back request, set purpose instead.`;
}

function numericAnswerAppears(
  shown: string,
  previousText: string | undefined,
  answer: string,
): boolean {
  const number = answer.trim().replace(/[−–]/gu, "-");
  if (/^-?\d{1,2}$/u.test(number))
    return new RegExp(
      // A result: "= 2" after a computation, or "exactly 0"; not a given ($m = 2$) or 2t.
      `(?:[\\d)}][\\s*_$]*(?:=|≈|\\\\approx\\b)|\\b(?:exactly|equals|equal to)\\b)[\\s*_$]*${number}(?![\\d\\p{L}]|[.,]\\d)`,
      "iu",
    ).test(shown.replace(/[−–]/gu, "-"));
  return statesAnswer(`${shown}\n${previousText ?? ""}`, answer);
}

// Subscripts and commands dropped, to tell a rule ($f = \mu F_N$) from a value ($R_1 = 10$).
const bareTex = (side: string) =>
  side
    .replace(/[_^](?:\{[^{}]*\}|\\[A-Za-z]+|[\p{L}\p{N}])/gu, "")
    .replace(/\\[A-Za-z]+|\\[,;! ]|[{}\s]/gu, "");
// Subscripts and function names kept, so W_∥ = W sin θ and W_⊥ = W cos θ stay apart.
const texKey = (side: string) => side.replace(/\\(?:left|right|[,;! ])|[{}\s]/gu, "");

/** TeX equations with a letter on each side and no digit on the right, keyed for comparison. */
function generalEquations(text: string): ReadonlyArray<string> {
  return [...text.matchAll(MATH)].flatMap(([span]) => {
    const math =
      span.startsWith("$$") || span.startsWith("\\") ? span.slice(2, -2) : span.slice(1, -1);
    const sides = asRead(math).split("=");
    return sides.flatMap((left, index) => {
      const right = sides[index + 1];
      if (right === undefined) return [];
      const [bareLeft, bareRight] = [bareTex(left), bareTex(right)];
      if (!/\p{L}/u.test(bareLeft) || /[0-9]/u.test(bareRight)) return [];
      // x(t) = t² is the case's own function, not a rule.
      const argument = /^\p{L}+\((\p{L})\)$/u.exec(bareLeft)?.[1];
      return (bareRight.match(/\p{L}/gu) ?? []).some((letter) => letter !== argument)
        ? [`${texKey(left)}=${texKey(right)}`]
        : [];
    });
  });
}

// A rule the reply already wrote out, restated as the card's answer (r13 cw2).
function answerIsRestated(text: string, answer: string): boolean {
  const wanted = new Set(coverageTokens(answer));
  if (wanted.size < 4) return false;
  return text.split(/(?<=[.!?])\s+|\n{2,}/u).some((sentence) => {
    const tokens = new Set(coverageTokens(sentence));
    return [...wanted].filter((token) => tokens.has(token)).length >= 0.75 * wanted.size;
  });
}

const STOPWORDS = new Set(
  "about also after because before been could does each every from have into just less more most must only other over same should some such than that their them then there these they this those under very were what when where which while will with would your".split(
    " ",
  ),
);
// Crude word stems ("divides" meets "divide"); numbers are left to the answer check.
const stems = (text: string) =>
  new Set(
    coverageTokens(text)
      .filter((token) => !STOPWORDS.has(token) && !/\d/u.test(token))
      .map((token) => token.replace(/(?<!s)s$/u, "").slice(0, 6)),
  );

/**
 * A quiz the lead gives away by words (r13/r14 cw2, r14 math): one sentence holds the two or more
 * words only the right option has and no wrong option's own words appear, or each part of the right
 * option is stated in one sentence and no wrong option is.
 */
function leadPicksOption(
  lead: string,
  question: string,
  answer: string,
  wrongOptions: ReadonlyArray<string>,
): boolean {
  const sentences = lead.split(/(?<=[.!?])\s+|\n+/u).map(stems);
  const asked = stems(question);
  const options = [answer, ...wrongOptions];
  const ownWords = (option: string) => {
    const others = new Set(
      options.filter((other) => other !== option).flatMap((o) => [...stems(o)]),
    );
    return [...stems(option)].filter((s) => !asked.has(s) && !others.has(s));
  };
  const said = new Set(sentences.flatMap((sentence) => [...sentence]));
  const right = ownWords(answer);
  const wrong = wrongOptions.map(ownWords);
  if (
    // One own word is often a connector ("plus"); two are a real pointer.
    right.length > 1 &&
    wrong.some((words) => words.length > 0) &&
    wrong.every((words) => !words.some((s) => said.has(s))) &&
    sentences.some((sentence) => right.every((s) => sentence.has(s)))
  )
    return true;
  const parts = (option: string) =>
    option
      .split(/[,;:]|\s(?:and|but|because)\s/u)
      .map(stems)
      .filter((part) => part.size > 0);
  const stated = (option: string) =>
    parts(option).every((part) => sentences.some((s) => [...part].every((stem) => s.has(stem))));
  return (
    options.every((option) => parts(option).length > 0) &&
    stated(answer) &&
    !wrongOptions.some(stated)
  );
}

const collapse = (value: string) => value.trim().replace(/\s+/gu, " ");

// Code samples and page titles are not picture labels. Unclosed constructs run to the end so
// every pattern stays linear.
const TEX_COMMAND =
  /\\(?:frac|dfrac|sqrt|cdot|times|div|pm|approx|neq?|leq?|geq?|infty|sum|int|partial|nabla|vec|hat|bar|text|mathrm|mathbf|left|right|alpha|beta|gamma|delta|Delta|epsilon|theta|lambda|mu|pi|rho|sigma|tau|phi|psi|omega|Omega|hbar|ell|sin|cos|tan|to|rightarrow|mathbb)(?![a-z])/iu;

export function hasUnrenderedPictureMath(html: string): boolean {
  if (/<script\b/iu.test(html)) return false;
  const text = html
    .replace(/<!--[^]*?(?:-->|$)/gu, " ")
    .replace(/<(script|style|pre|code|title)\b[^]*?(?:<\/\1\s*>|$)/giu, " ")
    .replace(/<(?:"[^"]*"|'[^']*'|[^'">])*(?:>|$)/gu, " ")
    .replace(/(?<!\S)[a-z][a-z0-9+.-]{0,31}:\/\/\S*/giu, " ");
  if (TEX_COMMAND.test(text)) return true;
  if (/(?<![\p{L}\p{N}_])[a-z]_(?:[a-z0-9]{1,2}|\{[^{}]+\})(?![\p{L}\p{N}_])/iu.test(text))
    return true;
  return [...text.matchAll(/\$([^$]+)\$|\\\(([^]*?)(?:\\\)|$)|\\\[([^]*?)(?:\\\]|$)/gu)].some(
    (match) => match.slice(1).some((content) => content !== undefined && /[\\_^{]/u.test(content)),
  );
}

// Markdown emphasis marks at word edges; `v_0`, `F_N` and `2*15` keep theirs.
const withoutEmphasis = (text: string) =>
  text.replace(/(?<![\p{L}\p{N}])[*_]+|[*_]+(?![\p{L}\p{N}])/gu, "");

/** Whether `text` (HTML markup, scripts and styles ignored) states `answer` as a whole word or number. */
export function statesAnswer(text: string, answer: string): boolean {
  const wanted = collapse(withoutEmphasis(answer)).replace(/[−–]/gu, "-");
  if (wanted.length < 3) return false;
  const plain = withoutEmphasis(text)
    .replace(/[−–]/gu, "-")
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/giu, " ")
    .replace(/<[^>]*>/gu, " ")
    .replace(/&nbsp;|&#160;/giu, " ");
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${wanted.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}\\p{N}_])`,
    "iu",
  ).test(collapse(plain));
}

export function explainBackClaimsProblem(
  claims: ReadonlyArray<{ readonly claim: string; readonly holds: boolean }>,
): string | undefined {
  const wrong = claims.filter((claim) => !claim.holds).map((claim) => claim.claim.trim());
  return wrong.length === 0
    ? undefined
    : `Not saved: these claims don't hold: ${wrong.join("; ")}. Tell the learner plainly what is wrong, fix it briefly, and ask once more through question_card.`;
}

/**
 * Refuses saving an explain-back that follows another answered explain-back with no save and no
 * ordinary card answered between: it restates the correction just above. `items` is thread order.
 */
export function explainBackRetestProblem(
  items: ReadonlyArray<{ readonly id: string; readonly kind: "explain-back" | "card" | "save" }>,
  answeredIds: ReadonlySet<string>,
  lastAnsweredId: string | undefined,
): string | undefined {
  const at = items.findIndex((item) => item.id === lastAnsweredId);
  if (items[at]?.kind !== "explain-back") return undefined;
  const before = items
    .slice(0, at)
    .findLast((item) => item.kind === "save" || answeredIds.has(item.id));
  return before?.kind === "explain-back"
    ? "Not saved: their restatement follows your correction, so check the corrected idea with a new case (a quiz_card, or a question_card with number or blanks, applying it to a situation you haven't described) before saving."
    : undefined;
}

export interface QuestionCard {
  /** The tutor's reply to the learner's last answer, shown as its message text before the card. */
  readonly reply?: string;
  readonly question: string;
  readonly blanks?: ReadonlyArray<{ readonly answers: ReadonlyArray<string> }>;
  readonly number?: { readonly answer: number; readonly tolerance: number; readonly unit?: string };
  readonly picturesChecked?: true;
}

export type QuizLevel = "remember" | "understand" | "apply" | "analyse";

export interface QuizCard {
  readonly reply?: string;
  readonly answer: string;
  readonly explanation: string;
  readonly level: QuizLevel;
  readonly question: string;
  readonly wrongOptions: ReadonlyArray<{ readonly option: string; readonly wrongIdea: string }>;
  readonly picturesChecked?: true;
}

export type LessonCard = QuizCard | QuestionCard;

const MAX_ANSWER = 300;
const MAX_QUESTION = 2000;
export const MAX_REPLY = 3200;
const MAX_OPTION = 300;
const MAX_WRONG_IDEA = 500;
const MAX_EXPLANATION = 1500;
const MAX_WRONG_OPTIONS = 4;
const MIN_WRONG_OPTIONS = 2;
const MAX_CARD_BYTES = 7_000;
const MAX_BLANKS = 6;
const MAX_BLANK_ANSWERS = 4;
const MAX_BLANK_ANSWER = 100;
const MAX_NUMBER_UNIT = 40;
const LEVELS = new Set<QuizLevel>(["remember", "understand", "apply", "analyse"]);

const boundedString = (value: unknown, max: number) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max
    ? value.trim()
    : undefined;

export function foldCardReply(reply: string, source: string, verdict?: string) {
  const shownReply = verdict?.trim() ? `${verdict.trim()}\n\n${reply.trim()}` : reply.trim();
  const trimmedSource = source.trim();
  return trimmedSource === "" ? shownReply : `${shownReply}\n\nSource: ${trimmedSource}`;
}

/** The reply without paragraphs the learner already sees word for word above the card. */
export function withoutShownParagraphs(reply: string, shownText: string): string {
  const shown = collapse(shownText);
  const kept = reply
    .split(/\n{2,}/u)
    .filter((paragraph) => collapse(paragraph).length < 40 || !shown.includes(collapse(paragraph)));
  return kept.length === 0 ? reply : kept.join("\n\n");
}

/** Words of 4+ letters and tokens with a digit: what replyCoverage counts. */
export const coverageTokens = (value: string) =>
  [...value.toLocaleLowerCase().matchAll(/[\p{L}\p{N}]+(?:['.][\p{L}\p{N}]+)*/gu)]
    .map(([token]) => token)
    .filter((token) => token.length >= 4 || /\d/u.test(token));

export function replyCoverage(text: string, reply: string): number {
  const replyTokens = new Set(coverageTokens(reply));
  const textTokens = coverageTokens(text);
  return (
    textTokens.filter((token) => replyTokens.has(token)).length / Math.max(1, textTokens.length)
  );
}
// Tool output metadata sent to clients is capped at 8 KB (toolOutput.ts).
const fitsCardBytes = (card: object) =>
  new TextEncoder().encode(JSON.stringify(card)).byteLength <= MAX_CARD_BYTES;

// A reply the model sent but that doesn't fit is refused, not silently dropped.
function readReply(record: Record<string, unknown>): { reply?: string } | undefined {
  if (record.reply === undefined || (typeof record.reply === "string" && !record.reply.trim()))
    return {};
  const reply = boundedString(record.reply, MAX_REPLY);
  return reply === undefined ? undefined : { reply };
}

export function readQuestionCard(value: unknown): QuestionCard | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const question = boundedString(record.question, MAX_QUESTION);
  const reply = readReply(record);
  if (question === undefined || reply === undefined) return undefined;
  const hasBlanks = Object.hasOwn(record, "blanks");
  const hasNumber = Object.hasOwn(record, "number");
  if (hasBlanks && hasNumber) return undefined;
  if (hasBlanks) {
    if (
      !Array.isArray(record.blanks) ||
      record.blanks.length < 1 ||
      record.blanks.length > MAX_BLANKS
    ) {
      return undefined;
    }
    const blanks: Array<{ answers: string[] }> = [];
    for (const entry of record.blanks) {
      const answers =
        typeof entry === "object" && entry !== null
          ? (entry as Record<string, unknown>).answers
          : undefined;
      if (!Array.isArray(answers) || answers.length < 1 || answers.length > MAX_BLANK_ANSWERS) {
        return undefined;
      }
      const parsed = answers.map((answer) => boundedString(answer, MAX_BLANK_ANSWER));
      if (!parsed.every((answer) => answer !== undefined)) return undefined;
      blanks.push({ answers: parsed });
    }
    if ((question.match(/_{3,}/g) ?? []).length !== blanks.length) return undefined;
    const card = {
      ...reply,
      question: question.replace(/(?<!\\)\$([^$]+)\$/gu, (span, tex: string) =>
        /[\\^_{=]/u.test(tex) && !/_{3,}/u.test(tex) ? `$${tex.trim()}$` : span,
      ),
      blanks,
      ...(record.picturesChecked === true ? { picturesChecked: true as const } : {}),
    };
    return fitsCardBytes(card) ? card : undefined;
  }
  if (hasNumber) {
    if (typeof record.number !== "object" || record.number === null) return undefined;
    const number = record.number as Record<string, unknown>;
    if (
      typeof number.answer !== "number" ||
      !Number.isFinite(number.answer) ||
      typeof number.tolerance !== "number" ||
      !Number.isFinite(number.tolerance) ||
      number.tolerance < 0
    ) {
      return undefined;
    }
    // Models often send "" for a unitless number.
    const unit = typeof number.unit === "string" ? number.unit.trim() : undefined;
    if (
      (number.unit !== undefined && unit === undefined) ||
      (unit?.length ?? 0) > MAX_NUMBER_UNIT
    ) {
      return undefined;
    }
    const card = {
      ...reply,
      question,
      number: { answer: number.answer, tolerance: number.tolerance, ...(unit ? { unit } : {}) },
      ...(record.picturesChecked === true ? { picturesChecked: true as const } : {}),
    };
    return fitsCardBytes(card) ? card : undefined;
  }
  const card = {
    ...reply,
    question,
    ...(record.picturesChecked === true ? { picturesChecked: true as const } : {}),
  };
  return fitsCardBytes(card) ? card : undefined;
}

const normalizedAnswer = (value: string) => value.trim().replace(/\s+/g, " ");

// Symbols and units (m vs M, Co vs CO, mPa vs MPa) keep their case: short or mixed-case answers.
export function blankAnswerRight(
  blank: { readonly answers: ReadonlyArray<string> },
  input: string,
) {
  const answer = normalizedAnswer(input);
  return blank.answers.some((accepted) => {
    const expected = normalizedAnswer(accepted);
    return expected.length <= 2 || /.\p{Lu}/u.test(expected)
      ? expected === answer
      : expected.toLocaleLowerCase() === answer.toLocaleLowerCase();
  });
}

export function parseNumberAnswer(input: string): number | undefined {
  const trimmed = input.trim().replace(/\u2212/g, "-");
  if (trimmed.length === 0) return undefined;
  let parsed = Number(trimmed);
  if (Number.isNaN(parsed) && /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed)) {
    parsed = Number(trimmed.replace(/,/g, ""));
  } else if (Number.isNaN(parsed) && /^-?\d*,\d+$/.test(trimmed)) {
    parsed = Number(trimmed.replace(",", "."));
  }
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function numberAnswerRight(number: NonNullable<QuestionCard["number"]>, input: string) {
  const parsed = parseNumberAnswer(input);
  // Relative slack only absorbs float error such as 0.1 + 0.2.
  return (
    parsed !== undefined &&
    Math.abs(parsed - number.answer) <= number.tolerance + 1e-9 * Math.abs(number.answer)
  );
}

export function numberAnswerExpected(number: NonNullable<QuestionCard["number"]>) {
  const tolerance = number.tolerance === 0 ? "" : ` (within ${number.tolerance})`;
  return `${number.answer}${number.unit ? ` ${number.unit}` : ""}${tolerance}`;
}

export function readQuizCard(value: unknown): QuizCard | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const answer = boundedString(record.answer, MAX_ANSWER);
  const explanation = boundedString(record.explanation, MAX_EXPLANATION);
  const question = boundedString(record.question, MAX_QUESTION);
  const reply = readReply(record);
  const level = record.level;
  const wrongOptions = record.wrongOptions;
  if (
    answer === undefined ||
    reply === undefined ||
    explanation === undefined ||
    question === undefined ||
    typeof level !== "string" ||
    !LEVELS.has(level as QuizLevel) ||
    !Array.isArray(wrongOptions) ||
    wrongOptions.length < MIN_WRONG_OPTIONS ||
    wrongOptions.length > MAX_WRONG_OPTIONS
  ) {
    return undefined;
  }
  const parsed = wrongOptions.map((entry) => {
    if (typeof entry !== "object" || entry === null) return undefined;
    const item = entry as Record<string, unknown>;
    const option = boundedString(item.option, MAX_OPTION);
    const wrongIdea = boundedString(item.wrongIdea, MAX_WRONG_IDEA);
    return option === undefined || wrongIdea === undefined ? undefined : { option, wrongIdea };
  });
  if (parsed.some((entry) => entry === undefined)) return undefined;
  return {
    ...reply,
    answer,
    explanation,
    level: level as QuizLevel,
    question,
    wrongOptions: parsed as QuizCard["wrongOptions"],
    ...(record.picturesChecked === true ? { picturesChecked: true as const } : {}),
  };
}

export function quizCardProblem(card: QuizCard): string | undefined {
  const options = [card.answer, ...card.wrongOptions.map((entry) => entry.option)];
  if (
    options.some((option) => /all of the above|none of the above|\(recommended\)/i.test(option))
  ) {
    return 'Options must not contain "all of the above", "none of the above", or "(Recommended)".';
  }
  const seen = new Set<string>();
  for (const option of options) {
    const key = option.trim().toLocaleLowerCase();
    if (seen.has(key)) return "Options must be unique (ignoring case and surrounding whitespace).";
    seen.add(key);
  }
  if (!fitsCardBytes(card)) {
    return "The card is too long: shorten the reply, question, explanation or wrong ideas.";
  }
  return undefined;
}

function hashSeed(seed: string) {
  let hash = 2166136261;
  for (const char of seed) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return () => {
    hash += hash << 13;
    hash ^= hash >>> 7;
    hash += hash << 3;
    hash ^= hash >>> 17;
    hash += hash << 5;
    return (hash >>> 0) / 4294967296;
  };
}

export function shuffledQuizOptions(card: QuizCard, seed: string) {
  const random = hashSeed(seed);
  const options = [
    { option: card.answer, correct: true },
    ...card.wrongOptions.map((entry) => ({ ...entry, correct: false })),
  ];
  for (let index = options.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [options[index], options[other]] = [options[other]!, options[index]!];
  }
  return options;
}

export function quizRevealWrongIdeas(options: ReturnType<typeof shuffledQuizOptions>) {
  return options.flatMap((option) => {
    if (!("wrongIdea" in option)) return [];
    return [
      {
        option: option.option,
        label: `Wrong idea behind ${option.option}:`,
        wrongIdea: option.wrongIdea,
      },
    ];
  });
}

export function quizAnswerMessage(input: {
  readonly answer: string | null;
  readonly correct: boolean;
  readonly confidence?: number;
  readonly shownOptions: ReadonlyArray<string>;
  readonly thinking?: string;
}) {
  const thinking = input.thinking?.trim();
  const options = ` Options as shown: ${input.shownOptions.map((option, index) => `${index + 1}. "${option}"`).join("; ")}.`;
  if (input.answer === null) {
    return `Quiz answer: I don't know.${options}${thinking ? ` My thinking: ${thinking}` : ""}`;
  }
  const result = `Quiz answer: "${input.answer}", ${input.correct ? "right" : "wrong"}.`;
  const confidence = input.confidence === undefined ? "" : ` Confidence: ${input.confidence}%.`;
  return `${result}${confidence}${options}${thinking ? ` My thinking: ${thinking}` : ""}`;
}

export function blanksAnswerMessage(input: {
  readonly answers: ReadonlyArray<string>;
  readonly card: QuestionCard;
  readonly thinking?: string;
}) {
  const thinking = input.thinking?.trim();
  const results = input.answers.map((answer, index) => {
    const blank = input.card.blanks?.[index];
    return `${index + 1}. "${normalizedAnswer(answer)}", ${blank && blankAnswerRight(blank, answer) ? "right" : "wrong"}`;
  });
  return `Blanks answer: ${results.join("; ")}.${thinking ? ` My thinking: ${thinking}` : ""}`;
}

export function numberAnswerMessage(input: {
  readonly answer: string;
  readonly card: QuestionCard;
  readonly thinking?: string;
}) {
  const thinking = input.thinking?.trim();
  const number = input.card.number;
  const suffix = number?.unit ? ` ${number.unit}` : "";
  const result = `Number answer: "${input.answer}${suffix}", ${number && numberAnswerRight(number, input.answer) ? "right" : "wrong"}.`;
  return `${result}${thinking ? ` My thinking: ${thinking}` : ""}`;
}

/** The grade in a `quizAnswerMessage`, so analytics can count answers without their text. */
export function quizAnswerGrade(text: string): "right" | "wrong" | "unknown" | undefined {
  if (text.startsWith("Quiz answer: I don't know.")) return "unknown";
  // shortcut: an option whose own text holds `", right.` misgrades; quote answers if counts drift.
  const graded = /^Quiz answer: ".*?", (right|wrong)\./s.exec(text)?.[1];
  return graded === "right" || graded === "wrong" ? graded : undefined;
}

export type ParsedCardAnswer =
  | { readonly kind: "skipped"; readonly label: string }
  | {
      readonly kind: "quiz";
      readonly answer: string | null;
      readonly grade: "right" | "wrong" | "unknown";
    }
  | {
      readonly kind: "blanks";
      readonly answers: ReadonlyArray<{
        readonly answer: string;
        readonly grade: "right" | "wrong";
      }>;
    }
  | {
      readonly kind: "number";
      readonly answer: string;
      readonly grade: "right" | "wrong";
    };

export function parseCardAnswer(text: string): ParsedCardAnswer | undefined {
  if (text.trim() === "I don't know." || text === CARD_SKIPPED)
    return { kind: "skipped", label: text.trim() };
  if (text.startsWith("Quiz answer: I don't know.")) {
    return { kind: "quiz", answer: null, grade: "unknown" };
  }
  const quiz = /^Quiz answer: "(.*?)", (right|wrong)\./s.exec(text);
  if (quiz) return { kind: "quiz", answer: quiz[1]!, grade: quiz[2] as "right" | "wrong" };

  const number = /^Number answer: "(.*?)", (right|wrong)\./s.exec(text);
  if (number) return { kind: "number", answer: number[1]!, grade: number[2] as "right" | "wrong" };

  const blanks = text.startsWith("Blanks answer: ")
    ? text.slice("Blanks answer: ".length)
    : undefined;
  if (!blanks) return undefined;
  const answers = [...blanks.matchAll(/\d+\. "(.*?)", (right|wrong)(?=; \d+\. "|\.)/g)].map(
    (match) => ({
      answer: match[1]!,
      grade: match[2] as "right" | "wrong",
    }),
  );
  return answers.length > 0 ? { kind: "blanks", answers } : undefined;
}

export function cardAnswerVerdictLength(text: string) {
  const trimmed = text.trimStart();
  const paragraphEnd = trimmed.indexOf("\n\n");
  return paragraphEnd === -1 ? text.length : text.length - trimmed.length + paragraphEnd;
}

// The card's item id rides in the answer text so every client, after reloads, knows which card it answered.
const CARD_ANSWER_TAG = /\n\n\(card (\S+)\)$/;

export function cardAnswerId(text: string): string | undefined {
  return CARD_ANSWER_TAG.exec(text)?.[1];
}

export function cardAnswerMessage(text: string, cardId: string) {
  return `${text}\n\n(card ${cardId})`;
}

// The shown order is for the tutor; the learner's own message hides it.
const SHOWN_OPTIONS = / Options as shown: \d+\. ".*?"(?:; \d+\. ".*?")*\./su;

function withoutShownOptions(text: string) {
  return text.replace(SHOWN_OPTIONS, "");
}

export function cardAnswerDisplayText(text: string) {
  const shown = withoutShownOptions(withoutCardAnswerTag(text));
  // Only a card's own answer carries its tag; a typed look-alike keeps its words.
  if (shown === withoutShownOptions(text)) return shown;
  if (shown.startsWith("Blanks answer: ")) {
    const thinkingAt = shown.indexOf(" My thinking:");
    const answer = thinkingAt === -1 ? shown : shown.slice(0, thinkingAt);
    const thinking = thinkingAt === -1 ? "" : shown.slice(thinkingAt);
    return answer.replace(/(\d+\. ".*?"), (right|wrong)(?=; \d+\. "|\.)/g, "$1") + thinking;
  }
  return shown.replace(/^((?:Quiz|Number) answer: ".*?"), (right|wrong)\./s, "$1.");
}

// The card shows its own grade, so the tutor's reply gives only the why (APP-173).
// One lazy scan, no repeated group: a typed "Blanks answer: …" must not backtrack.
const CARD_GRADE =
  /^(?:(?:Quiz|Number) answer: ".*?", (?:right|wrong)\.|Blanks answer: \d+\. [^\n]*?, (?:right|wrong)\.)/su;

/** The card itself shows this answer's grade: a quiz pick, number or blanks, not "I don't know" or a skip. */
export function cardAnswerGraded(text: string) {
  const answer = parseCardAnswer(text);
  return (
    answer?.kind === "blanks" ||
    (answer !== undefined && "grade" in answer && answer.grade !== "unknown")
  );
}

export function withCardGradeNote(text: string) {
  if (withoutCardAnswerTag(text) === text) return text;
  return text.replace(
    CARD_GRADE,
    "$& The card already shows the learner this grade; don't restate it.",
  );
}

export function withoutCardAnswerTag(text: string) {
  return text.replace(CARD_ANSWER_TAG, "");
}

function epochMillis(value: unknown) {
  if (DateTime.isDateTime(value)) return DateTime.toEpochMillis(value);
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value) || 0;
  return 0;
}

const CARD_SKIPPED = "Skipped.";

export function answeredCardAnswers(
  messages: Iterable<{
    readonly role: string;
    readonly text: string;
    readonly id?: string;
    readonly createdAt?: unknown;
  }>,
  closedCardIds: Iterable<string> = [],
): ReadonlyMap<string, string> {
  // Card replies are appended to the projection last, so restore time order.
  const chronological = [...messages]
    .map((message, index) => ({ message, index, at: epochMillis(message.createdAt) }))
    .sort((left, right) => left.at - right.at || left.index - right.index)
    .map(({ message }) => message);
  const answers = new Map<string, string>();
  const isCardReply = (message: (typeof chronological)[number]) =>
    message.role === "assistant" && message.id?.endsWith(":reply") === true;
  const isFreeMessage = (message: (typeof chronological)[number]) =>
    message.role === "user" && !CARD_ANSWER_TAG.test(message.text);
  for (const message of chronological) {
    const match = message.role === "user" ? CARD_ANSWER_TAG.exec(message.text) : null;
    if (match !== null) answers.set(match[1]!, message.text.slice(0, match.index));
  }
  // A newer card after a message that answered no card closes the cards left open before it.
  const lastCard = chronological.findLastIndex(isCardReply);
  const cutoff = chronological.slice(0, lastCard).findLastIndex(isFreeMessage);
  for (const message of chronological.slice(0, Math.max(cutoff, 0))) {
    const id = isCardReply(message) ? message.id!.slice(0, -":reply".length) : undefined;
    if (id !== undefined && !answers.has(id)) answers.set(id, CARD_SKIPPED);
  }
  for (const id of closedCardIds) answers.set(id, CARD_SKIPPED);
  return answers;
}

/** Tutors sometimes tag a picture's forCard with the card's bare native tool id. */
export function isCardAnswered(answers: ReadonlyMap<string, string>, cardId: string) {
  return (
    answers.has(cardId) || [...answers.keys()].some((id) => id.endsWith(`:native-item:${cardId}`))
  );
}

/** The item id of the newest card the learner has not answered, as the lesson shows it open. */
export function openLessonCardItemId(
  messages: ReadonlyArray<{
    readonly role: string;
    readonly text: string;
    readonly id?: string;
    readonly createdAt?: unknown;
  }>,
): string | undefined {
  const answered = answeredCardAnswers(messages);
  const newest = messages
    .filter((message) => message.role === "assistant" && message.id?.endsWith(":reply") === true)
    .reduce<(typeof messages)[number] | undefined>(
      (latest, message) =>
        latest === undefined || epochMillis(message.createdAt) >= epochMillis(latest.createdAt)
          ? message
          : latest,
      undefined,
    );
  const id = newest?.id?.slice(0, -":reply".length);
  return id === undefined || answered.has(id) ? undefined : id;
}

/** What would give a card away: a quiz's right option, a number card's number, a blank's answers. */
export function lessonCardAnswers(card: LessonCard): ReadonlyArray<string> {
  if ("answer" in card) return [card.answer];
  return [
    ...(card.number === undefined
      ? []
      : [
          String(card.number.answer),
          ...(card.number.unit ? [`${card.number.answer} ${card.number.unit}`] : []),
        ]),
    ...(card.blanks ?? []).flatMap((blank) => blank.answers),
  ];
}

/** A word a card lists as new to the learner, with its meaning in plain words. */
export interface CardTerm {
  readonly term: string;
  readonly meaning: string;
}

const MARKS = '[*_`$"\u201c\u201d]*';
const wordLike = (term: string) =>
  /^[\p{Script=Latin}\p{N}]/u.test(term) && /[\p{Script=Latin}\p{N}]$/u.test(term);
// Plurals share a stem (logits, logit). Symbols match after kΩ's k or 10's 0, never inside μF.
const termAt = (term: string) => {
  if (term === "<" || term === ">")
    return `(?<=[\\p{L}\\p{N}_)}][ \\t]+)${term}(?=[ \\t]+[-+−]?[\\p{L}\\p{N}_(])`;
  if (term === "°") return "°(?![CFK])";
  if (term === "exp") return "(?<![\\p{L}\\p{N}_./\\\\-])exp(?=\\s*(?:\\\\left\\s*)?[({])";
  const stem = term.replace(/(?<=\p{L}{3})(?<![siu])s$/u, "");
  const escaped = stem.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
  return wordLike(stem)
    ? `(?<![\\p{L}\\p{N}_./\\\\-])${escaped}(?:e?s)?(?![\\p{L}\\p{N}_/-])`
    : `${escaped}${/\p{L}$/u.test(stem) ? "(?!\\p{L})" : ""}`;
};
const definedAt = (at: string, flags: string, text: string, meaning: string) => {
  if (
    new RegExp(
      `${at}(?:\\s+\\p{L}+)?${MARKS}\\s*(?:(?:is|are)\\s+(?:an?|the|one|how|what|when|where|any|each|every)\\s|means\\s|refers?\\s+to\\s|,\\s+(?:an?|the|which|meaning|i\\.e\\.)\\s(?!(?:and|or)\\s))` +
        `|\\(\\s*(?:the|an?|its|called)?\\s*${MARKS}${at}${MARKS}\\s*\\)` +
        `|(?:called|known\\s+as|named)\\s+(?:the\\s+|an?\\s+|its\\s+)?${MARKS}${at}`,
      flags,
    ).test(text)
  )
    return true;
  const wanted = stems(meaning);
  const labels = new RegExp(
    // exp(x): … defines exp; the short argument sits between the term and its colon.
    `${at}(?:\\([^)\\n]{0,20}\\)${MARKS}(?=\\s*[:\\u2013\\u2014]))?(?:\\s+\\p{L}+)?${MARKS}\\s*(?:\\(([^)\\n]{0,200})\\)|[:\\u2013\\u2014]\\s*([^.!?\\n]{0,200}))`,
    `g${flags}`,
  );
  return [...text.matchAll(labels)].some((match) =>
    [...stems(match[1] ?? match[2] ?? "")].some((stem) => wanted.has(stem)),
  );
};

const TEX_CHARACTERS: Record<string, string> = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  Delta: "Δ",
  epsilon: "ε",
  theta: "θ",
  lambda: "λ",
  mu: "μ",
  pi: "π",
  rho: "ρ",
  sigma: "σ",
  Sigma: "Σ",
  tau: "τ",
  phi: "φ",
  omega: "ω",
  Omega: "Ω",
  approx: "≈",
  pm: "±",
  exp: "exp",
};
// What the learner reads in rendered TeX: $V_{IH}$ as V_IH, \approx as ≈, $T<1$ as T < 1.
const asRead = (text: string) =>
  text
    .replace(MATH, (math) => math.replace(/\s*([<>])\s*/gu, " $1 "))
    .replace(/\^(?:\\circ(?![A-Za-z])|\{\\circ\})/gu, "°")
    .replace(
      /\\([A-Za-z]+)(?![A-Za-z])/gu,
      (command, name: string) => TEX_CHARACTERS[name] ?? command,
    )
    .replace(/_\{([^{}]*)\}/gu, "_$1");
const MATH = /\$\$[^]*?\$\$|\\\[[^]*?\\\]|\\\([^]*?\\\)|\$[^$\n]+?\$/gu;

// Symbols an empty map leaves unexplained (walk r15), glossed once per lesson.
const SYMBOL_TERMS: ReadonlyArray<CardTerm & { readonly when?: RegExp }> = [
  { term: "≈", meaning: "about equal to" },
  { term: "±", meaning: "plus or minus" },
  { term: "Ω", meaning: "ohms, the unit of electrical resistance; kΩ is a thousand ohms" },
  { term: "<", meaning: "less than" },
  { term: ">", meaning: "greater than" },
  { term: "°", meaning: "degrees, the unit for angles (a full turn is 360°)" },
  {
    term: "logarithm",
    meaning: "the power you raise a base to, to get a number: log₁₀ 1000 = 3 because 10³ = 1000",
  },
  {
    term: "right angle",
    meaning: "a square corner, exactly 90°",
    when: /90|°|degree|triangle|perpendicular|corner/iu,
  },
  {
    term: "exp",
    meaning:
      "a calculator button: e (about 2.718) raised to the power of the number in brackets; each +1 in that number multiplies the result by about 2.72",
  },
  {
    term: "distribution",
    meaning: "the full list of chances, one for each possible outcome, adding up to 1",
    when: /probabilit|chance|likel|softmax|token/iu,
  },
  {
    term: "the update",
    meaning: "the training step that changes the model's weights",
    when: /train|rollout|reward|gradient|weight|policy/iu,
  },
];

const SENTENCE_END = /[.;!?\n](?!\d)/gu;
// The use's sentence and the one before it ("…as probabilities. That makes this distribution…").
const sentenceAt = (text: string, index: number) => {
  const ends = [...text.matchAll(SENTENCE_END)].map((end) => end.index);
  const before = ends.filter((end) => end < index);
  return text.slice((before.at(-2) ?? -1) + 1, ends.find((end) => end >= index) ?? text.length);
};

const withoutCodeOrTags = (text: string) =>
  text.replace(
    /(`+)[^]*?\1|(~{3,})[^]*?\2|<(?:pre|code)\b[^>]*>[^]*?<\/(?:pre|code)>|<!--[\s\S]*?-->|<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?>/gu,
    (span) => span.replace(/[^\n]/g, " "),
  );

/**
 * Adds a listed term's meaning after its first undefined use in the reply, or on a line below it when
 * that use is in TeX or code or the term isn't in the reply. `around` is the text with the card;
 * `earlier` is the lesson before the learner's last message. Text above can land after the card.
 */
export function withTermMeanings(input: {
  readonly reply: string;
  readonly terms: ReadonlyArray<CardTerm>;
  readonly around: string;
  readonly answers: ReadonlyArray<string>;
  readonly earlier?: string;
}): string {
  const lower = (value: string) => value.trim().toLocaleLowerCase();
  const answers = input.answers.map(lower).filter((answer) => answer.length >= 3);
  const shown = asRead(withoutCodeOrTags(`${input.around}\n${input.reply}`));
  const symbols = SYMBOL_TERMS.filter(
    (symbol) =>
      // A sense word counts only with its sense's words nearby ("power distribution" is not a probability one).
      [
        ...shown.matchAll(new RegExp(termAt(symbol.term), wordLike(symbol.term) ? "giu" : "gu")),
      ].some(
        ({ index }) => symbol.when === undefined || symbol.when.test(sentenceAt(shown, index)),
      ) && !input.terms.some((listed) => lower(listed.term) === lower(symbol.term)),
  );
  const above = asRead(`${input.earlier ?? ""}\n${input.around}`);
  const replyProse = withoutCodeOrTags(input.reply);
  const original = `${above}\n${asRead(input.reply)}`;
  const originalProse = withoutCodeOrTags(original);
  let reply = input.reply;
  const insertions: Array<{ at: number; text: string }> = [];
  const lines: Array<string> = [];
  for (const { term, meaning } of [...input.terms, ...symbols]) {
    const name = term.trim();
    const plain = meaning.trim().replace(/[.\s]+$/u, "");
    if (name === "" || plain === "") continue;
    const meaningTokens = new Set(coverageTokens(plain));
    const leaks = (answer: string) => {
      const tokens = coverageTokens(answer);
      const shared = tokens.filter((token) => meaningTokens.has(token)).length;
      return lower(plain).includes(answer) || (shared >= 2 && shared / tokens.length >= 0.5);
    };
    if (answers.some((answer) => lower(name).includes(answer) || leaks(answer))) continue;
    // "Theta (θ)" is also written theta or θ.
    const named = /^(.+?)\s*\((.+)\)$/u.exec(name);
    const names = [name, ...(named === null ? [] : [named[1]!, named[2]!])];
    const at = `(?:${names.map(termAt).join("|")})`;
    // Greek and symbol names keep their case: Ω is not ω, μ is not the micro sign µ.
    const flags = names.some(wordLike) ? "iu" : "u";
    const builtIn = symbols.some((symbol) => symbol.term === term);
    const text = builtIn ? originalProse : original;
    const use = new RegExp(at, flags).exec(text);
    // Most of the meaning's words right by the first use: the card already says it another way.
    const nearby =
      use === null ? "" : text.slice(Math.max(0, use.index - 100), use.index + use[0].length + 150);
    const nearbyWithoutTerm = nearby.replace(new RegExp(at, `g${flags}`), " ");
    if (
      definedAt(at, flags, text, plain) ||
      (builtIn && (text.includes(`${name}: ${plain}.`) || text.includes(`${name} (${plain})`))) ||
      new RegExp(`\\*{1,2}${at}\\*{1,2}`, flags).test(above) ||
      (!builtIn && replyCoverage(plain, nearbyWithoutTerm) >= 0.5)
    )
      continue;
    const first = new RegExp(`${at}${MARKS}`, flags).exec(builtIn ? replyProse : input.reply);
    const before = first === null ? "" : reply.slice(0, first.index);
    const end = first === null ? 0 : first.index + first[0].length;
    const inCode = before.split("`").length % 2 === 0;
    const inMath = [...reply.matchAll(MATH)].some(
      (math) => end > math.index && end < math.index + math[0].length,
    );
    if (
      first === null ||
      inCode ||
      inMath ||
      before.split("(").length > before.split(")").length ||
      /^\s*\(/u.test(input.reply.slice(end))
    ) {
      lines.push(`${name}: ${plain}.`);
      continue;
    }
    if (insertions.some((insertion) => insertion.at === end)) continue;
    insertions.push({ at: end, text: ` (${plain})` });
  }
  for (const insertion of insertions.sort((left, right) => right.at - left.at)) {
    reply = `${reply.slice(0, insertion.at)}${insertion.text}${reply.slice(insertion.at)}`;
  }
  return lines.length === 0 ? reply : `${reply}\n\n${lines.join("\n\n")}`;
}
