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
});

it("distinguishes a corrected value from a negation, answer or literal", () => {
  expect(survivors("Meet at 3, no at 4.", [0, 0, 0, 0, 0, 0])).toBe("Meet at 4.");
  expect(survivors("Use port 80, no, 81.", [0, 0, 11, 13, 0])).toBe("Use port 81.");
  const count = "We got 401, no 403 errors.";
  expect(survivors(count, [0, 0, 11, 13, 0, 0])).toBe(count);
  const answers = "Answer for Monday, no, for Tuesday, yes.";
  expect(survivors(answers, [0, 11, 12, 13, 0, 0, 0])).toBe(answers);
  const literal = 'Write "use red, sorry, blue" verbatim.';
  expect(survivors(literal, [0, 0, 11, 13, 0, 0])).toBe(literal);
  const label = "Do A, sorry B.";
  expect(survivors(label, [0, 0, 0, 0], ["A"])).toBe(label);
});
