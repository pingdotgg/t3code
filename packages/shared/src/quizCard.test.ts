import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import {
  type CardTerm,
  answeredCardAnswers,
  cardAnswerDisplayText,
  cardAnswerGraded,
  withCardGradeNote,
  lessonCardAnswers,
  openLessonCardItemId,
  statesAnswer,
  hasUnrenderedPictureMath,
  withoutShownParagraphs,
  cardReplyProblem,
  explainBackClaimsProblem,
  explainBackRetestProblem,
  foldCardReply,
  MIN_CARD_REPLY_CHARS,
  blankAnswerRight,
  parseCardAnswer,
  blanksAnswerMessage,
  cardAnswerMessage,
  numberAnswerMessage,
  numberAnswerExpected,
  numberAnswerRight,
  quizAnswerGrade,
  quizAnswerMessage,
  quizCardProblem,
  quizRevealWrongIdeas,
  readQuizCard,
  readQuestionCard,
  parseNumberAnswer,
  shuffledQuizOptions,
  type QuizCard,
  withTermMeanings,
} from "./quizCard.ts";

const card: QuizCard = {
  reply: "The teaching this card tests.",
  answer: "High",
  explanation: "Because",
  level: "apply",
  question: "Which?",
  wrongOptions: [
    { option: "Low", wrongIdea: "Mistake" },
    { option: "Medium", wrongIdea: "Another" },
  ],
};

describe("quiz cards", () => {
  it("detects unrendered math only in static picture text", () => {
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      ["<figcaption>$F_N$</figcaption>", true],
      [String.raw`<text>\(x^2\)</text>`, true],
      [String.raw`<p>\[x_{12}\]</p>`, true],
      ["<p>$x^{2}$</p>", true],
      [String.raw`<p>$\alpha$</p>`, true],
      [String.raw`<p>\frac{1}{2}</p>`, true],
      [String.raw`<text>\theta</text>`, true],
      [String.raw`<text>\sqrt{2}</text>`, true],
      ["<text>F_N</text>", true],
      ["<text>Q_S</text>", true],
      ["<text>Q_G = Q_S = Q_E</text>", true],
      ["<p>z_i, x_{12}, x_ab</p>", true],
      ["<p>locked_kept agent_view_sha256 QSPI_SS U202.56</p>", false],
      ["<p>x_abc ax_i x_i2a x_i_more</p>", false],
      ["<p>$5 and $10</p>", false],
      ["<p>$x$</p>", false],
      [String.raw`<p data-label="$F_N$ \theta Q_S">Normal force</p>`, false],
      [String.raw`<style>.Q_S { content: '\theta $F_N$'; }</style><p>Force</p>`, false],
      [String.raw`<script>const label = '\theta $F_N$ Q_S';</script>`, false],
      ['<script src="math.js"></script><p>$F_N$ Q_S</p>', false],
      ['<SCRIPT type="module"></SCRIPT><text>Q_S</text>', false],
      ["<!-- $F_N$ Q_S --><p>Force</p>", false],
      [
        String.raw`<pre>x_1 = a_b; printf("%d\n", n); /\d+/</pre><code>\usepackage{x}</code>`,
        false,
      ],
      [String.raw`<p>C:\Users\me\temp and \\server\share</p>`, false],
      ["<title>F_N</title><p>Force</p>", false],
      ["<p>See https://example.com/a_b/x_1.png?v_2</p>", false],
      [String.raw`<text>\hbar \psi</text>`, true],
      [
        '<p>F<sub>N</sub> x<sup>2</sup> θ</p><text>Q<tspan baseline-shift="sub">S</tspan></text>',
        false,
      ],
    ];
    for (const [html, expected] of cases) {
      expect(hasUnrenderedPictureMath(html), html).toBe(expected);
    }
  });

  it("drops reply paragraphs already shown above the card, never the whole reply", () => {
    const example = "Worked example: x(t) = t⁴ gives v(t) = 4t³, so a(2 s) = 48 m/s².";
    const reply = `${example}\n\nNow run it backwards.`;
    expect(withoutShownParagraphs(reply, `Differentiate twice.\n\n${example}`)).toBe(
      "Now run it backwards.",
    );
    expect(withoutShownParagraphs(example, example)).toBe(example);
  });

  it("finds the card the lesson still shows open and spots a picture that states its answer", () => {
    const card = {
      role: "assistant",
      id: "card:reply",
      text: "",
      createdAt: "2026-01-01T00:00:02Z",
    };
    // A question typed in the lesson leaves the card open, as the app shows it.
    const asked = {
      role: "user",
      text: "wait, what is a ratio?",
      createdAt: "2026-01-01T00:00:03Z",
    };
    expect(openLessonCardItemId([card, asked])).toBe("card");
    const answer = cardAnswerMessage("20", "card");
    expect(
      openLessonCardItemId([
        card,
        { role: "user", text: answer, createdAt: "2026-01-01T00:00:04Z" },
      ]),
    ).toBeUndefined();
    const answers = lessonCardAnswers({
      question: "Ratio?",
      number: { answer: 20.09, tolerance: 0 },
    });
    // A number card with a unit: the bare number in the picture still counts.
    expect(statesAnswer("<text>about 20.09 times</text>", answers[0]!)).toBe(true);
    expect(statesAnswer("<text>about 120.09 times</text>", answers[0]!)).toBe(false);
    expect(statesAnswer("<script>ctx.arc(20.09, 4)</script><text>ramp</text>", answers[0]!)).toBe(
      false,
    );
    expect(statesAnswer("<text>0.01&nbsp;to 0.25</text>", "0.01 to 0.25")).toBe(true);
    expect(statesAnswer("<text>ticks 0 10 20</text>", "20")).toBe(false);
  });

  it("closes an unanswered card when a later card is posted after a user exchange", () => {
    expect(
      answeredCardAnswers([
        { role: "assistant", id: "old:reply", text: "old", createdAt: "2026-01-01T00:00:00Z" },
        { role: "user", text: "next", createdAt: "2026-01-01T00:01:00Z" },
        { role: "assistant", id: "new:reply", text: "new", createdAt: "2026-01-01T00:02:00Z" },
      ]).get("old"),
    ).toBe("Skipped.");
  });

  it("keeps a card open when the message before the newer card answered another card", () => {
    const replies = answeredCardAnswers([
      { role: "assistant", id: "a:reply", text: "a", createdAt: "2026-01-01T00:00:00Z" },
      { role: "assistant", id: "b:reply", text: "b", createdAt: "2026-01-01T00:00:00Z" },
      { role: "user", text: cardAnswerMessage("4", "a"), createdAt: "2026-01-01T00:01:00Z" },
      { role: "assistant", id: "c:reply", text: "c", createdAt: "2026-01-01T00:02:00Z" },
      { role: "user", text: "and now?", createdAt: "2026-01-01T00:03:00Z" },
    ]);
    expect(replies.get("a")).toBe("4");
    expect(replies.has("b")).toBe(false);
    expect(replies.has("c")).toBe(false);
  });

  it("keeps a superseded card closed after the learner speaks again", () => {
    const replies = answeredCardAnswers([
      { role: "assistant", id: "old:reply", text: "old", createdAt: "2026-01-01T00:00:00Z" },
      { role: "user", text: "just tell me", createdAt: "2026-01-01T00:01:00Z" },
      { role: "assistant", id: "new:reply", text: "new", createdAt: "2026-01-01T00:02:00Z" },
      { role: "user", text: "wait, what?", createdAt: "2026-01-01T00:03:00Z" },
    ]);
    expect(replies.get("old")).toBe("Skipped.");
    expect(parseCardAnswer(replies.get("old")!)).toEqual({ kind: "skipped", label: "Skipped." });
    expect(replies.has("new")).toBe(false);
  });

  it("keeps cards posted together open", () => {
    const replies = answeredCardAnswers([
      { role: "assistant", id: "old:reply", text: "old", createdAt: "2026-01-01T00:00:00Z" },
      { role: "assistant", id: "new:reply", text: "new", createdAt: "2026-01-01T00:00:00Z" },
      { role: "user", text: "next", createdAt: "2026-01-01T00:01:00Z" },
    ]);
    expect(replies.has("old")).toBe(false);
    expect(replies.has("new")).toBe(false);
  });

  it("closes a card from an explicit skip signal", () => {
    const answers = answeredCardAnswers(
      [{ role: "assistant", id: "pset:reply", text: "pset", createdAt: "2026-01-01T00:00:00Z" }],
      ["pset"],
    );
    expect(answers.get("pset")).toBe("Skipped.");
    expect(parseCardAnswer(answers.get("pset")!)).toEqual({ kind: "skipped", label: "Skipped." });
  });

  it("orders out-of-order projection replies by creation time", () => {
    const replies = answeredCardAnswers([
      {
        role: "assistant",
        id: "new:reply",
        text: "new",
        createdAt: DateTime.makeUnsafe("2026-01-01T00:02:00Z"),
      },
      { role: "user", text: "next", createdAt: DateTime.makeUnsafe("2026-01-01T00:01:00Z") },
      {
        role: "assistant",
        id: "old:reply",
        text: "old",
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
      },
    ]);
    expect(replies.get("old")).toBe("Skipped.");
    expect(replies.has("new")).toBe(false);
  });

  it("statesAnswer reads through Markdown emphasis", () => {
    expect(statesAnswer("friction pulls it back *down* the slope", "Down the slope")).toBe(true);
    expect(statesAnswer("friction pulls it back down the slope", "**Down** the _slope_")).toBe(
      true,
    );
    expect(statesAnswer("the start speed v_0 = 5", "v_0")).toBe(true);
    expect(statesAnswer("so 2*15 = 30", "215")).toBe(false);
  });

  it("refuses a number card when the text above restates an earlier formula", () => {
    const shownText = String.raw`Correct, and your working is the full method: find $F_N = W\cos\theta$ first, then $f=\mu F_N$.

The full recipe for a block sliding down a ramp:
1. Split the weight into $W\sin\theta$ and $W\cos\theta$.
2. Perpendicular to the slope the forces balance, so $F_N = W\cos\theta$, and then $f=\mu F_N$.
3. Along the slope, $F_{net} = W\sin\theta - f$, and then $a = F_{net}/m$.`;
    const input = {
      reply:
        "A crate weighing 50 N slides down a 37° ramp with coefficient of friction 0.5. Use g = 10 m/s², sin 37° = 0.6 and cos 37° = 0.8.",
      shownBefore: shownText.length,
      shownText,
      numberCard: true,
      answers: ["2"],
    };
    expect(cardReplyProblem(input)).toBeUndefined();
    expect(
      cardReplyProblem({
        ...input,
        earlierText: String.raw`Sliding friction is $f = \mu F_N$. With no motion into the ramp, $F_N = W\cos\theta$.`,
      }),
    ).toMatch(/formula restated right above/u);
    const earlierText = String.raw`Sliding friction is $f = \mu F_N$.`;
    expect(
      cardReplyProblem({
        ...input,
        shownText: "",
        earlierText,
        verdict: String.raw`Right: $f = \mu F_N$.`,
      }),
    ).toMatch(/formula restated right above/u);
    // The answered quiz card's own explanation is checked for copies, not as a restatement.
    expect(
      cardReplyProblem({
        ...input,
        shownText: "",
        earlierText,
        answeredFeedback: String.raw`$f = \mu F_N$`,
      }),
    ).toBeUndefined();
  });

  it("a Source line that states the answer refuses the card", () => {
    const input = { reply: "Try a new case.", shownBefore: 250, answers: ["Down the slope"] };
    expect(cardReplyProblem(input)).toBeUndefined();
    expect(
      cardReplyProblem({ ...input, source: "Diagram: friction points down the slope" }),
    ).toMatch(/answer is stated/u);
  });

  it("refuses a two-case pair quiz whose outcomes the text above states", () => {
    const input = {
      reply:
        "Same task, two runs: A saves a readable board with no tracks; B saves a file cut off mid-write.",
      shownBefore: 250,
      answers: ["A is 0.01 or more; B is exactly 0"],
      quiz: {
        question: "Which pair of rewards do runs A and B record?",
        wrongOptions: [
          "Both are exactly 0",
          "Both are 0.01 or more",
          "A is exactly 0; B is 0.01 or more",
        ],
      },
    };
    expect(cardReplyProblem(input)).toBeUndefined();
    expect(
      cardReplyProblem({
        ...input,
        shownText:
          "The gate asks whether KiCad can read the board file. If yes, even if every check fails, the dead band's formula still gives at least 0.01. If no, nothing is graded and the reward is exactly 0.",
      }),
    ).toMatch(/which case gets which outcome/u);
    expect(
      cardReplyProblem({ ...input, shownText: "There are 0 tracks and 0.01 mm gaps." }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({
        ...input,
        previousText: "The floor is 0.01.",
        shownText: "An unreadable board's reward equals 0.",
      }),
    ).toMatch(/which case gets which outcome/u);
  });

  it("requires teaching in the visible reply unless a purpose permits framing", () => {
    expect(MIN_CARD_REPLY_CHARS).toBe(250);
    expect(cardReplyProblem({ reply: "Short.", shownBefore: 0 })).toBeDefined();
    expect(cardReplyProblem({ reply: "Short.", shownBefore: 250 })).toBeUndefined();
    expect(cardReplyProblem({ reply: "x".repeat(250), shownBefore: 0 })).toBeUndefined();
    expect(
      cardReplyProblem({ reply: "Short.", purpose: "opening-check", shownBefore: 0 }),
    ).toBeUndefined();
  });
  it.each([
    [String.raw`$\vec F_{\text{net}} = m\vec a$`, true],
    [String.raw`$F_N = mg\cos\theta$`, true],
    [String.raw`$f = \mu F_N$`, true],
    [String.raw`$W\sin\theta + f = ma$`, true],
    [String.raw`$|\vec F| = \sqrt{F_x^2 + F_y^2}$`, true],
    [String.raw`$A_i = r_i - \bar r$`, true],
    [String.raw`$v_{avg} = \frac{\Delta x}{\Delta t}$`, true],
    ["$x(t) = b t^2$", true],
    ["$T = 0.7$", false],
    [String.raw`$\sin 37^\circ = 0.6$`, false],
    ["$x(t) = 4t - t^2$", false],
    [String.raw`$y(t) = t^3 - \frac{1}{4}t^4$`, false],
    ["$x(t) = t^2$", false],
    [String.raw`$\bar r = (1+1+0+0)/4 = 0.5$`, false],
    ["$Q = 0.9$", false],
    [String.raw`$R = 10\,\text{k}\Omega$`, false],
    ["$x > 0$", false],
    ["The normal force balances the part of weight pushing into the ramp.", false],
    ["F = ma", false],
    [String.raw`\(f = \mu F_N\)`, true],
    [String.raw`\[f = \mu F_N\]`, true],
    [String.raw`$$f = \mu F_N$$`, true],
  ])(
    "refuses a number reply that restates a general formula: %s (refused: %s)",
    (reply, refused) => {
      const problem = cardReplyProblem({
        reply,
        numberCard: true,
        shownBefore: 250,
        shownText: reply,
      });
      if (refused) expect(problem).toMatch(/restates a formula/u);
      else expect(problem).toBeUndefined();
    },
  );
  it("lets a number reply teach a formula first, and refuses one restated from earlier in the lesson", () => {
    const reply = String.raw`Friction is $f = \mu F_N$. A crate with $F_N = 50$ N slides on a floor with $\mu = 0.3$.`;
    expect(cardReplyProblem({ reply, numberCard: true, shownBefore: 250 })).toBeUndefined();
    expect(
      cardReplyProblem({
        reply,
        numberCard: true,
        shownBefore: 250,
        earlierText: String.raw`Friction opposes sliding: $f = \mu F_N$.`,
      }),
    ).toMatch(/restates a formula/u);
    expect(
      cardReplyProblem({
        reply: String.raw`The part into the ramp is $W_\perp = W\cos\theta$. A 2 kg block sits on a 30° ramp.`,
        numberCard: true,
        shownBefore: 250,
        shownText: String.raw`The part along the ramp is $W_\parallel = W\sin\theta$.`,
      }),
    ).toBeUndefined();
  });
  it("allows formulas outside a number reply or with an explain-back purpose", () => {
    const formula = String.raw`$f = \mu F_N$`;
    expect(
      cardReplyProblem({
        reply: formula,
        answers: ["Cannot tell"],
        quiz: { question: "Which block slides?", wrongOptions: ["Both", "Neither"] },
        shownBefore: 250,
        shownText: formula,
      }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({
        reply: formula,
        numberCard: true,
        purpose: "explain-back",
        shownBefore: 0,
        shownText: formula,
      }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({
        reply: "A new ramp has a steeper angle.",
        numberCard: true,
        verdict: formula,
        shownText: formula,
        shownBefore: 250,
      }),
    ).toBeUndefined();
  });
  it.each([
    ['Quiz answer: "High", right.', 'Quiz answer: "High".'],
    ['Quiz answer: "Low", wrong.', 'Quiz answer: "Low".'],
    [
      'Quiz answer: "High", right. Confidence: 70%. Options as shown: 1. "Low"; 2. "High". My thinking: it rises',
      'Quiz answer: "High". Confidence: 70%. My thinking: it rises',
    ],
    [
      'Quiz answer: I don\'t know. Options as shown: 1. "Low". My thinking: unsure',
      "Quiz answer: I don't know. My thinking: unsure",
    ],
    [
      'Number answer: "9.8 m/s²", right. My thinking: gravity',
      'Number answer: "9.8 m/s²". My thinking: gravity',
    ],
    [
      'Blanks answer: 1. "m", right; 2. "x", wrong. My thinking: units',
      'Blanks answer: 1. "m"; 2. "x". My thinking: units',
    ],
    [
      'Blanks answer: 1. "m", right. My thinking: 1. "x", wrong.',
      'Blanks answer: 1. "m". My thinking: 1. "x", wrong.',
    ],
    [
      "A normal message, right. My thinking: unchanged",
      "A normal message, right. My thinking: unchanged",
    ],
  ])("shows a card answer without its grade: %s", (text, expected) => {
    expect(cardAnswerDisplayText(cardAnswerMessage(text, "c-1"))).toBe(expected);
  });

  it("leaves a typed look-alike of a card answer as written", () => {
    expect(cardAnswerDisplayText('Number answer: "5", wrong. Why?')).toBe(
      'Number answer: "5", wrong. Why?',
    );
    expect(withCardGradeNote('Number answer: "5", wrong. Why?')).toBe(
      'Number answer: "5", wrong. Why?',
    );
  });

  it.each([
    [
      'Number answer: "6 V", wrong. My thinking: bigger share',
      `Number answer: "6 V", wrong. The card already shows the learner this grade; don't restate it. My thinking: bigger share`,
    ],
    [
      'Quiz answer: "Turn right.", right. Confidence: 80%.',
      `Quiz answer: "Turn right.", right. The card already shows the learner this grade; don't restate it. Confidence: 80%.`,
    ],
    [
      'Blanks answer: 1. "Ohm", right; 2. "volt", wrong.',
      `Blanks answer: 1. "Ohm", right; 2. "volt", wrong. The card already shows the learner this grade; don't restate it.`,
    ],
    [
      'Quiz answer: I don\'t know. Options as shown: 1. "A".',
      'Quiz answer: I don\'t know. Options as shown: 1. "A".',
    ],
    ["Why is it right?", "Why is it right?"],
  ])("notes a card-graded answer for the tutor: %s", (text, expected) => {
    expect(withCardGradeNote(cardAnswerMessage(text, "c-1"))).toBe(
      cardAnswerMessage(expected, "c-1"),
    );
  });

  it.each([
    ['Quiz answer: "A", wrong.', true],
    ['Number answer: "2 V", right.', true],
    ['Blanks answer: 1. "m", right; 2. "x", wrong.', true],
    ['Quiz answer: I don\'t know. Options as shown: 1. "A".', false],
    ["I don't know.", false],
    ["Skipped.", false],
    ["Why is it right?", false],
  ])("knows when the card shows the grade: %s", (text, graded) => {
    expect(cardAnswerGraded(text)).toBe(graded);
  });

  it("requires a visible verdict after an answered card", () => {
    expect(
      cardReplyProblem({
        reply: "Short.",
        purpose: "opening-check",
        shownBefore: 0,
        answeredCard: true,
        visibleSinceAnswer: false,
      }),
    ).toMatch(/no verdict/u);
    expect(
      cardReplyProblem({
        reply: "Short.",
        purpose: "opening-check",
        shownBefore: 0,
        answeredCard: true,
        visibleSinceAnswer: false,
        verdict: "That is right because the units match.",
      }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({
        reply: "Short.",
        shownBefore: 0,
        answeredCard: true,
        visibleSinceAnswer: true,
      }),
    ).toMatch(/already gave your verdict on their answer, don't repeat it/u);
    expect(
      cardReplyProblem({
        reply: "Short.",
        purpose: "opening-check",
        shownBefore: 0,
        answeredCard: true,
        cardGraded: true,
      }),
    ).toMatch(/already shows right or wrong.*explain why.*without repeating/iu);
    expect(
      cardReplyProblem({
        reply: "Short.",
        shownBefore: 0,
        answeredCard: true,
        cardGraded: true,
        visibleSinceAnswer: true,
      }),
    ).toMatch(/already gave your verdict on their answer, don't repeat it/u);
    expect(cardReplyProblem({ reply: "Short.", shownBefore: 0 })).toBeDefined();
  });
  it("refuses a reply that points back when nothing was taught visibly this turn", () => {
    const pointsBack = `Use the weights and band formulas I just gave: Q is the weighted average. ${"x".repeat(250)}`;
    expect(cardReplyProblem({ reply: pointsBack, shownBefore: 0 })).toMatch(/points back/u);
    expect(cardReplyProblem({ reply: pointsBack, shownBefore: 300 })).toBeUndefined();
    expect(
      cardReplyProblem({
        reply: `Q is the weighted average defined above. ${"x".repeat(250)}`,
        shownBefore: 0,
      }),
    ).toMatch(/points back/u);
    expect(
      cardReplyProblem({
        reply: `Recall the force diagram we drew last time. ${"x".repeat(250)}`,
        shownBefore: 0,
      }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({ reply: `I recall nothing odd. ${"x".repeat(250)}`, shownBefore: 0 }),
    ).toBeUndefined();
  });
  it("refuses answers repeated in the visible teaching", () => {
    expect(
      cardReplyProblem({
        reply: "The clearance is 3.0 mm between different mains conductors.",
        answers: ["3.0 mm"],
        shownBefore: 0,
      }),
    ).toBe("The answer is stated just above; pose a new case that needs one more step.");
    expect(
      cardReplyProblem({
        reply: "The score uses bands.",
        shownText: "The score is 0.5 reward when half the checks pass.",
        answers: ["0.5 reward"],
        shownBefore: 0,
      }),
    ).toBe("The answer is stated just above; pose a new case that needs one more step.");
    expect(
      cardReplyProblem({ reply: "The answer is A.", answers: ["A"], shownBefore: 0 }),
    ).toBeDefined();
    expect(
      cardReplyProblem({
        reply: "Friction matches the push it opposes, so a 20 N push means 20 N of friction.",
        answers: ["20 N"],
        shownBefore: 0,
      }),
    ).toBe("The answer is stated just above; pose a new case that needs one more step.");
    expect(
      cardReplyProblem({
        reply: "Right. Friction opposes the push.",
        answers: ["Right"],
        shownBefore: 250,
      }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({
        reply: "Steps:\n1. Add the forces.\n2. Divide by mass in m/s^2.\n3. Check units.",
        answers: ["3 m/s^2"],
        shownBefore: 250,
      }),
    ).toBeUndefined();
    // r14 cw2: the correction in the card's own verdict held the next answer.
    expect(
      cardReplyProblem({
        verdict:
          "Not saved yet. A dead failure lands in 0.01 to 0.25, so your run scores about 0.248.",
        reply: "The two failing bands, with the facts written out.",
        answers: ["0.248"],
        shownBefore: 250,
      }),
    ).toMatch(/stated/u);
  });
  it("refuses a quiz whose lead points only at its right option (r14)", () => {
    const quiz = (question: string, answer: string, wrongOptions: ReadonlyArray<string>) => ({
      answers: [answer],
      quiz: { question, wrongOptions },
      shownBefore: 250,
    });
    const softmax = quiz(
      "Your RL setup must keep rollout sampling at $T=1.5$ for extra exploration. Which change to the training step that computes each sampled token's probability keeps it consistent with the sampling?",
      "Divide the logits by 1.5 before softmax",
      ["Leave the logits as they are", "Multiply the logits by 1.5 before softmax"],
    );
    expect(
      cardReplyProblem({
        ...softmax,
        reply:
          "Rule: the probabilities the trainer uses for a sampled token must come from the same distribution the token was sampled from. Softmax with temperature divides logits by $T$, so the trainer has to apply the same division.",
      }),
    ).toMatch(/points to its right option/u);
    expect(
      cardReplyProblem({
        ...softmax,
        reply:
          "Rule: the trainer's probabilities must come from the same distribution the token was sampled from. Temperature reshapes that distribution, so think about which way it moved.",
      }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({
        ...quiz("What does the gate select?", "Amber lantern", ["Silver compass", "Copper anchor"]),
        reply: "Apply the selection rule to this new case.",
        shownText: "The amber lantern marks the exit.",
      }),
    ).toMatch(/points to its right option/u);
    expect(
      cardReplyProblem({
        ...quiz(
          "A task builder is packaging a routing task. A check needs a regulator's datasheet, and there's the original fully routed board. Where do these two go?",
          "Datasheet in environment/input, original board in tests/reference",
          [
            "Datasheet in tests/reference, original board in environment/input",
            "Datasheet and original board both in environment/input",
            "Datasheet and original board both in tests/reference",
          ],
        ),
        reply:
          "The build packages this as a folder. `environment/input/` holds what the agent sees: the starter files and the datasheets. `tests/` holds the verifier and a `reference/` copy of the original working board.",
      }),
    ).toMatch(/points to its right option/u);
    const checks = quiz(
      "An agent shifts header J101 3 mm to the right of its starter position, then re-routes so every net is fully joined by copper. Which single check fails?",
      "locked_kept",
      ["routing", "interface", "shorts"],
    );
    expect(
      cardReplyProblem({
        ...checks,
        reply:
          "The starter board fixes three parts in place: the headers J101 and J102 and the USB-C connector J201. `locked_kept` compares the position of those kept parts, and the board outline, against the starter.",
      }),
    ).toMatch(/points to its right option/u);
    // r13 cw2: only the right option's own words ("pass mark") sit in one sentence above.
    expect(
      cardReplyProblem({
        ...quiz(
          "An agent hands in a board that loads, is fully routed with no DRC errors, and has every pin right except a swapped USB D+ and D−. Treat `interface` as a required check. What does the run get?",
          "Reward just under the pass mark, and the run fails",
          [
            "Reward 0, and the run fails",
            "A high reward, and the run passes",
            "Reward scaled down by the share of pins wrong",
          ],
        ),
        reply:
          "- **Required:** a miss breaks a hard requirement. The run fails and reward is held at pass mark minus 0.001.\n- **Weighted:** partial credit that builds the shaped score.",
      }),
    ).toMatch(/points to its right option/u);
    // A lone shared connector ("plus") is not a pointer.
    expect(
      cardReplyProblem({
        ...quiz(
          "A masked slot sits in block 3 of an answer. Which tokens can it attend to?",
          "Blocks 1 and 2, plus all of block 3",
          ["Blocks 1 and 2 only", "Only tokens left of the slot", "Every block, including block 4"],
        ),
        reply:
          "Attention is bidirectional inside a block and causal across blocks, so a masked slot sees visible tokens on both sides within its block, plus every earlier block, clean. Later blocks are hidden.",
      }),
    ).toBeUndefined();
    // Every option taught side by side is a fair choice, and numbers are left to the answer check.
    expect(
      cardReplyProblem({
        ...checks,
        reply:
          "- `interface`: every pad carries the pin table's net name\n- `routing`: each net is joined by copper\n- `shorts`: no two nets are joined\n- `locked_kept`: the headers stay where they were",
      }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({
        ...quiz("How many tokens commit this step?", "1", ["2", "3", "0"]),
        reply: "So commits per step equal max(1, count above 0.9).",
      }),
    ).toBeUndefined();
  });
  it("checks units, unicode minus, prior text, and only substantial quiz answers", () => {
    expect(
      cardReplyProblem({
        reply: "Here is the worked result.",
        shownText: "The ratio is 20.09 times.",
        answers: ["20.09"],
        shownBefore: 0,
      }),
    ).toMatch(/stated/u);
    expect(
      cardReplyProblem({
        reply: "The result is −3.5.",
        answers: ["-3.5"],
        shownBefore: 0,
      }),
    ).toMatch(/stated/u);
    // A named idea counts only in this turn's text; a number also in the message before.
    const rule = {
      reply: "Apply the rule in this new setting.",
      answers: ["use conservation of momentum"],
      shownBefore: 250,
    };
    expect(
      cardReplyProblem({ ...rule, shownText: "The rule is use conservation of momentum." }),
    ).toMatch(/stated/u);
    expect(
      cardReplyProblem({ ...rule, previousText: "The rule is use conservation of momentum." }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({
        reply: "Try a new case.",
        previousText: "The correct answer was 0.01 to 0.25.",
        answers: ["0.01 to 0.25"],
        shownBefore: 250,
      }),
    ).toMatch(/stated/u);
    expect(
      cardReplyProblem({ reply: "Slowing down", answers: ["Slowing down"], shownBefore: 250 }),
    ).toBeUndefined();
    // A blank's one-word answer counts, unlike a short quiz option.
    expect(
      cardReplyProblem({
        reply: "The rubbing force that opposes sliding is friction.",
        answers: ["friction"],
        blankAnswers: ["friction"],
        shownBefore: 250,
      }),
    ).toMatch(/stated/u);
  });
  it.each([
    ["gets reward exactly 0.", "0", true],
    ["4/2 = 2", "2", true],
    [String.raw`$\frac{4}{2} = 2$`, "2", true],
    ["$T = 2$", "2", false],
    ["A cart of mass $m = 2$ kg is pushed by $F = 4$ N.", "2", false],
    ["$v(t) = 2t$", "2", false],
    ["a gap of 2", "2", false],
    ["4 = 20", "2", false],
    ["5/2 = 2.5", "2", false],
    ["5/2 = 2,5", "2", false],
    ["4/2 ≈ **2**", "2", true],
    [String.raw`$4/2 \approx 2$`, "2", true],
    ["equals _2_", "2", true],
    ["equal to 2", "2", true],
    ["3 − 5 = −2", "-2", true],
    ["1 – 3 = –2", "−2", true],
    ["exactly 12", "12", true],
  ])("checks short results in shown text: %s (answer %s)", (shownText, answer, refused) => {
    const input = { reply: "Try a new case.", answers: [answer], shownBefore: 250 };
    const problem = cardReplyProblem({ ...input, shownText });
    if (refused) expect(problem).toMatch(/stated just above/u);
    else expect(problem).toBeUndefined();
    expect(cardReplyProblem({ ...input, previousText: shownText })).toBeUndefined();
  });
  it("refuses a rule copied from the reply, but not one sharing only repeated words", () => {
    expect(
      cardReplyProblem({
        reply: "A required check failed, so 0.799 is a cap rather than the score it earned.",
        answers: ["A required check failed; the 0.799 is a cap, not its score"],
        shownBefore: 250,
      }),
    ).toMatch(/stated/u);
    expect(
      cardReplyProblem({
        reply: "The verifier checks wiring, and the verifier checks each part.",
        answers: ["Hold it until the verifier checks each pin's net"],
        shownBefore: 250,
      }),
    ).toBeUndefined();
  });
  it("requires and accepts a worked number answer after I don't know", () => {
    const unknownNumber = { answer: 20.09, tolerance: 0 };
    for (const visibleSinceAnswer of [false, true]) {
      const problem = cardReplyProblem({
        reply: "The ratio is about 20.",
        shownBefore: 0,
        unknownNumber,
        visibleSinceAnswer,
      });
      expect(problem).toMatch(/own answer/u);
      if (visibleSinceAnswer) expect(problem).not.toContain("or verdict");
    }
    // Once text is visible the card's verdict is dropped, so it can't carry the worked answer.
    expect(
      cardReplyProblem({
        reply: "Try another.",
        shownBefore: 0,
        unknownNumber,
        visibleSinceAnswer: true,
        verdict: "60.27 / 3 = 20.09",
      }),
    ).toMatch(/own answer/u);
    expect(
      cardReplyProblem({
        reply: "20.09 times: divide 60.27 by 3.",
        shownBefore: 250,
        unknownNumber,
      }),
    ).toBeUndefined();
    expect(
      cardReplyProblem({
        reply: "So $E = 1{,}500$ J.",
        shownBefore: 250,
        unknownNumber: { answer: 1500, tolerance: 0 },
      }),
    ).toBeUndefined();
  });
  it("blocks an explain-back retest until an ordinary card or a save intervenes", () => {
    const eb = (id: string) => ({ id, kind: "explain-back" as const });
    const answered = new Set(["eb1", "eb2", "practice"]);
    expect(explainBackRetestProblem([eb("eb1"), eb("eb2")], answered, "eb2")).toMatch(/new case/u);
    const practice = { id: "practice", kind: "card" as const };
    expect(
      explainBackRetestProblem([eb("eb1"), practice, eb("eb2")], answered, "eb2"),
    ).toBeUndefined();
    const save = { id: "save", kind: "save" as const };
    expect(explainBackRetestProblem([eb("eb1"), save, eb("eb2")], answered, "eb2")).toBeUndefined();
    // An unanswered card in between doesn't count.
    const open = { id: "open", kind: "card" as const };
    expect(explainBackRetestProblem([eb("eb1"), open, eb("eb2")], answered, "eb2")).toMatch(
      /new case/u,
    );
  });

  it.each([
    [
      "number",
      cardAnswerMessage(
        numberAnswerMessage({
          answer: "0.85",
          card: { question: "Q", number: { answer: 0.925, tolerance: 0.002, unit: "reward" } },
        }),
        "number-1",
      ),
      { kind: "number", answer: "0.85 reward", grade: "wrong" },
    ],
    [
      "quiz",
      cardAnswerMessage(
        quizAnswerMessage({
          answer: 'the "best" one',
          correct: true,
          shownOptions: ["Low", 'the "best" one', "Medium"],
        }),
        "quiz-1",
      ),
      { kind: "quiz", answer: 'the "best" one', grade: "right" },
    ],
    [
      "blanks",
      cardAnswerMessage(
        blanksAnswerMessage({
          answers: ["x", 'say "hi"'],
          card: { question: "___ + ___", blanks: [{ answers: ["x"] }, { answers: ['say "hi"'] }] },
        }),
        "blanks-1",
      ),
      {
        kind: "blanks",
        answers: [
          { answer: "x", grade: "right" },
          { answer: 'say "hi"', grade: "right" },
        ],
      },
    ],
    [
      "skipped",
      cardAnswerMessage("I don't know.", "skipped-1"),
      { kind: "skipped", label: "I don't know." },
    ],
  ] as const)("parses %s learner answers and keeps stable card text", (_kind, text, expected) => {
    const [cardId] = text.match(/\(card (\S+)\)$/u)?.slice(1) ?? [];
    expect(parseCardAnswer(text.slice(0, text.lastIndexOf("\n\n(card ")))).toEqual(expected);
    expect(answeredCardAnswers([{ role: "user", text }]).get(cardId!)).toBe(
      text.slice(0, text.lastIndexOf("\n\n(card ")),
    );
  });

  it("a blank card's TeX before a blank stays math", () => {
    const question = String.raw`Using $\hat{i}$ (east) and $\hat{j}$ (north), the ball's change in velocity is $\Delta\vec{v}=\vec{v}_{\text{final}}-\vec{v}_{\text{initial}} = $ ___ $\hat{i}$ + ___ $\hat{j}$ (in m/s). Give the signed number for each blank.`;
    const card = readQuestionCard({
      question,
      blanks: [{ answers: ["-3"] }, { answers: ["4"] }],
    });
    expect(card).toBeDefined();
    const parts = card!.question.split(/_{3,}/u);
    expect(parts).toHaveLength(3);
    const tree = parseMarkdownWithMath(parts[0]!);
    const paragraph = tree.children[0];
    expect(paragraph?.type).toBe("paragraph");
    if (paragraph?.type !== "paragraph") throw new Error("Expected question paragraph");
    expect(paragraph.children).toContainEqual(
      expect.objectContaining({
        type: "inlineMath",
        value: String.raw`\Delta\vec{v}=\vec{v}_{\text{final}}-\vec{v}_{\text{initial}} =`,
      }),
    );
    expect(paragraph.children.some((node) => node.type === "emphasis")).toBe(false);
    expect(
      readQuestionCard({ question: "$5 and $10: ___", blanks: [{ answers: ["15"] }] })?.question,
    ).toBe("$5 and $10: ___");
    for (const question of [
      "It costs $5, so v_{0} = ___ for $x$",
      String.raw`Pay \$5 = ___ then $x$`,
    ])
      expect(readQuestionCard({ question, blanks: [{ answers: ["1"] }] })?.question).toBe(question);
  });

  it("reads bounded question cards", () => {
    expect(readQuestionCard({ question: "  Explain this. " })).toEqual({
      question: "Explain this.",
    });
    expect(readQuestionCard({ question: " " })).toBeUndefined();
    expect(readQuestionCard({ question: "x".repeat(2001) })).toBeUndefined();
    expect(
      readQuestionCard({
        question: "___ + ___",
        blanks: [{ answers: ["x"] }, { answers: ["y", " z "] }],
      }),
    ).toEqual({
      question: "___ + ___",
      blanks: [{ answers: ["x"] }, { answers: ["y", "z"] }],
    });
    expect(
      readQuestionCard({ question: "___", blanks: [{ answers: ["x"] }, { answers: ["y"] }] }),
    ).toBeUndefined();
    expect(
      readQuestionCard({
        question: "Q",
        blanks: [{ answers: ["x"] }],
        number: { answer: 1, tolerance: 0 },
      }),
    ).toBeUndefined();
    expect(
      readQuestionCard({ question: "Q", number: { answer: 1, tolerance: -1 } }),
    ).toBeUndefined();
    expect(
      readQuestionCard({ question: "Q", number: { answer: Number.NaN, tolerance: 0 } }),
    ).toBeUndefined();
    expect(
      readQuestionCard({ question: "Q", number: { answer: 1, tolerance: 0, unit: " m " } }),
    ).toEqual({
      question: "Q",
      number: { answer: 1, tolerance: 0, unit: "m" },
    });
    expect(
      readQuestionCard({ question: "Q", number: { answer: 1, tolerance: 0, unit: "" } }),
    ).toEqual({ question: "Q", number: { answer: 1, tolerance: 0 } });
    expect(
      readQuestionCard({
        question: "漢".repeat(1990) + " ___",
        blanks: [{ answers: ["漢", "字", "語", "文"].map((char) => char.repeat(100)) }],
      }),
    ).toBeUndefined();
  });
  it.each([
    ["grader/bank/compose.py; docs/grading.md is out of date", "The teaching."],
    ["", "The teaching."],
  ])("folds the source into the shown reply", (source, reply) => {
    expect(foldCardReply(reply, source)).toBe(
      source === "" ? reply : `${reply}\n\nSource: ${source}`,
    );
  });
  it("puts a verdict before teaching and source", () => {
    expect(foldCardReply("The teaching.", "grader.py", "That is right.")).toBe(
      "That is right.\n\nThe teaching.\n\nSource: grader.py",
    );
  });
  it("adds a listed term's meaning where the card first uses it undefined", () => {
    const kv = { term: "KV cache", meaning: "saved results for tokens already processed" };
    const fold = (reply: string, around = "", answers: Array<string> = []) =>
      withTermMeanings({ reply, terms: [kv], around, answers });
    expect(fold("The engine reuses the **KV cache** of finished blocks.")).toBe(
      "The engine reuses the **KV cache** (saved results for tokens already processed) of finished blocks.",
    );
    for (const defined of [
      "A KV cache is the saved results of earlier tokens.",
      "The KV cache (saved results) makes each step cheaper.",
      "Saved results, called the KV cache, make each step cheaper.",
      "It keeps a KV cache, results already saved for processed tokens, so steps are cheaper.",
    ]) {
      expect(fold(defined)).toBe(defined);
    }
    expect(fold("Each step is cheaper.", "The KV cache (saved results) is reused.")).toBe(
      "Each step is cheaper.",
    );
    expect(fold("Each step is cheaper.", "The engine keeps a KV cache.")).toBe(
      "Each step is cheaper.\n\nKV cache: saved results for tokens already processed.",
    );
    expect(fold("It is faster (the engine keeps a KV cache).")).toBe(
      "It is faster (the engine keeps a KV cache).\n\nKV cache: saved results for tokens already processed.",
    );
    expect(fold("What does the engine reuse?", "", ["KV cache"])).toBe(
      "What does the engine reuse?",
    );
    expect(
      fold("It reuses the KV cache.", "", ["It stores saved results for tokens already processed"]),
    ).toBe("It reuses the KV cache.");
    expect(fold("Run `KV cache` now.")).toBe(
      "Run `KV cache` now.\n\nKV cache: saved results for tokens already processed.",
    );
    expect(
      withTermMeanings({
        reply: "Perplexity uses the log probability of each token.",
        terms: [{ term: "log probability", meaning: "the log of a probability" }],
        around: "",
        answers: [],
      }),
    ).toBe("Perplexity uses the log probability (the log of a probability) of each token.");
    expect(
      withTermMeanings({
        reply: "It reads netlist.net and checks that each net has copper.",
        terms: [{ term: "net", meaning: "a group of pins wired together." }],
        around: "",
        answers: [],
      }),
    ).toBe(
      "It reads netlist.net and checks that each net (a group of pins wired together) has copper.",
    );
  });
  // Walk r15 cases: glossing inside TeX, repeating the tutor's own introduction, dropping a gloss.
  it("never edits TeX, repeats a definition above, or loses the tutor's own gloss", () => {
    const fold = (reply: string, term: string, meaning: string, around = "", earlier?: string) =>
      withTermMeanings({
        reply,
        terms: [{ term, meaning }],
        around,
        answers: [],
        ...(earlier === undefined ? {} : { earlier }),
      });
    const share = "the weighted share of checks met";
    expect(fold("Assume every check fails, so $Q = 0$.", "Q", share)).toBe(
      `Assume every check fails, so $Q = 0$.\n\nQ: ${share}.`,
    );
    expect(fold("Run B scores $Q = 0$.", "Q", share, "", `Let $Q$ be ${share}, from 0 to 1.`)).toBe(
      "Run B scores $Q = 0$.",
    );
    for (const [term, above] of [
      ["softmax", "*Softmax* turns them into probabilities."],
      ["logits", "One number per token, called a *logit*."],
      ["coefficient of friction", 'Here $\\mu$ ("mu") is the **coefficient of friction**.'],
      ["Newton's second law", "The rule, **Newton's second law**, is $F = ma$."],
      ["Theta (θ)", 'An angle $\\theta$ ("theta", the ramp\'s tilt angle).'],
    ] as const) {
      expect(fold(`Use ${term.split(" (")[0]} here.`, term, "a meaning", above)).toBe(
        `Use ${term.split(" (")[0]} here.`,
      );
    }
    expect(
      fold(
        "A high pin must reach $V_{IH}$, the chip's lowest input voltage that counts as high.",
        "V_IH",
        "the lowest input voltage the chip reads as high",
      ),
    ).toBe("A high pin must reach $V_{IH}$, the chip's lowest input voltage that counts as high.");
    expect(fold("A model has two tokens, A and B.", "token", "a piece of a word")).toBe(
      "A model has two tokens (a piece of a word), A and B.",
    );
    expect(fold("Use a 10 μF capacitor; μ is 0.3 here.", "μ", "the grip number")).toBe(
      "Use a 10 μF capacitor; μ (the grip number) is 0.3 here.",
    );
    expect(fold("It is faster.", "μ", "the letter for friction's grip", "Here $\\mu = 0.4$.")).toBe(
      "It is faster.\n\nμ: the letter for friction's grip.",
    );
    expect(
      withTermMeanings({
        reply: "It is faster.",
        terms: [
          { term: "rollout", meaning: "one run of a model" },
          { term: "log-probability", meaning: "the log of a probability" },
        ],
        around: "A rollout gives a log-probability.",
        answers: [],
      }),
    ).toBe(
      "It is faster.\n\nrollout: one run of a model.\n\nlog-probability: the log of a probability.",
    );
  });
  it("a label in brackets or after a colon is not a definition", () => {
    for (const [reply, term, meaning] of [
      ["shorts (dead)", "shorts", "unwanted copper connections between separate nets"],
      ["shorts: 1, passed", "shorts", "unwanted copper connections between separate nets"],
      [
        '"decoupling distance" (degraded class)',
        "decoupling distance",
        "the gap between a power pin and its nearby capacitor",
      ],
    ] as const) {
      expect(
        withTermMeanings({ reply, terms: [{ term, meaning }], around: "", answers: [] }),
      ).toContain(meaning);
    }
    const expReply = String.raw`$\exp(x)$: $e \approx 2.718$ raised to the power $x$`;
    expect(
      withTermMeanings({
        reply: expReply,
        terms: [{ term: "exp", meaning: "e, about 2.718, raised to the power x" }],
        around: "",
        answers: [],
      }),
    ).toBe(`${expReply}\n\n≈: about equal to.`);
    for (const reply of ["logits (raw scores)", "logits: raw scores"]) {
      expect(
        withTermMeanings({
          reply,
          terms: [{ term: "logits", meaning: "the raw scores a model gives each token" }],
          around: "",
          answers: [],
        }),
      ).toBe(reply);
    }
  });
  it("built-in meanings skip look-alikes and never stack", () => {
    const gloss = (reply: string, terms: ReadonlyArray<CardTerm> = [], earlier = "") =>
      withTermMeanings({ reply, terms, around: "", answers: [], earlier });
    for (const reply of [
      "The chip runs at 85°C.",
      "See <https://example.com> or <bob@example.com>.",
      "A Map<K, V> holds pairs.",
      "In Exp. 2 we doubled the rate.",
      "Come at this from the right angle.",
      "Check the power distribution network; the probability of a short is low.",
      "Short to ground. Check the power distribution network; the probability of a short is low.",
    ])
      expect(gloss(reply)).toBe(reply);
    expect(gloss("Compute exp(2).")).toBe(
      "Compute exp(2).\n\nexp: a calculator button: e (about 2.718) raised to the power of the number in brackets; each +1 in that number multiplies the result by about 2.72.",
    );
    expect(gloss("Here a > b holds.", [], "> Note: read this first.\ninput -> output")).toContain(
      "(greater than)",
    );
    expect(gloss("    - check that p < q holds")).toContain("(less than)");
    expect(
      gloss("`shorts` — 1, passed", [{ term: "shorts", meaning: "unwanted copper links" }]),
    ).toContain("unwanted copper links");
    expect(
      gloss("Draw a right angle at the corner.", [
        { term: "angle", meaning: "the opening between two lines" },
      ]).match(/\(/gu)?.length,
    ).toBe(1);
    expect(
      gloss("Read the logits.", [
        { term: "logit", meaning: "a raw score" },
        { term: "logits", meaning: "raw scores" },
      ]).match(/\(/gu)?.length,
    ).toBe(1);
  });

  // The old tag pattern took 212 s on 10,000 spaces; a linear one takes about 5 ms.
  it("reads < and > inside TeX as comparisons without spaces", () => {
    expect(
      withTermMeanings({
        reply: String.raw`At $T<1$ the leader gains.`,
        terms: [],
        around: "",
        answers: [],
      }),
    ).toBe(String.raw`At $T<1$ the leader gains.` + "\n\n<: less than.");
  });

  it("explains distribution with its sense in the sentence before", () => {
    expect(
      withTermMeanings({
        reply:
          "The model turns logits into probabilities. That shape is the distribution you control.",
        terms: [],
        around: "",
        answers: [],
      }),
    ).toContain("(the full list of chances");
  });

  it("strips tags from a long lesson in linear time", () => {
    expect(
      withTermMeanings({
        reply: "a < b",
        terms: [],
        around: "",
        answers: [],
        earlier: `<a${" ".repeat(10_000)}`,
      }),
    ).toContain("(less than)");
  });

  it("the app's own gloss doesn't count as the card defining the next term", () => {
    const ideal = {
      term: "ideal",
      meaning: "the target before the fail limit, the cutoff for failure",
    };
    const fail = { term: "fail limit", meaning: "the cutoff for failure" };
    const reply = "Compare ideal and fail limit.";
    expect(withTermMeanings({ reply, terms: [ideal, fail], around: "", answers: [] })).toBe(
      `Compare ideal (${ideal.meaning}) and fail limit (${fail.meaning}).`,
    );
    expect(
      withTermMeanings({
        reply,
        terms: [
          { ...ideal, meaning: "the fail limit (a boundary that makes a check fail)" },
          { ...fail, meaning: "a boundary that makes a check fail" },
        ],
        around: "",
        answers: [],
      }),
    ).toContain("and fail limit (a boundary that makes a check fail)");
  });
  it("explains <, >, °, logarithm, right angle and exp once per lesson", () => {
    const fold = (
      reply: string,
      earlier = "",
      terms: Array<{ term: string; meaning: string }> = [],
    ) => withTermMeanings({ reply, terms, around: "", answers: [], earlier });
    const meanings = [
      ["<", "$T < 1$", "less than"],
      [">", "x > 0", "greater than"],
      ["°", "Turn 30°.", "degrees, the unit for angles (a full turn is 360°)"],
      [
        "logarithm",
        "Use a logarithm.",
        "the power you raise a base to, to get a number: log₁₀ 1000 = 3 because 10³ = 1000",
      ],
      [
        "right angle",
        "The walls meet at a right angle, like a corner.",
        "a square corner, exactly 90°",
      ],
      [
        "exp",
        String.raw`$\exp(z)$ is $e$ (about 2.718) raised to the power $z$`,
        "a calculator button: e (about 2.718) raised to the power of the number in brackets; each +1 in that number multiplies the result by about 2.72",
      ],
    ] as const;
    for (const [term, reply, meaning] of meanings) {
      const first = fold(reply);
      expect(first, term).toContain(meaning);
      expect(fold(reply, first), term).toBe(reply);
      const listed = { term, meaning: `the tutor's meaning for ${term}` };
      expect(fold(reply, "", [listed]), term).not.toContain(meaning);
    }
    for (const reply of [String.raw`Turn $30^\circ$.`, String.raw`Turn $30^{\circ}$.`]) {
      const first = fold(reply);
      expect(first).toBe(`${reply}\n\n°: ${meanings[2][2]}.`);
      expect(fold("Turn 45°.", first)).toBe("Turn 45°.");
    }
    expect(fold("Use exp(z).")).toContain(meanings[5][2]);
    expect(fold("x < 1", fold("x < 1"))).toBe("x < 1");
    expect(fold("Compare x > 0. The > symbol means greater than.")).toBe(
      "Compare x > 0. The > symbol means greater than.",
    );
    expect(fold('Use <i title="x > 0">values</i>; x > 0.')).toBe(
      'Use <i title="x > 0">values</i>; x > (greater than) 0.',
    );
    for (const reply of [
      "> quote",
      "x -> y",
      "x => y",
      "x <- y",
      "x<-y",
      "x → y",
      "Use <b>bold</b>.",
      "`x < 1; x > 0; exp(z)`",
      "```js\nx < 1; x > 0; exp(z)\n```",
      "~~~js\nx < 1; x > 0; exp(z)\n~~~",
      "<code>x > 0</code>",
      "<pre>x < 1</pre>",
      '<i title="x > 0">hello</i>',
      "Use exponential growth.",
      "At ω = 100 rad/s.",
    ]) {
      expect(fold(reply)).toBe(reply);
    }
  });
  it("explains distribution and the update only in their sense", () => {
    const fold = (reply: string, earlier = "") =>
      withTermMeanings({ reply, terms: [], around: "", answers: [], earlier });
    const reply = "Training uses a probability distribution before the update.";
    const first = fold(reply);
    expect(first).toContain(
      "distribution (the full list of chances, one for each possible outcome, adding up to 1)",
    );
    expect(first).toContain("the update (the training step that changes the model's weights)");
    expect(fold(reply, first)).toBe(reply);
    for (const context of ["training", "rollouts", "rewards", "gradients", "weights"]) {
      expect(fold(`Consider ${context} after the update.`)).toContain(
        "the update (the training step",
      );
    }
    for (const reply of ["Check the power distribution network.", "Install the update."]) {
      expect(fold(reply)).toBe(reply);
    }
  });
  it("the expected number reads within, not ±", () => {
    expect(numberAnswerExpected({ answer: 7.39, tolerance: 0.15, unit: "times" })).toBe(
      "7.39 times (within 0.15)",
    );
    expect(numberAnswerExpected({ answer: 7.39, tolerance: 0.15 })).toBe("7.39 (within 0.15)");
    expect(numberAnswerExpected({ answer: 7.39, tolerance: 0, unit: "times" })).toBe("7.39 times");
  });
  it("explains ≈, ± and Ω once per lesson", () => {
    const fold = (reply: string, earlier = "") =>
      withTermMeanings({ reply, terms: [], around: "", answers: [], earlier });
    expect(fold("Use $e \\approx 2.718$.")).toBe("Use $e \\approx 2.718$.\n\n≈: about equal to.");
    expect(fold("Each part is 10 kΩ ± 5%.")).toBe(
      "Each part is 10 kΩ (ohms, the unit of electrical resistance; kΩ is a thousand ohms) ± (plus or minus) 5%.",
    );
    expect(fold("So $p \\approx 0.88$.", "So e ≈ 2.718.\n\n≈: about equal to.")).toBe(
      "So $p \\approx 0.88$.",
    );
    expect(fold("It is 0.88.")).toBe("It is 0.88.");
    expect(fold("At ω = 100 rad/s the 10 Ω resistor drops 1 V.")).toBe(
      "At ω = 100 rad/s the 10 Ω (ohms, the unit of electrical resistance; kΩ is a thousand ohms) resistor drops 1 V.",
    );
  });
  it("refuses explain-back claims that do not hold", () => {
    expect(explainBackClaimsProblem([{ claim: "A wrong claim", holds: false }])).toContain(
      "A wrong claim",
    );
    expect(explainBackClaimsProblem([{ claim: "A right claim", holds: true }])).toBeUndefined();
  });
  it("reads a card whose reply uses the full source allowance", () => {
    const reply = foldCardReply("r".repeat(2000), "s".repeat(500));
    expect(readQuestionCard({ reply, question: "?" })).toMatchObject({ reply });
  });
  it("grades blank and number answers", () => {
    const blank = { answers: ["Ohm's law", " ohm's   law "] };
    expect(blankAnswerRight(blank, " OHM'S law ")).toBe(true);
    expect(blankAnswerRight(blank, "Kirchhoff's law")).toBe(false);
    expect(numberAnswerRight({ answer: 10, tolerance: 1 }, "9")).toBe(true);
    expect(numberAnswerRight({ answer: 10, tolerance: 1 }, "11")).toBe(true);
    expect(numberAnswerRight({ answer: 10, tolerance: 1 }, "8.9")).toBe(false);
    expect(numberAnswerRight({ answer: 0.1 + 0.2, tolerance: 0 }, "0.3")).toBe(true);
    expect(numberAnswerRight({ answer: 9.81, tolerance: 0 }, "9,81")).toBe(true);
    expect(parseNumberAnswer("6.67e-11")).toBe(6.67e-11);
    expect(parseNumberAnswer(" ")).toBeUndefined();
    expect(numberAnswerRight({ answer: 1, tolerance: 0 }, "garbage")).toBe(false);
    expect(numberAnswerRight({ answer: 6.67e-11, tolerance: 0 }, "0")).toBe(false);
    expect(numberAnswerRight({ answer: 1000, tolerance: 0 }, "1,000")).toBe(true);
    expect(numberAnswerRight({ answer: -5, tolerance: 0 }, "\u22125")).toBe(true);
    expect(blankAnswerRight({ answers: ["m"] }, "M")).toBe(false);
    expect(blankAnswerRight({ answers: ["mPa"] }, "MPa")).toBe(false);
    expect(blankAnswerRight({ answers: ["acceleration"] }, "Acceleration")).toBe(true);
  });
  it("validates options and bounds", () => {
    // Cards saved before APP-102 have no reply and must still render.
    expect(readQuizCard({ ...card, reply: undefined })).toMatchObject({ answer: "High" });
    expect(quizCardProblem({ ...card, answer: "All of the above" })).toBeDefined();
    expect(quizCardProblem({ ...card, answer: "(Recommended) High" })).toBeDefined();
    expect(
      quizCardProblem({
        ...card,
        wrongOptions: [
          { option: "High", wrongIdea: "x" },
          { option: "Low", wrongIdea: "y" },
        ],
      }),
    ).toBeDefined();
    expect(
      quizCardProblem({ ...card, question: "漢".repeat(2000), explanation: "漢".repeat(1500) }),
    ).toBeDefined();
    expect(quizCardProblem(card)).toBeUndefined();
    expect(
      readQuizCard({
        ...card,
        wrongOptions: [{ option: "Low" }, { option: "Medium", wrongIdea: "x" }],
      }),
    ).toBeUndefined();
    expect(
      readQuizCard({
        ...card,
        wrongOptions: [
          ...card.wrongOptions,
          { option: "x", wrongIdea: "x" },
          { option: "y", wrongIdea: "y" },
          { option: "z", wrongIdea: "z" },
        ],
      }),
    ).toBeUndefined();
  });
  it("shuffles deterministically", () => {
    expect(shuffledQuizOptions(card, "one")).toEqual(shuffledQuizOptions(card, "one"));
    expect(
      shuffledQuizOptions(card, "one")
        .map((x) => x.option)
        .sort(),
    ).toEqual([card.answer, ...card.wrongOptions.map((x) => x.option)].sort());
    expect(
      new Set(
        ["a", "b", "c", "d"].map((seed) =>
          shuffledQuizOptions(card, seed)
            .map((x) => x.option)
            .join("|"),
        ),
      ).size,
    ).toBeGreaterThan(1);
  });
  it("labels only the wrong options' ideas, in shuffled order", () => {
    const shuffled = shuffledQuizOptions(card, "one");
    const wrongIdea: Record<string, string> = { Low: "Mistake", Medium: "Another" };
    expect(quizRevealWrongIdeas(shuffled)).toEqual(
      shuffled
        .filter((option) => !option.correct)
        .map(({ option }) => ({
          option,
          label: `Wrong idea behind ${option}:`,
          wrongIdea: wrongIdea[option],
        })),
    );
  });
  it("formats answer messages", () => {
    expect(
      quizAnswerMessage({
        answer: "High",
        correct: true,
        confidence: 80,
        shownOptions: ["Low", "High", "Medium"],
        thinking: "x",
      }),
    ).toBe(
      'Quiz answer: "High", right. Confidence: 80%. Options as shown: 1. "Low"; 2. "High"; 3. "Medium". My thinking: x',
    );
    expect(
      quizAnswerMessage({
        answer: "Low",
        correct: false,
        shownOptions: ["Medium", "High", "Low"],
      }),
    ).toBe('Quiz answer: "Low", wrong. Options as shown: 1. "Medium"; 2. "High"; 3. "Low".');
    expect(
      quizAnswerMessage({
        answer: null,
        correct: false,
        shownOptions: ["Medium", "High", "Low"],
        thinking: "unsure",
      }),
    ).toBe(
      `Quiz answer: I don't know. Options as shown: 1. "Medium"; 2. "High"; 3. "Low". My thinking: unsure`,
    );
    expect(
      quizAnswerMessage({ answer: "High", correct: true, shownOptions: ["Low", "High"] }),
    ).toBe('Quiz answer: "High", right. Options as shown: 1. "Low"; 2. "High".');
    expect(
      quizAnswerMessage({ answer: "High", correct: true, shownOptions: ["Low", "High"] }),
    ).not.toContain("Confidence:");
    expect(
      parseCardAnswer(
        quizAnswerMessage({ answer: "High", correct: true, shownOptions: ["Low", "High"] }),
      ),
    ).toEqual({
      kind: "quiz",
      answer: "High",
      grade: "right",
    });
    expect(
      parseCardAnswer(
        quizAnswerMessage({
          answer: null,
          correct: false,
          shownOptions: ["Medium", "High", "Low"],
        }),
      ),
    ).toEqual({ kind: "quiz", answer: null, grade: "unknown" });
    const question = {
      question: "___ + ___",
      blanks: [{ answers: ["m"] }, { answers: ["g"] }],
    } as const;
    expect(blanksAnswerMessage({ answers: ["m", "x"], card: question, thinking: "units" })).toBe(
      'Blanks answer: 1. "m", right; 2. "x", wrong. My thinking: units',
    );
    const number = {
      question: "Speed?",
      number: { answer: 9.8, tolerance: 0.1, unit: "m/s²" },
    } as const;
    expect(numberAnswerMessage({ answer: "9.8", card: number })).toBe(
      'Number answer: "9.8 m/s²", right.',
    );
  });

  it("keeps analytics grading stable with shown options", () => {
    expect(
      quizAnswerGrade(
        quizAnswerMessage({ answer: "High", correct: true, shownOptions: ["Low", "High"] }),
      ),
    ).toBe("right");
    expect(
      quizAnswerGrade(
        quizAnswerMessage({
          answer: "Low",
          correct: false,
          shownOptions: ["Low", "High"],
          thinking: '", right.',
        }),
      ),
    ).toBe("wrong");
    expect(
      quizAnswerGrade(quizAnswerMessage({ answer: null, correct: false, shownOptions: ["Low"] })),
    ).toBe("unknown");
    expect(quizAnswerGrade("Is the answer right?")).toBe(undefined);
  });
});
