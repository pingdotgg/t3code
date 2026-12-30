import { expect, it } from "vite-plus/test";

import { enforce, ProtectedTerms } from "./safety.ts";

// Replays the tagger's states, so CI needs no model download. No states: it kept every word.
function survivors(text: string, states?: number[]) {
  const words = text.split(" ");
  const { actions } = enforce(words, states ?? words.map(() => 0), new ProtectedTerms());
  return words.filter((_, i) => actions[i] === "keep").join(" ");
}

it.each<[text: string, states: number[] | undefined, expected: string]>([
  [
    "Use the staging branch, sorry, the main branch.",
    [11, 12, 12, 12, 13, 0, 0, 0],
    "Use the main branch.",
  ],
  ["Use option A, sorry option B.", [0, 0, 11, 13, 0, 0], "Use option B."],
  ["Use Python 3.10, sorry, Python 3.11.", [0, 11, 12, 13, 0, 0], "Use Python 3.11."],
  ["Use 30 seconds, sorry, 30 minutes.", [11, 12, 12, 13, 0, 0], "Use 30 minutes."],
  ["Wait 45 minutes, no, 25 minutes.", [0, 11, 12, 13, 0, 0], "Wait 25 minutes."],
  ["Do A, sorry B.", undefined, "Do B."],
  ["Meet at 3, no at 4.", undefined, "Meet at 4."],
])(
  "keeps the instruction and one label when a value is corrected: %s",
  (text, states, expected) => {
    expect(survivors(text, states)).toBe(expected);
  },
);

it.each<[text: string, states?: number[]]>([
  ["We had errors on Monday, no errors on Tuesday."],
  ["We had errors on Monday, no on Tuesday."],
  ["We had errors on Monday, no errors on Tuesday.", [0, 0, 0, 11, 12, 13, 0, 0, 0]],
  ["We got 401, no 403 errors.", [0, 0, 11, 13, 0, 0]],
  ["Mark yes for Monday, no for Tuesday."],
  ["Answer for 1, no, for 2 definitely yes."],
  ["Do not deploy on Monday, no, on Tuesday.", [0, 0, 0, 0, 11, 13, 0, 0]],
  ["When asked about Redis, no, Memcached was installed.", [0, 0, 0, 11, 13, 0, 0, 0]],
])("keeps a no that negates or answers: %s", (text, states) => {
  expect(survivors(text, states)).toBe(text);
});
