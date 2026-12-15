import { expect, it } from "vite-plus/test";

import { formatRoundAnswers, parseQuestionRound } from "./questionRound";

const ROUND = `Here is what I found.

❓ **Q1** - **Where does \`it\` live?**: Pick one:

1. Server
2. Client

➡️ Client.

It needs no wire change.

---

❓ **Q2** - **Scope**: Web only?

➡️ Yes.

---

The rest comes next round.`;

it("reads each question and keeps the prose around the round out of it", () => {
  expect(parseQuestionRound(ROUND)).toEqual([
    {
      label: "Q1",
      title: "Where does it live?",
      body: "Pick one:",
      options: [
        { marker: "1", text: "Server" },
        { marker: "2", text: "Client" },
      ],
      recommended: [1],
      showMarkers: false,
      recommendation: "Client.\n\nIt needs no wire change.",
    },
    {
      label: "Q2",
      title: "Scope",
      body: "Web only?",
      recommendation: "Yes.",
      options: [],
      recommended: [],
      showMarkers: false,
    },
  ]);
});

it("offers a list as options only when the recommendation names one of its items", () => {
  const ask = (body: string, recommendation: string) =>
    parseQuestionRound(`❓ **Q1** - **Title**: ${body}\n\n➡️ ${recommendation}`)![0]!;
  const numbered = "Pick one:\n1. Design only.\n2. Design,\n   then code.\n\nTake your time.";
  const lettered = "Ways:\n- (a) one server;\n- (b) two servers.";

  expect(ask(numbered, "Option 2. Code after that.")).toMatchObject({
    body: "Pick one:\nTake your time.",
    options: [{ text: "Design only." }, { text: "Design,\n   then code." }],
    recommended: [1],
    recommendation: "Design,\n   then code.\n\nCode after that.",
    showMarkers: false,
  });
  expect(ask(lettered, "**(b)**: simpler.")).toMatchObject({
    recommended: [1],
    recommendation: "two servers. Simpler.",
  });
  expect(ask(lettered, "(b). **One** less hop.").recommendation).toBe(
    "two servers. **One** less hop.",
  );
  expect(ask(lettered, "**(b). Simpler** to run.").recommendation).toBe(
    "two servers. Simpler to run.",
  );
  // The reason still says "(a)", so the list has to keep its letters.
  expect(ask(lettered, "(b), and if it fails, (a).").showMarkers).toBe(true);
  expect(ask(lettered, "Go with (a), it is cheap.").recommended).toEqual([0]);

  // Steps to agree with: the list stays in the body.
  expect(ask(numbered, "Yes.")).toMatchObject({ options: [], body: numbered });
  expect(ask(numbered, "Yes, 2 commits.").options).toEqual([]);
});

it.each([
  // Several named items: the question takes more than one answer.
  ["1 and 3.", [0, 2]],
  ["**1, 2, and 4**. The rest later.", [0, 1, 3]],
  ["Options 1, 3: both are cheap.", [0, 2]],
  ["Take (1) + (2), 3 later.", [0, 1]],
  ["1 und 3.", [0, 2]],
  ["1-3.", [0, 1, 2]],
  // One named item, whatever else the reason mentions.
  ["1, or 3 if it fails.", [0]],
  ["1, not 2.", [0]],
  ["1, 2 days of work.", [0]],
  ["1. 2 and 3 can wait.", [0]],
])("reads which items %j recommends", (recommendation, recommended) => {
  const text = `❓ **Q1** - **Clients**: Which?\n1. Web\n2. Desktop\n3. Mobile\n4. CLI\n\n➡️ ${recommendation}`;
  const question = parseQuestionRound(text)![0]!;
  expect(question.recommended).toEqual(recommended);
  if (recommended.length > 1) {
    expect(question).toMatchObject({ recommendation, showMarkers: true });
  }
});

it("shows no round rather than one with a question missing", () => {
  expect(parseQuestionRound("Plain reply.")).toBeNull();
  expect(parseQuestionRound(ROUND.replace("➡️ Yes.", "Yes."))).toBeNull();
});

it("never reports an unanswered question as agreement", () => {
  const questions = parseQuestionRound(ROUND)!;
  expect(formatRoundAnswers(questions, { Q1: { kind: "edit", text: " Server. " } })).toBe(
    "Q1: Server.\n\nQ2: skipping for now; don't treat it as agreement, come back to it later",
  );
  expect(formatRoundAnswers(questions, { Q1: { kind: "accept" }, Q2: { kind: "skip" } })).toContain(
    "Q1: Client.\n\nIt needs no wire change.",
  );
  const { options } = questions[0]!;
  expect(
    formatRoundAnswers(questions.slice(0, 1), { Q1: { kind: "pick", options, own: "" } }),
  ).toBe("Q1:\n- Server\n- Client");
  expect(
    formatRoundAnswers(questions.slice(0, 1), {
      Q1: { kind: "pick", options: options.slice(0, 1), own: " An edge cache.\nLater. " },
    }),
  ).toBe("Q1:\n- Server\n- An edge cache.\n  Later.");
});
