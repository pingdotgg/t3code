import { OrchestratorMcpFailure, type RunId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  cardAnswerGraded,
  type CardPurpose,
  cardAnswerVerdictLength,
  cardAnswerId,
  cardReplyProblem,
  foldCardReply,
  type CardTerm,
  parseCardAnswer,
  quizCardProblem,
  readQuestionCard,
  readQuizCard,
  withoutCardAnswerTag,
  withoutShownParagraphs,
  openLessonCardItemId,
  lessonCardAnswers,
  type LessonCard,
  MAX_REPLY,
  statesAnswer,
  withTermMeanings,
} from "@t3tools/shared/quizCard";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  lessonCardFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller, readThread } from "../../threadAccess.ts";
import { QuizToolkit } from "./tools.ts";

const QUIZ_CARD_SHOWN = `Shown to the learner as a card. Don't repeat the question or options. Draw nothing now. When they answer, your verdict comes first and must be visible: as text, or in the next card's \`verdict\`. If this turn's teaching owes a picture, give the verdict as text, then draw it (tag it with that answered card's id using forCard) before any new teaching; then end your turn. Their pick, confidence and thinking arrive as their next message. Then:
- The card shows whether it was right; say why in one or two lines. For a wrong pick, name the wrong idea that option stands for, so the lure is not learned.
- Read confidence with the verdict. Right and sure: step up a level. Right but unsure: one more item at this level. Wrong and sure: a real misconception; re-teach it, then retest the same wrong idea in a new setting. Wrong and unsure, or "don't know": a gap; a short fix is enough.
- Two right in a row with high confidence means the items are too easy: go up.`;

const QUESTION_CARD_SHOWN =
  "Shown to the learner as a card. Don't repeat the question. Draw nothing now. When they answer, your verdict comes first and must be visible: as text, or in the next card's `verdict`. If this turn's teaching owes a picture, give the verdict as text, then draw it (tag it with that answered card's id using forCard) before any new teaching; then end your turn. Their answer arrives as their next message. For blanks and numbers, the card already shows right or wrong; explain why without restating it. Grade open text strictly against the answer you wrote before asking: say plainly what holds and what is missing or wrong, never soften a wrong idea.";

// "Checking one thing in the code: …" says what the tutor is doing, not what the learner got right (APP-130).
const STATUS_LINE =
  /^(?:checking|reading|looking (?:at|into|up)|searching|opening|loading|fetching|running|let me (?:check|look|read|see))\b(?:(?!\b(?:right|wrong|correct|incorrect|yes|no)\b)[^\n])*$/iu;

// Card replies are appended after other messages and queued sends sit in delivery order, so sort by time.
export const shownTutorText = (
  messages: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly text: string;
    readonly createdAt: DateTime.Utc;
    readonly creationSource?: string;
    readonly runId?: RunId | null;
  }>,
) => {
  const ordered = messages.toSorted(
    (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
  );
  const lastUser = ordered.findLastIndex(
    (message) => message.role === "user" && message.creationSource !== "server",
  );
  const texts: string[] = [];
  let verdictPending =
    lastUser !== -1 && withoutCardAnswerTag(ordered[lastUser]!.text) !== ordered[lastUser]!.text;
  const answeredCard = verdictPending;
  const answeredCardId = lastUser === -1 ? undefined : cardAnswerId(ordered[lastUser]!.text);
  const answeredCardText =
    lastUser === -1 ? undefined : withoutCardAnswerTag(ordered[lastUser]!.text);
  const isShown = (message: (typeof ordered)[number]) =>
    message.role === "assistant" &&
    !/(?::|%3A)thinking(?::|%3A)/iu.test(message.id) &&
    !message.id.endsWith(":outline");
  const previousText = ordered.slice(0, Math.max(lastUser, 0)).findLast(isShown)?.text;
  let visibleSinceAnswer = false;
  let count = 0;
  for (const message of ordered.slice(lastUser + 1)) {
    if (!isShown(message)) continue;
    if (
      answeredCard &&
      !/:reply$/u.test(message.id) &&
      message.text.trim() !== "" &&
      !STATUS_LINE.test(message.text.trim())
    )
      visibleSinceAnswer = true;
    // The verdict doesn't count as teaching, but its text is still on screen.
    let verdictLength = 0;
    if (verdictPending && !/:reply$/u.test(message.id) && !STATUS_LINE.test(message.text.trim())) {
      verdictLength = cardAnswerVerdictLength(message.text);
      verdictPending = false;
    }
    texts.push(message.text);
    count += message.text.length - verdictLength;
  }
  return {
    text: texts.join("\n"),
    earlierText: ordered
      .slice(0, Math.max(lastUser, 0))
      .filter(isShown)
      .map((message) => message.text)
      .join("\n"),
    count,
    answeredCard,
    visibleSinceAnswer,
    answeredCardId,
    answeredCardText,
    previousText,
    // A server message (nudge, /compact) starts its own run after the learner's.
    runIdsSinceAnswer: [
      ...new Set(ordered.slice(Math.max(lastUser, 0)).flatMap((message) => message.runId ?? [])),
    ],
  };
};

// Opus teaches mostly through send_to_user, which clients show as the tutor's own text (APP-176).
const readShownTutor = readThread(undefined, ["messages", "turnItems"], {
  turnItemTypes: ["dynamic_tool"],
  turnItemStatuses: ["completed"],
}).pipe(
  Effect.map(({ projection }) => ({
    ...shownTutorText([
      ...projection.messages,
      ...projection.turnItems.flatMap((item) => {
        const text = item.type === "dynamic_tool" ? sentMessageFromToolItem(item) : undefined;
        return text === undefined
          ? []
          : [
              {
                id: item.id,
                role: "assistant",
                text,
                createdAt: item.startedAt ?? item.updatedAt,
                runId: item.runId,
              },
            ];
      }),
    ]),
    // Clients close a card left open before a free message once a newer card arrives.
    skippedCardId: (() => {
      const open = openLessonCardItemId(projection.messages);
      const reply = projection.messages.find((message) => message.id === `${open}:reply`);
      const lastUser = projection.messages
        .filter((message) => message.role === "user" && message.creationSource !== "server")
        .toSorted(
          (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
        )
        .at(-1);
      return reply !== undefined &&
        lastUser !== undefined &&
        cardAnswerId(lastUser.text) === undefined &&
        DateTime.toEpochMillis(reply.createdAt) < DateTime.toEpochMillis(lastUser.createdAt)
        ? open
        : undefined;
    })(),
  })),
  Effect.orElseSucceed(() => undefined),
);

const refuseCardProblem = Effect.fn("quiz.refuseCardProblem")(function* (input: {
  readonly reply: string;
  readonly source: string;
  readonly purpose: CardPurpose | undefined;
  readonly answers: ReadonlyArray<string>;
  readonly blankAnswers?: ReadonlyArray<string>;
  readonly numberCard?: boolean;
  readonly quiz?: { readonly question: string; readonly wrongOptions: ReadonlyArray<string> };
  readonly verdict: string | undefined;
}) {
  const check = Effect.gen(function* () {
    const shown = yield* readShownTutor;
    if (shown === undefined) return { shown, problem: undefined };
    let unknownNumber: { answer: number; tolerance: number } | undefined;
    let checksExplainBack = false;
    let feedback = "";
    const answer = parseCardAnswer(shown.answeredCardText ?? "");
    const skipped = answer?.kind === "skipped";
    const unkeyed = input.purpose === undefined && input.answers.length === 0;
    if (shown.answeredCardId !== undefined) {
      const { caller, threads } = yield* loadCaller();
      if (caller !== undefined) {
        const result = yield* threads.getTurnItem({
          threadId: caller.id,
          itemId: TurnItemId.make(shown.answeredCardId),
        });
        const item = result.item?.type === "dynamic_tool" ? result.item : undefined;
        const card = item === undefined ? undefined : lessonCardFromToolItem(item);
        if (card !== undefined && "explanation" in card)
          feedback = [card.explanation, ...card.wrongOptions.map((wrong) => wrong.wrongIdea)].join(
            "\n",
          );
        if (skipped && card !== undefined && "number" in card && card.number !== undefined)
          unknownNumber = { answer: card.number.answer, tolerance: card.number.tolerance };
        const purpose = (item?.input as { readonly purpose?: unknown } | null)?.purpose;
        if (unkeyed && !skipped && purpose === "explain-back" && caller.activeRunId) {
          const records = yield* threads.getProjectThreadRecords(
            { projectId: caller.projectId, threadId: caller.id },
            ["turnItems"],
            { turnItemRunIds: [...new Set([...shown.runIdsSinceAnswer, caller.activeRunId])] },
          );
          checksExplainBack = !records.turnItems.some(
            (turnItem) =>
              turnItem.type === "dynamic_tool" &&
              resolveT3McpToolId(turnItem.toolName) === "knowledge_map_mark_done" &&
              turnItem.status === "completed" &&
              !compactDynamicToolOutput(turnItem.output)?.isError,
          );
        }
      }
    }
    const problemInput = {
      ...input,
      shownBefore: shown.count,
      shownText: shown.text,
      answeredFeedback: feedback,
      earlierText: shown.earlierText,
      previousText: shown.previousText,
      answeredCard: shown.answeredCard,
      cardGraded: shown.answeredCard && cardAnswerGraded(shown.answeredCardText ?? ""),
      visibleSinceAnswer: shown.visibleSinceAnswer,
      checksExplainBack,
      ...(unknownNumber === undefined ? {} : { unknownNumber }),
    };
    return {
      shown,
      problem: cardReplyProblem(problemInput),
    };
  }).pipe(Effect.orElseSucceed(() => ({ shown: undefined, problem: undefined })));
  // Claude's text before a card is committed when the card's tool_use frame arrives, racing this
  // call, so look once more before refusing.
  const first = yield* check;
  const { shown, problem } =
    first.problem === undefined ? first : yield* Effect.andThen(Effect.sleep("1 second"), check);
  if (problem !== undefined) {
    return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: problem });
  }
  return shown;
});

// A verdict already shown as text isn't repeated on the card.
const shownReply = (
  input: {
    readonly reply: string;
    readonly source: string;
    readonly verdict?: string | undefined;
    readonly terms: ReadonlyArray<CardTerm>;
  },
  shown:
    | { readonly visibleSinceAnswer: boolean; readonly text: string; readonly earlierText: string }
    | undefined,
  card: LessonCard,
) => {
  const fold = (reply: string) =>
    foldCardReply(reply, input.source, shown?.visibleSinceAnswer ? undefined : input.verdict);
  const reply = withoutShownParagraphs(input.reply, shown?.text ?? "");
  const withMeanings = fold(
    withTermMeanings({
      reply,
      terms: input.terms,
      around: [shown?.text ?? "", input.verdict ?? "", card.question].join("\n"),
      earlier: shown?.earlierText ?? "",
      answers: lessonCardAnswers(card),
    }),
  );
  // Clients drop a card whose reply is over the cap, so a long card goes without the meanings.
  return withMeanings.length > MAX_REPLY ? fold(reply) : withMeanings;
};

const skippedCardNotice = (shown: { readonly skippedCardId: string | undefined } | undefined) =>
  shown?.skippedCardId === undefined
    ? undefined
    : "An older open card was closed as skipped by the learner's free message. Do not point back to that card; re-ask it as a new card if it is still needed.";

const pictureAnswers = (
  card: ReturnType<typeof readQuestionCard> | ReturnType<typeof readQuizCard>,
) => {
  if (card === undefined) return [];
  const numbers =
    card.question
      .match(/-?(?:\d+(?:\.\d*)?|\.\d+)/gu)
      ?.filter((number) => number.replace(/^-/u, "").length >= 2) ?? [];
  return [...lessonCardAnswers(card), ...numbers];
};

const THEME_BOOTSTRAP_SCRIPT =
  /<script>\(function\(\)\{var s=document\.getElementById\("t3-theme"\)[\s\S]*?<\/script>/u;

const UNREADABLE_PICTURE_CONTENT =
  /<(?:script|canvas|img|image|object|embed|iframe|video)\b|url\(\s*['"]?(?!#)/iu;

const statesShortAnswer = (text: string, answer: string) => {
  const wanted = answer.trim().replace(/[−–]/gu, "-");
  return (
    wanted.length > 0 &&
    wanted.length < 3 &&
    new RegExp(
      `(?<![\\p{L}\\p{N}_])${wanted.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}\\p{N}_])`,
      "iu",
    ).test(text.replace(/[−–]/gu, "-"))
  );
};

const stripHtmlText = (html: string) =>
  html
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/giu, " ")
    .replace(/<[^>]*>/gu, " ")
    .replace(/&nbsp;|&#160;/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();

const statesNumber = (text: string, value: string) => {
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(value)) return false;
  return new RegExp(
    // `-` needs no escape outside a class, and `\-` is an invalid escape under /u.
    `(?<![\\p{L}\\p{N}_])${value.replace(/\./gu, "\\.")}(?![\\p{L}\\p{N}_])`,
    "u",
  ).test(text.replace(/[−–]/gu, "-"));
};

const checkEarlierPictures = Effect.fn("quiz.checkEarlierPictures")(function* (
  card: ReturnType<typeof readQuestionCard> | ReturnType<typeof readQuizCard>,
) {
  const context = yield* loadCaller();
  const runId = context.caller?.activeRunId;
  if (card === undefined || context.caller === undefined) return false;
  if (runId === null || runId === undefined) return false;
  const htmlRender = yield* Effect.serviceOption(HtmlRender.HtmlRender).pipe(
    Effect.map(Option.getOrUndefined),
  );
  if (htmlRender === undefined) return false;
  const records = yield* context.threads
    .getProjectThreadRecords(
      { projectId: context.caller.projectId, threadId: context.caller.id },
      ["turnItems"],
      { turnItemRunIds: [runId] },
    )
    .pipe(Effect.orElseSucceed(() => undefined));
  if (records === undefined) return false;
  // undefined = a picture this check can't read (an animation, or one still being drawn).
  const pictures = records.turnItems.flatMap((item) => {
    if (item.type !== "dynamic_tool") return [];
    const tool = resolveT3McpToolId(item.toolName);
    if (tool !== "html_render" && tool !== "animation_render") return [];
    const reference = htmlRenderFromToolItem(item);
    const tagged =
      reference?.forCard !== undefined ||
      (item.input as { readonly forCard?: unknown } | null)?.forCard !== undefined;
    return [
      {
        reference: tool === "html_render" && item.status === "completed" ? reference : undefined,
        tagged,
      },
    ];
  });
  if (pictures.length === 0) return true;
  let checked = true;
  for (const { reference: picture, tagged } of pictures) {
    if (picture === undefined) {
      if (!tagged) checked = false;
      continue;
    }
    const html = yield* htmlRender
      .readPublished(picture.attachmentId)
      .pipe(Effect.orElseSucceed(() => undefined));
    // Script-, canvas- and image-drawn labels never reach the markup this check reads; publish
    // adds a theme bootstrap script to every page, and SVG markers use url(#id), neither draws text.
    if (
      html === undefined ||
      UNREADABLE_PICTURE_CONTENT.test(html.replace(THEME_BOOTSTRAP_SCRIPT, ""))
    ) {
      if (!tagged) checked = false;
      continue;
    }
    const text = stripHtmlText(html);
    // Single digits are axis ticks and step numbers far more often than the answer.
    const answer = pictureAnswers(card).find(
      (candidate) =>
        statesAnswer(html, candidate) ||
        (candidate.replace(/^-/u, "").length >= 2 && statesNumber(text, candidate)),
    );
    // Too short to refuse on (ticks, step numbers, symbols), but not proven absent either.
    if (
      answer === undefined &&
      lessonCardAnswers(card).some((candidate) => statesShortAnswer(text, candidate))
    ) {
      if (!tagged) checked = false;
      continue;
    }
    if (answer !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "This card is refused because an earlier picture shows its answer or one of its numbers. Ask something the picture does not show.",
      });
    }
  }
  return checked;
});

const handlers = {
  quiz_card: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const reply = foldCardReply(input.reply, input.source, input.verdict);
      const card = readQuizCard({ ...input, reply });
      const problem =
        card === undefined
          ? "Invalid quiz card: provide 2–4 wrong options and all required bounded fields."
          : quizCardProblem(card);
      if (problem !== undefined || card === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: problem ?? "Invalid quiz card.",
        });
      }
      const shown = yield* refuseCardProblem({
        reply: input.reply,
        source: input.source,
        purpose: input.purpose,
        verdict: input.verdict,
        answers: lessonCardAnswers(card),
        quiz: {
          question: card.question,
          wrongOptions: card.wrongOptions.map((wrong) => wrong.option),
        },
      });
      const picturesChecked = yield* checkEarlierPictures(card);
      return {
        quizCard: {
          ...card,
          reply: shownReply(input, shown, card),
          ...(picturesChecked === true ? { picturesChecked: true as const } : {}),
        },
        message: [QUIZ_CARD_SHOWN, skippedCardNotice(shown)].filter(Boolean).join("\n"),
      };
    }),
  ),
  question_card: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const reply = foldCardReply(input.reply, input.source, input.verdict);
      const card = readQuestionCard({ ...input, reply });
      if (card === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Invalid question card: provide a non-empty question of at most 2000 characters; for blanks, provide one entry per ___ in the question and list every accepted answer; for number, provide answer and tolerance ≥ 0; do not provide both; keep reply under 2000 characters, source under 500, and the whole card under about 7 KB.",
        });
      }
      const shown = yield* refuseCardProblem({
        reply: input.reply,
        source: input.source,
        purpose: input.purpose,
        verdict: input.verdict,
        answers: lessonCardAnswers(card),
        blankAnswers: card.blanks?.flatMap((blank) => blank.answers) ?? [],
        numberCard: card.number !== undefined,
      });
      const picturesChecked = yield* checkEarlierPictures(card);
      return {
        questionCard: {
          ...card,
          reply: shownReply(input, shown, card),
          ...(picturesChecked === true ? { picturesChecked: true as const } : {}),
        },
        message: [QUESTION_CARD_SHOWN, skippedCardNotice(shown)].filter(Boolean).join("\n"),
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof QuizToolkit.tools>;

export const layer = McpToolAccess.toLayer(QuizToolkit, handlers);

export { QUESTION_CARD_SHOWN, QUIZ_CARD_SHOWN };
