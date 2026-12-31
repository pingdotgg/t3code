import { expect, it } from "vite-plus/test";

import { enforce, ProtectedTerms } from "./safety.ts";

// Replays the tagger's states, so CI needs no model download.
function survivors(text: string, states: ReadonlyArray<number>, terms: string[] = []) {
  const words = text.split(" ");
  const actions = states.map((state) => (state === 0 ? "keep" : "correction"));
  enforce(words, actions, [...states], new ProtectedTerms(terms));
  return words.filter((_, i) => actions[i] === "keep").join(" ");
}

it.each<[text: string, states: number[], expected: string]>([
  [
    "Use the staging branch, sorry, the main branch.",
    [11, 12, 12, 12, 13, 0, 0, 0],
    "Use the main branch.",
  ],
  [
    "Use the staging branch, sorry, the main branch has the fix.",
    [11, 12, 12, 12, 13, 0, 0, 0, 0, 0, 0],
    "the main branch has the fix.",
  ],
  ["Use option A, sorry option B.", [0, 0, 11, 13, 0, 0], "Use option B."],
  ["Use Python 3.10, sorry, Python 3.11.", [0, 11, 12, 13, 0, 0], "Use Python 3.11."],
  ["Use 30 seconds, sorry, 30 minutes.", [11, 12, 12, 13, 0, 0], "Use 30 minutes."],
  ["Wait 45 minutes, no, 25 minutes.", [0, 11, 12, 13, 0, 0], "Wait 25 minutes."],
])("replaces the corrected value and keeps its instruction: %s", (text, states, expected) => {
  expect(survivors(text, states)).toBe(expected);
});

it.each<[text: string, states: number[]]>([
  ["The answers were maybe at 3, no at 4.", [0, 0, 0, 0, 0, 0, 0, 0, 0]],
  ["We had errors on Monday, no errors on Tuesday.", [0, 0, 0, 11, 12, 13, 0, 0, 0]],
  ['"Wait 45 minutes, no, 25 minutes."', [0, 11, 12, 13, 0, 0]],
  ["We got 401, no 403 errors.", [0, 0, 11, 13, 0, 0]],
  ["Don't use Python 3.10, sorry, use Python 3.11.", [0, 11, 12, 12, 13, 0, 0, 0]],
  ["Do not deploy on Monday, no, on Tuesday.", [0, 0, 0, 0, 11, 13, 0, 0]],
  ["When asked about Redis, no, Memcached was installed.", [0, 0, 0, 11, 13, 0, 0, 0]],
])("keeps a no that negates, answers or is quoted: %s", (text, states) => {
  expect(survivors(text, states)).toBe(text);
});

it.each<[text: string, states: number[]]>([
  ["Don't merge it, sorry, close it.", [0, 11, 12, 13, 0, 0]],
  ["I don't think we should merge it, sorry, rebase it.", [0, 0, 0, 0, 0, 11, 12, 13, 0, 0]],
  ["Let's not merge it, sorry, close it.", [0, 0, 11, 12, 13, 0, 0]],
  ["There's no need to rebase it, sorry, squash it.", [0, 0, 0, 0, 11, 12, 13, 0, 0]],
])("keeps the verb a negation governs: %s", (text, states) => {
  expect(survivors(text, states)).toBe(text);
});

it.each<[text: string, states: number[], expected: string]>([
  ["Don't call Sam, sorry, Priya.", [0, 0, 11, 13, 0], "Don't call Priya."],
  ["We don't need five, sorry, six.", [0, 0, 0, 11, 13, 0], "We don't need six."],
  [
    "We don't want just two replicas, sorry, three replicas.",
    [0, 0, 0, 0, 11, 12, 13, 0, 0],
    "We don't want just three replicas.",
  ],
  [
    "The page doesn't load so check the server, sorry, check the proxy.",
    [0, 0, 0, 0, 0, 11, 12, 12, 13, 0, 0, 0],
    "The page doesn't load so check the proxy.",
  ],
  [
    "Don't forget to update the docs, sorry, update the tests.",
    [0, 0, 0, 11, 12, 12, 13, 0, 0, 0],
    "Don't forget to update the tests.",
  ],
  [
    "The button is not really red, sorry, blue.",
    [0, 0, 0, 0, 0, 11, 13, 0],
    "The button is not really blue.",
  ],
])("still corrects when the negation governs another verb: %s", (text, states, expected) => {
  expect(survivors(text, states)).toBe(expected);
});

it("replaces a corrected value next to a custom word", () => {
  const text = "Use model alpha, sorry, model beta.";
  const states = [0, 11, 12, 13, 0, 0];
  expect(survivors(text, states, ["model"])).toBe("Use model beta.");
  expect(survivors(text, states, ["model", "alpha"])).toBe("Use model beta.");
  expect(survivors(text, states, ["alpha"])).toBe(text);
});
