import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { QuizToolkit } from "./tools.ts";
import * as QuizHandlers from "./handlers.ts";
import { shownTutorText } from "./handlers.ts";

const at = (second: number, role: string, text: string, id = `${role}-${second}`) => ({
  id,
  role,
  text,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 8, 16, 52, second)),
});

describe("quiz card reply visibility", () => {
  // Projection order from a real lesson: the queued send sits after the tutor's text,
  // and earlier card replies are appended last.
  it("counts real tutor text since the learner's last message, in time order", () => {
    const messages = [
      at(26, "user", "answer to card 1"),
      at(36, "assistant", "v".repeat(321)),
      at(31, "user", "queued send"),
      at(6, "assistant", "r".repeat(265), "toolu_1:reply"),
    ];
    expect(shownTutorText(messages).count).toBe(321);
  });

  it("keeps teaching and the learner's answer across server-created user messages", () => {
    const teaching = "t".repeat(321);
    const messages = [
      at(26, "user", "The water beads on wax.\n\n(card card-1)"),
      at(30, "assistant", "Right: wax repels water."),
      at(36, "assistant", teaching),
      {
        ...at(40, "user", "Continue the lesson.\n\n(card server-message)"),
        createdBy: "agent",
        creationSource: "server",
      },
    ];
    expect(shownTutorText(messages)).toMatchObject({
      count: teaching.length,
      answeredCard: true,
      answeredCardId: "card-1",
      answeredCardText: "The water beads on wax.",
      visibleSinceAnswer: true,
    });
  });

  it("does not count promoted thinking summaries or course outlines", () => {
    const thinking = at(
      36,
      "assistant",
      "t".repeat(300),
      "message:provider:claudeAgent:native-item:msg_011CgpYTQZCUAf5iyjZ9S6jP%3Athinking%3A1",
    );
    const outline = at(40, "assistant", "o".repeat(400), "toolu_2:outline");
    expect(shownTutorText([at(26, "user", "answer"), thinking, outline])).toMatchObject({
      count: 0,
      visibleSinceAnswer: false,
    });
    expect(
      shownTutorText([at(20, "assistant", "taught"), thinking, outline, at(50, "user", "answer")])
        .earlierText,
    ).toBe("taught");
  });

  it("does not count a verdict paragraph after a card answer", () => {
    const verdict = "v".repeat(198);
    const answer = "The water beads on wax.\n\n(card card-1)";
    expect(shownTutorText([at(26, "user", answer), at(36, "assistant", verdict)])).toMatchObject({
      count: 0,
      answeredCard: true,
      visibleSinceAnswer: true,
    });
  });

  it("does not take a status line for the verdict", () => {
    const answer = "A board is a KiCad project.\n\n(card card-1)";
    const status =
      "Checking one thing in the code: whether CW2's tasks use the new scoring scheme.";
    expect(shownTutorText([at(26, "user", answer), at(36, "assistant", status)])).toMatchObject({
      answeredCard: true,
      visibleSinceAnswer: false,
    });
    const verdict = "v".repeat(198);
    expect(
      shownTutorText([
        at(26, "user", answer),
        at(30, "assistant", status),
        at(36, "assistant", verdict),
      ]),
    ).toMatchObject({ count: status.length, visibleSinceAnswer: true });
    expect(
      shownTutorText([
        at(26, "user", answer),
        at(36, "assistant", "Let me see: yes, that's right."),
      ]),
    ).toMatchObject({ visibleSinceAnswer: true });
  });

  it("does not count a card reply as visible text after an answer", () => {
    const answer = "The water beads on wax.\n\n(card card-1)";
    expect(
      shownTutorText([at(26, "user", answer), at(30, "assistant", "teaching", "card-1:reply")]),
    ).toMatchObject({ count: "teaching".length, visibleSinceAnswer: false });
  });

  it("counts teaching after the verdict paragraph", () => {
    const verdict = "v".repeat(198);
    const teaching = "t".repeat(100);
    const answer = 'Quiz answer: "A", right.\n\n(card card-1)';
    expect(
      shownTutorText([at(26, "user", answer), at(36, "assistant", `${verdict}\n\n${teaching}`)])
        .count,
    ).toBe(teaching.length + 2);
  });

  it("subtracts a leading blank line with the verdict paragraph", () => {
    const verdict = "v".repeat(198);
    const teaching = "t".repeat(100);
    const answer = "The water beads on wax.\n\n(card card-1)";
    expect(
      shownTutorText([at(26, "user", answer), at(36, "assistant", `\n\n${verdict}\n\n${teaching}`)])
        .count,
    ).toBe(teaching.length + 2);
  });

  it("keeps counting text after a non-answer user message", () => {
    const text = "v".repeat(198);
    expect(
      shownTutorText([at(26, "user", "not a card answer"), at(36, "assistant", text)]).count,
    ).toBe(text.length);
  });

  it("counts a card reply but does not use it as the verdict", () => {
    const answer = "The water beads on wax.\n\n(card card-1)";
    const cardReply = "r".repeat(250);
    const verdict = "v".repeat(40);
    expect(
      shownTutorText([
        at(26, "user", answer),
        at(30, "assistant", cardReply, "card-1:reply"),
        at(36, "assistant", verdict),
      ]).count,
    ).toBe(cardReply.length);
  });
});

// Card replies are stored after other messages, so the second row is the projection's real order.
it.effect.each([
  {
    messages: [
      [10, "assistant", "old:reply"],
      [20, "user"],
    ],
    notice: true,
  },
  {
    messages: [
      [20, "user"],
      [10, "assistant", "old:reply"],
    ],
    notice: true,
  },
  {
    messages: [
      [20, "user"],
      [30, "assistant", "old:reply"],
    ],
    notice: false,
  },
] as const)(
  "tells the tutor when a free message supersedes the open card ($notice)",
  ({ messages, notice }) => {
    const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-handler-test"));
    const projection = McpToolAccessTestkit.idleThreadProjection(shell);
    return Effect.gen(function* () {
      const toolkit = yield* QuizToolkit;
      const result = yield* toolkit
        .handle("question_card", {
          terms: [],
          reply: "x".repeat(250),
          source: "",
          question: "What?",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(JSON.stringify(result.at(-1)?.result).includes("closed as skipped")).toBe(notice);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpToolAccess.HandlersLayer.layer(QuizHandlers.layer),
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("quiz-handler-environment"),
            requestNamespace: "quiz-handler-provider-session",
            thread: {
              threadId: ThreadId.make("quiz-handler-test"),
              providerSessionId: "quiz-handler-provider-session",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shell),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...projection,
                messages: messages.map(([time, role, id]) =>
                  role === "user"
                    ? at(time, "user", "I have another question")
                    : at(time, "assistant", "old", id),
                ),
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
      ),
    );
  },
);

it.effect("folds source into both returned card replies", () =>
  Effect.gen(function* () {
    const toolkit = yield* QuizToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(QuizHandlers.layer)),
    );
    const quizResult = yield* toolkit
      .handle("quiz_card", {
        // Meanings that would push the reply past the card cap are left out.
        terms: Array.from({ length: 8 }, (_, index) => ({
          term: `term${index}`,
          meaning: "m".repeat(190),
        })),
        reply: "x".repeat(1990),
        source: "grader/bank/compose.py; docs/grading.md is out of date",
        purpose: "opening-check",
        verdict: "That is right because the units match.",
        answer: "A",
        explanation: "Because",
        level: "apply",
        question: "Which?",
        wrongOptions: [
          { option: "B", wrongIdea: "Mistake" },
          { option: "C", wrongIdea: "Another" },
        ],
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(quizResult.at(-1)?.result).toMatchObject({
      quizCard: {
        reply: `That is right because the units match.\n\n${"x".repeat(1990)}\n\nSource: grader/bank/compose.py; docs/grading.md is out of date`,
      },
    });
    const questionResult = yield* toolkit
      .handle("question_card", {
        terms: [],
        reply: "x".repeat(250),
        source: "",
        purpose: "opening-check",
        verdict: "Right.",
        question: "Why?",
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(questionResult.at(-1)?.result).toMatchObject({
      questionCard: { reply: `Right.\n\n${"x".repeat(250)}` },
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("quiz-handler-environment"),
          requestNamespace: "quiz-handler-provider-session",
          thread: {
            threadId: ThreadId.make("quiz-handler-test"),
            providerSessionId: "quiz-handler-provider-session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getTurnItem: () => Effect.succeed({ item: null as never }),
          getThreadShell: () => {
            const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-handler-test"));
            return Effect.succeed(shell);
          },
          // The learner just answered a card and no verdict is visible, so `verdict` is required.
          getProjectThreadRecords: () => {
            const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-handler-test"));
            return Effect.succeed({
              ...McpToolAccessTestkit.idleThreadProjection(shell),
              messages: [at(26, "user", "A\n\n(card card-1)")],
            } as unknown as OrchestrationV2ThreadProjection);
          },
        }),
      ),
    ),
  ),
);

it.effect("refuses thin teaching after a verdict and picture without repeating it", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-handler-test"));
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  const messages = [
    {
      id: "assistant-old",
      role: "assistant",
      text: "It travelled 12 m.",
      createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    },
    {
      id: "user-current",
      role: "user",
      text: 'Number answer: "20 N", right.\n\n(card item-q1)',
      createdAt: DateTime.makeUnsafe("2026-01-01T00:01:00Z"),
    },
    {
      id: "assistant-current",
      role: "assistant",
      text: "Correct, 20 N. Here is the picture for that flat case.",
      createdAt: DateTime.makeUnsafe("2026-01-01T00:02:00Z"),
    },
  ] as unknown as OrchestrationV2ThreadProjection["messages"];
  return Effect.gen(function* () {
    const toolkit = yield* QuizToolkit;
    const card = {
      terms: [],
      reply: "x".repeat(250),
      source: "",
      answer: "13 m",
      explanation: "Because",
      level: "apply" as const,
      question: "Which?",
      wrongOptions: [
        { option: "other", wrongIdea: "Mistake" },
        { option: "another", wrongIdea: "Another mistake" },
      ],
    };
    const refusing = yield* toolkit
      .handle("quiz_card", {
        ...card,
        reply: "Friction matches the push it opposes, so a 20 N push means 20 N of friction.",
        answer: "20 N",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    const refused = yield* Fiber.join(refusing);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: "The answer is stated just above; pose a new case that needs one more step.",
    });

    const accepted = yield* toolkit
      .handle("quiz_card", card)
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(accepted.at(-1)?.result).toMatchObject({ quizCard: { answer: "13 m" } });

    // The tutor's message before the learner's answer is still on screen.
    const fromBefore = yield* toolkit
      .handle("quiz_card", { ...card, answer: "12 m" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(fromBefore)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });

    const commonWord = yield* toolkit
      .handle("quiz_card", { ...card, answer: "Correct" })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(commonWord.at(-1)?.result).toMatchObject({ quizCard: { answer: "Correct" } });

    const verdictAlreadyShown = yield* toolkit
      .handle("quiz_card", { ...card, verdict: "Correct, 20 N." })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(verdictAlreadyShown.at(-1)?.result).toMatchObject({ quizCard: { reply: card.reply } });

    expect(shownTutorText(messages).visibleSinceAnswer).toBe(true);
    const thinTeaching = yield* toolkit
      .handle("question_card", {
        terms: [],
        reply: "Now tilt the plank.",
        source: "",
        question: "What is the mass?",
        number: { answer: 2.5, tolerance: 0.05, unit: "kg" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(thinTeaching)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/already gave your verdict on their answer, don't repeat it/u),
    });

    // The verdict "Correct, 20 N." is on screen, so a new card answered 20 N copies it.
    const verdictNumber = yield* toolkit
      .handle("quiz_card", { ...card, reply: "x".repeat(250), answer: "20 N" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(verdictNumber)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });

    // A number card is checked with its unit too.
    const numberCard = yield* toolkit
      .handle("question_card", {
        terms: [],
        reply: "x".repeat(250),
        source: "",
        question: "Distance?",
        number: { answer: 12, tolerance: 0, unit: "m" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(numberCard)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(QuizHandlers.layer),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("quiz-handler-environment"),
          requestNamespace: "quiz-handler-provider-session",
          thread: {
            threadId: ThreadId.make("quiz-handler-test"),
            providerSessionId: "quiz-handler-provider-session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getTurnItem: () => Effect.succeed({ item: null as never }),
          getThreadShell: () => Effect.succeed(shell),
          getProjectThreadRecords: () =>
            Effect.succeed({
              ...projection,
              messages,
              turnItems: [
                {
                  type: "dynamic_tool",
                  toolName: "html_render",
                  status: "completed",
                  startedAt: DateTime.makeUnsafe("2026-01-01T00:02:01Z"),
                  output: { htmlRender: { forCard: "item-q1" } },
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
    ),
  );
});

// Walk r17 (Opus 5.5 xhigh): the verdict and teaching arrive through send_to_user, with no
// assistant message, and the card follows without `verdict`.
it.effect("counts send_to_user text as the tutor's visible text", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-handler-test"));
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  const sent =
    "**Partly right.** Dividing by the total is the last step, but with scores 2 and −2 the total is 0. Softmax first makes every score positive with exp, then divides by the total. With cat = 2, dog = 1 and car = −1: after exp, 7.39, 2.72 and 0.37; after dividing by 10.47, cat 0.705, dog 0.259 and car 0.035.";
  return Effect.gen(function* () {
    const toolkit = yield* QuizToolkit;
    const card = {
      terms: [],
      reply: "Now the model scores four tokens instead of three. " + "x".repeat(200),
      source: "",
      question: "Why does a negative score still give a positive probability?",
    };
    const accepted = yield* toolkit
      .handle("question_card", card)
      .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(accepted)).at(-1)?.result).toMatchObject({
      questionCard: { reply: card.reply },
    });

    const copied = yield* toolkit
      .handle("question_card", {
        ...card,
        question: "What probability does cat get?",
        number: { answer: 0.705, tolerance: 0.001 },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(copied)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/stated just above/u),
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(QuizHandlers.layer),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("quiz-handler-environment"),
          requestNamespace: "quiz-handler-provider-session",
          thread: {
            threadId: ThreadId.make("quiz-handler-test"),
            providerSessionId: "quiz-handler-provider-session",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getTurnItem: () => Effect.succeed({ item: null as never }),
          getThreadShell: () => Effect.succeed(shell),
          getProjectThreadRecords: () =>
            Effect.succeed({
              ...projection,
              messages: [
                at(26, "user", "I divide each score by the total of all scores.\n\n(card card-1)"),
              ],
              turnItems: [
                {
                  id: "turn-item:toolu_sent",
                  type: "dynamic_tool",
                  toolName: "mcp__t3-code__send_to_user",
                  status: "completed",
                  runId: null,
                  startedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 8, 16, 52, 30)),
                  updatedAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 8, 16, 52, 30)),
                  input: { message: sent },
                  output: { structuredContent: { sentMessage: sent } },
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
    ),
  );
});

it.effect(
  "reads the thread again before refusing, since Claude's text before a card lands late",
  () => {
    const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-handler-test"));
    const projection = McpToolAccessTestkit.idleThreadProjection(shell);
    const answer = at(26, "user", "It slows down.\n\n(card card-1)");
    const verdict = at(30, "assistant", "Half right: friction slows it, but gravity does not.");
    return Effect.gen(function* () {
      const reads = yield* Ref.make(0);
      const showCard = Effect.gen(function* () {
        const toolkit = yield* QuizToolkit;
        return yield* toolkit
          .handle("question_card", {
            terms: [],
            reply: "x".repeat(250),
            source: "",
            question: "Why?",
          })
          .pipe(Stream.unwrap, Stream.runCollect);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            McpToolAccess.HandlersLayer.layer(QuizHandlers.layer),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("quiz-handler-environment"),
              requestNamespace: "quiz-handler-provider-session",
              thread: {
                threadId: ThreadId.make("quiz-handler-test"),
                providerSessionId: "quiz-handler-provider-session",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
              client: undefined,
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 0,
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(shell),
              getProjectThreadRecords: () =>
                Ref.getAndUpdate(reads, (n) => n + 1).pipe(
                  Effect.map(
                    (n) =>
                      ({
                        ...projection,
                        messages: n === 0 ? [answer] : [answer, verdict],
                      }) as unknown as OrchestrationV2ThreadProjection,
                  ),
                ),
              getTurnItem: () => Effect.succeed({ item: null as never }),
            }),
          ),
        ),
      );
      const showing = yield* showCard.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      const shown = yield* Fiber.join(showing);
      expect(shown.at(-1)?.result).toMatchObject({ questionCard: { question: "Why?" } });
    });
  },
);

it.effect(
  "after I don't know on a number card, a new card waits for that card's worked answer",
  () => {
    const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-handler-test"));
    const projection = McpToolAccessTestkit.idleThreadProjection(shell);
    const unknown = at(26, "user", "I don't know.\n\n(card card-n)");
    let shownWorked = false;
    const numberCard = {
      type: "dynamic_tool",
      toolName: "question_card",
      output: { questionCard: { question: "Weight?", number: { answer: 50, tolerance: 0 } } },
    };
    return Effect.gen(function* () {
      const toolkit = yield* QuizToolkit;
      const ask = (verdict?: string) =>
        toolkit
          .handle("question_card", {
            terms: [],
            reply: "x".repeat(250),
            source: "",
            question: "Mass?",
            ...(verdict === undefined ? {} : { verdict }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild({ startImmediately: true }));
      const refusing = yield* ask("No problem, that's a gap.");
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(refusing)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
      const worked = yield* ask("Friction 25 N = W sin 30°, so W = 25 / 0.5 = 50 N.");
      expect((yield* Fiber.join(worked)).at(-1)?.result).toMatchObject({
        questionCard: { question: "Mass?" },
      });
      shownWorked = true;
      const inText = yield* ask();
      expect((yield* Fiber.join(inText)).at(-1)?.result).toMatchObject({
        questionCard: { question: "Mass?" },
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpToolAccess.HandlersLayer.layer(QuizHandlers.layer),
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("quiz-handler-environment"),
            requestNamespace: "quiz-handler-provider-session",
            thread: {
              threadId: ThreadId.make("quiz-handler-test"),
              providerSessionId: "quiz-handler-provider-session",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shell),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...projection,
                // One paragraph: also what the verdict check reads as the verdict.
                messages: shownWorked
                  ? [unknown, at(30, "assistant", "No problem: W = 25 / 0.5 = 50 N.")]
                  : [unknown],
              } as unknown as OrchestrationV2ThreadProjection),
            getTurnItem: ({ itemId }) =>
              Effect.succeed({
                item: (itemId === "card-n" ? numberCard : null) as never,
              }),
          }),
        ),
      ),
    );
  },
);

it.effect(
  "a check after an unsaved explain-back needs an answer the app can check (r14 cw2)",
  () => {
    const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-handler-test"));
    const projection = McpToolAccessTestkit.idleThreadProjection(shell);
    const learnerRunId = RunId.make("run:learner");
    const explained = {
      ...at(26, "user", "A dead fail caps the reward at about 0.499.\n\n(card card-e)"),
      runId: learnerRunId,
    };
    // The lesson card nudge: a server message that starts its own run.
    const nudge = {
      ...at(40, "user", "The learner has nothing to answer."),
      creationSource: "server",
      runId: RunId.make("run:nudge"),
    };
    const explainBack = {
      type: "dynamic_tool",
      toolName: "question_card",
      input: { purpose: "explain-back" },
    };
    const save = {
      type: "dynamic_tool",
      toolName: "mcp__t3-code__knowledge_map_mark_done",
      status: "completed",
      output: { content: [{ type: "text", text: '{"saved":"CW2"}' }] },
    };
    let saved = false;
    let activeRunId = learnerRunId;
    return Effect.gen(function* () {
      const toolkit = yield* QuizToolkit;
      const ask = (extra: object) =>
        toolkit
          .handle("question_card", {
            terms: [],
            verdict: "Not saved yet: a dead failure lands in 0.01 to 0.25, about 0.248 here.",
            reply: "x".repeat(250),
            source: "",
            question: "Give run A's and run B's verdict and reward.",
            ...extra,
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild({ startImmediately: true }));
      const freeText = yield* ask({});
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(freeText)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/explain-back you didn't save/u),
      });
      const copied = yield* ask({ number: { answer: 0.248, tolerance: 0.002 } });
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(copied)).at(-1)?.result).toMatchObject({ code: "invalid_request" });
      // A one-word blank printed in the correction is a copy too.
      const blank = yield* ask({
        question: "A failed dead check puts the run in the ___ band.",
        blanks: [{ answers: ["bottom"] }],
        reply: `The bottom band holds dead failures. ${"x".repeat(250)}`,
      });
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(blank)).at(-1)?.result).toMatchObject({ code: "invalid_request" });
      const newCase = yield* ask({ number: { answer: 0.4975, tolerance: 0.002 } });
      expect((yield* Fiber.join(newCase)).at(-1)?.result).toMatchObject({ questionCard: {} });
      // Saved this turn: the next card is a choice, not a check.
      saved = true;
      const afterSave = yield* ask({});
      expect((yield* Fiber.join(afterSave)).at(-1)?.result).toMatchObject({ questionCard: {} });
      // The save sits in the learner's run, not the nudge's (APP-145 review).
      activeRunId = nudge.runId;
      const afterNudge = yield* ask({});
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(afterNudge)).at(-1)?.result).toMatchObject({ questionCard: {} });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpToolAccess.HandlersLayer.layer(QuizHandlers.layer),
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("quiz-handler-environment"),
            requestNamespace: "quiz-handler-provider-session",
            thread: {
              threadId: ThreadId.make("quiz-handler-test"),
              providerSessionId: "quiz-handler-provider-session",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed({ ...shell, activeRunId }),
            getProjectThreadRecords: (_input, _fields, filter) =>
              Effect.succeed({
                ...projection,
                messages: activeRunId === learnerRunId ? [explained] : [explained, nudge],
                turnItems: saved && filter?.turnItemRunIds?.includes(learnerRunId) ? [save] : [],
              } as unknown as OrchestrationV2ThreadProjection),
            getTurnItem: ({ itemId }) =>
              Effect.succeed({ item: (itemId === "card-e" ? explainBack : null) as never }),
          }),
        ),
      ),
    );
  },
);

const pictureSpoilerTest = (tagged = false) => {
  const shell = {
    ...McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-picture-test")),
    tags: ["lesson"],
  };
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  const picture = {
    id: TurnItemId.make("picture"),
    threadId: shell.id,
    runId: shell.activeRunId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:01Z"),
    type: "dynamic_tool",
    toolName: "html_render",
    input: {},
    output: {
      htmlRender: {
        attachmentId: "picture-00000000-0000-0000-0000-000000000000-html",
        title: "Weight split",
        height: 200,
      },
    },
  };
  const axisPicture = {
    ...picture,
    id: TurnItemId.make("axis-picture"),
    output: {
      htmlRender: {
        attachmentId: "axis-00000000-0000-0000-0000-000000000000-html",
        title: "Axis labels",
        height: 200,
      },
    },
  };
  const answeredPicture = {
    ...picture,
    id: TurnItemId.make("answered-picture"),
    output: {
      htmlRender: {
        ...picture.output.htmlRender,
        forCard: "card-before",
      },
    },
  };
  let turnItems: ReadonlyArray<unknown> = [picture, axisPicture];
  const provide = () =>
    Layer.mergeAll(
      Layer.succeed(HtmlRender.HtmlRender, {
        prepare: () => Effect.die("unused"),
        publish: () => Effect.die("unused"),
        readPublished: (attachmentId: string) =>
          Effect.succeed(
            attachmentId.startsWith("axis-")
              ? '<svg><line marker-end="url(#arrow)"/><text>1 2 3</text></svg>'
              : attachmentId.startsWith("image-")
                ? '<img src="data:image/png;base64,AAAA" alt="">'
                : attachmentId.startsWith("css-")
                  ? '<div style="background:url(data:image/png;base64,AAAA)"></div>'
                  : attachmentId.startsWith("canvas-")
                    ? "<canvas></canvas><script>ctx.fillText('20 N', 0, 0)</script>"
                    : '<script>(function(){var s=document.getElementById("t3-theme");})();</script>' +
                      "<p>The split is 20 N along the slope; friction f (down the slope).</p>",
          ),
        preview: () => Effect.die("unused"),
      } as never),
      McpToolAccess.HandlersLayer.layer(QuizHandlers.layer),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("quiz-handler-environment"),
        requestNamespace: "quiz-handler-provider-session",
        thread: {
          threadId: shell.id,
          providerSessionId: "quiz-handler-provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shell),
        // Like the store: only turnItemRunIds narrows turn items.
        getProjectThreadRecords: (_input, _fields, filter) =>
          Effect.succeed({
            ...projection,
            turnItems:
              filter?.turnItemRunIds === undefined
                ? turnItems
                : turnItems.filter((item) =>
                    filter.turnItemRunIds!.includes((item as { runId: RunId }).runId),
                  ),
          } as unknown as OrchestrationV2ThreadProjection),
      }),
    );
  const card = {
    terms: [],
    reply:
      "The force split uses the ramp angle and separates the weight into components. " +
      "x".repeat(220),
    source: "",
    question: "What is the force along the slope?",
    number: { answer: 20, tolerance: 0, unit: "N" },
  };
  return Effect.gen(function* () {
    const toolkit = yield* QuizToolkit;
    if (tagged) {
      turnItems = [answeredPicture];
      const spoiled = yield* toolkit
        .handle("question_card", {
          terms: card.terms,
          reply: card.reply,
          source: card.source,
          question: "Which way does friction point? ___",
          blanks: [{ answers: ["Down the slope"] }],
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(spoiled.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("earlier picture shows"),
      });
      for (const unread of [
        { ...answeredPicture, status: "running", input: { forCard: "card-before" }, output: null },
        {
          ...answeredPicture,
          output: {
            htmlRender: { ...answeredPicture.output.htmlRender, attachmentId: "canvas-0-html" },
          },
        },
      ]) {
        for (const others of [[], [{ ...picture, status: "running", output: null }]]) {
          turnItems = others;
          const before = yield* toolkit
            .handle("question_card", card)
            .pipe(Stream.unwrap, Stream.runCollect);
          turnItems = [...others, unread];
          const after = yield* toolkit
            .handle("question_card", card)
            .pipe(Stream.unwrap, Stream.runCollect);
          expect(after.at(-1)?.result).toEqual(before.at(-1)?.result);
        }
      }
      return;
    }
    const refused = yield* toolkit
      .handle("question_card", card)
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("earlier picture shows"),
    });
    const clean = yield* toolkit
      .handle("question_card", { ...card, number: { ...card.number, answer: 30 } })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(clean.at(-1)?.result).toMatchObject({ questionCard: { picturesChecked: true } });
    // A negative answer once built an invalid /u regex and failed the call (APP-167, r15 phys).
    const negative = yield* toolkit
      .handle("question_card", { ...card, number: { ...card.number, answer: -4.9 } })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(negative.at(-1)?.result).toMatchObject({ questionCard: { picturesChecked: true } });
    const axisLabels = yield* toolkit
      .handle("question_card", {
        ...card,
        question: "How many 2 tokens are in the batch?",
        number: { answer: 4, tolerance: 0 },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(axisLabels.at(-1)?.result).toMatchObject({ questionCard: { picturesChecked: true } });
    // A one-digit answer the picture shows is too common to refuse on, but it isn't flagged.
    const shortAnswer = yield* toolkit
      .handle("question_card", {
        ...card,
        question: "How many forces act on the block?",
        number: { answer: 2, tolerance: 0 },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(shortAnswer.at(-1)?.result).toHaveProperty("questionCard");
    expect(shortAnswer.at(-1)?.result).not.toHaveProperty("questionCard.picturesChecked");
    // Only this run's pictures are checked; an earlier run's picture is not re-read.
    turnItems = [{ ...picture, runId: RunId.make("run:earlier") }];
    const earlierRun = yield* toolkit
      .handle("question_card", card)
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(earlierRun.at(-1)?.result).toMatchObject({ questionCard: {} });
    turnItems = [answeredPicture];
    const owedResult = yield* toolkit
      .handle("question_card", card)
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(owedResult.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("earlier picture shows"),
    });
    // Pictures this check can't read leave the card unflagged, so clients keep them hidden.
    for (const unread of [
      { ...picture, status: "running", output: null },
      ...["canvas-0-html", "image-0-html", "css-0-html"].map((attachmentId) => ({
        ...picture,
        output: { htmlRender: { ...picture.output.htmlRender, attachmentId } },
      })),
    ]) {
      turnItems = [unread];
      const result = yield* toolkit
        .handle("question_card", card)
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(result.at(-1)?.result).not.toHaveProperty("questionCard.picturesChecked");
      expect(result.at(-1)?.result).toHaveProperty("questionCard");
    }
  }).pipe(Effect.provide(provide()));
};

it.effect("refuses picture spoilers and flags a clean teaching picture", () =>
  pictureSpoilerTest(),
);
it.effect(
  "a picture tagged for the answered card that shows the new card's answer refuses it",
  () => pictureSpoilerTest(true),
);

it.effect("a just-answered quiz card's explanation counts as shown text", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("quiz-feedback-test"));
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  let explanation = "The box is moving up the slope, so friction points down the slope.";
  let wrongIdea = "Confuses the direction of motion with the direction of friction.";
  const ask = (reply = "x".repeat(250)) =>
    Effect.gen(function* () {
      const toolkit = yield* QuizToolkit;
      return yield* toolkit
        .handle("question_card", {
          terms: [],
          reply,
          source: "",
          verdict: "Right.",
          question: "Which direction does friction point? ___",
          blanks: [{ answers: ["Down the slope"] }],
        })
        .pipe(Stream.unwrap, Stream.runCollect);
    }).pipe(Effect.forkChild);
  return Effect.gen(function* () {
    const copied = yield* ask();
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(copied)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("answer is stated"),
    });
    explanation = "Friction opposes sliding.";
    wrongIdea = "Misses that the friction arrow points down the slope.";
    const wrongOptionFeedback = yield* ask();
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(wrongOptionFeedback)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("answer is stated"),
    });
    wrongIdea = "x".repeat(300);
    const short = yield* ask("New case.");
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(short)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("The learner sees only"),
    });
    const clean = yield* ask();
    expect((yield* Fiber.join(clean)).at(-1)?.result).toHaveProperty("questionCard");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpToolAccess.HandlersLayer.layer(QuizHandlers.layer),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("quiz-handler-environment"),
          requestNamespace: "quiz-handler-provider-session",
          thread: {
            threadId: shell.id,
            providerSessionId: "quiz-handler-provider-session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(shell),
          getProjectThreadRecords: () =>
            Effect.succeed({
              ...projection,
              messages: [at(26, "user", 'Quiz answer: "Down", right.\n\n(card card-2)')],
            } as unknown as OrchestrationV2ThreadProjection),
          getTurnItem: () =>
            Effect.succeed({
              item: {
                type: "dynamic_tool",
                toolName: "quiz_card",
                status: "completed",
                input: {},
                output: {
                  quizCard: {
                    question: "Which direction?",
                    answer: "Down",
                    explanation,
                    level: "apply",
                    wrongOptions: [
                      { option: "Up", wrongIdea },
                      { option: "Into the ramp", wrongIdea: "Confuses the two axes." },
                    ],
                  },
                },
              } as never,
            }),
        }),
      ),
    ),
  );
});
