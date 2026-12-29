import { expect, it } from "vite-plus/test";

import { enforce, ProtectedTerms } from "./safety.ts";

// Replay the tagger's pre-safety states without downloading its weights in CI.
function survivors(text: string, states: number[], terms: string[] = []) {
  const words = text.split(" ");
  const { actions } = enforce(words, states, new ProtectedTerms(terms));
  return words.filter((_, i) => actions[i] === "keep").join(" ");
}

it("keeps the instruction and only one label when correcting a value", () => {
  expect(
    survivors("Use the staging branch, sorry, the main branch.", [11, 12, 12, 12, 13, 0, 0, 0]),
  ).toBe("Use the main branch.");
  expect(survivors("Use option A, sorry option B.", [0, 0, 11, 13, 0, 0])).toBe("Use option B.");
  expect(survivors("Use Python 3.10, sorry, Python 3.11.", [0, 11, 12, 13, 0, 0])).toBe(
    "Use Python 3.11.",
  );
  expect(survivors("Do A, sorry B.", [0, 0, 0, 0])).toBe("Do B.");
  expect(survivors("Wait 45 minutes, no, 25 minutes.", [0, 11, 12, 13, 0, 0])).toBe(
    "Wait 25 minutes.",
  );
  expect(survivors("Wait 30 seconds, sorry, 30 minutes.", [0, 11, 12, 13, 0, 0])).toBe(
    "Wait 30 minutes.",
  );
});

it("distinguishes a corrected value from a negation, answer or literal", () => {
  expect(survivors("Meet at 3, no at 4.", [0, 0, 0, 0, 0, 0])).toBe("Meet at 4.");
  expect(survivors("Use port 80, no, 81.", [0, 0, 11, 13, 0])).toBe("Use port 81.");
  const count = "We got 401, no 403 errors.";
  expect(survivors(count, [0, 0, 11, 13, 0, 0])).toBe(count);
  const answers = "Answer for Monday, no, for Tuesday, yes.";
  expect(survivors(answers, [0, 11, 12, 13, 0, 0, 0])).toBe(answers);
  const numbers = "Answer for 1, no, for 2 yes.";
  expect(survivors(numbers, [0, 0, 0, 0, 0, 0, 0])).toBe(numbers);
  const vote = "Mark yes for Monday, no for Tuesday.";
  expect(survivors(vote, [0, 0, 0, 0, 0, 0, 0])).toBe(vote);
  const predicted = "Vote yes on 1, no, on 2.";
  expect(survivors(predicted, [0, 0, 11, 12, 13, 0, 0])).toBe(predicted);
  const clause = "When asked about Redis, no, Memcached was installed.";
  expect(survivors(clause, [0, 0, 0, 11, 13, 0, 0, 0])).toBe(clause);
  expect(survivors("Use Redis, no, Memcached for this cache.", [0, 11, 13, 0, 0, 0, 0])).toBe(
    "Use Memcached for this cache.",
  );
  const literal = 'Write "use red, sorry, blue" verbatim.';
  expect(survivors(literal, [0, 0, 11, 13, 0, 0])).toBe(literal);
  const label = "Do A, sorry B.";
  expect(survivors(label, [0, 0, 0, 0], ["A"])).toBe(label);
  const option = "Use option A, sorry option B.";
  expect(survivors(option, [0, 0, 11, 13, 0, 0], ["A"])).toBe(option);
  expect(survivors("A a", [7, 0], ["A"])).toBe("A a");
  expect(survivors("A A", [7, 0], ["A"])).toBe("A");
  expect(survivors("a plan", [3, 0], ["A"])).toBe("plan");
});

it("counts restorations of quoted words and the prefix of a correction", () => {
  const terms = new ProtectedTerms();
  const literal = 'Write "use red, sorry, blue" verbatim.'.split(" ");
  expect(enforce(literal, [0, 0, 11, 13, 0, 0], terms).restored).toBe(2);
  const correction = "Use the staging branch, sorry, the main branch.".split(" ");
  expect(enforce(correction, [11, 12, 12, 12, 13, 0, 0, 0], terms).restored).toBe(2);
});

it("keeps a quoted command literal without treating a leading apostrophe as a quote", () => {
  expect(survivors("'Cause we um need it.", [0, 0, 3, 0, 0])).toBe("'Cause we need it.");
  expect(survivors("Use “Pending”, sorry, “Queued” instead.", [0, 11, 13, 0, 0])).toBe(
    "Use “Queued” instead.",
  );
  const quoted = "Type 'Do A, sorry B.'";
  expect(survivors(quoted, [0, 0, 11, 13, 0])).toBe(quoted);
});

it("allows repeated identifiers and phrases but protects case and standalone negation", () => {
  expect(survivors("a fooBar a fooBar", [7, 3, 0, 0])).toBe("a fooBar");
  expect(survivors("fooBar fooBar", [3, 0])).toBe("fooBar fooBar");
  expect(survivors("fooBar foobar", [7, 0])).toBe("fooBar foobar");
  expect(survivors("no no", [7, 0])).toBe("no no");
  expect(survivors("no problem no problem", [7, 7, 0, 0])).toBe("no problem");
});
