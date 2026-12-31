import { expect, it } from "vite-plus/test";

import { enforce, ProtectedTerms } from "./safety.ts";

// Replays the tagger's states, so CI needs no model download.
function survivors(text: string, states: ReadonlyArray<number>, terms: string[] = []) {
  const words = text.split(" ");
  const actions = states.map((state) =>
    state === 0 ? "keep" : state < 7 ? "filler" : state < 11 ? "restart" : "correction",
  );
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
  ["Don't call Sam, sorry, Priya.", [0, 0, 11, 13, 0], "Don't call Priya."],
  ["We're going without Sam, sorry, Priya.", [0, 0, 0, 11, 13, 0], "We're going without Priya."],
  ["She's not in Berlin, sorry, in Paris.", [0, 0, 11, 12, 13, 0, 0], "She's not in Paris."],
  [
    "That's not it, open the log, sorry, open the config.",
    [0, 0, 0, 11, 12, 12, 13, 0, 0, 0],
    "That's not it, open the config.",
  ],
  ["There are no errors, sorry, warnings.", [0, 0, 0, 11, 13, 0], "There are no warnings."],
  ["It's not Monday, sorry, Tuesday.", [0, 0, 11, 13, 0], "It's not Tuesday."],
  [
    "Don't give guests, sorry, contractors the admin role.",
    [0, 0, 11, 13, 0, 0, 0, 0],
    "Don't give contractors the admin role.",
  ],
  [
    "Ship it on Friday, not today, sorry, tomorrow.",
    [0, 0, 0, 0, 0, 11, 13, 0],
    "Ship it on Friday, not tomorrow.",
  ],
  ["It's not staging, sorry, production.", [0, 0, 11, 13, 0], "It's not production."],
  [
    "We're not going to staging, sorry, production this week.",
    [0, 0, 0, 0, 11, 13, 0, 0, 0],
    "We're not going to production this week.",
  ],
  [
    "Don't stop, uh, open the log, sorry, open the config.",
    [0, 0, 3, 11, 12, 12, 13, 0, 0, 0],
    "Don't stop, open the config.",
  ],
  ["Don't give John, sorry, her the key.", [0, 0, 11, 13, 0, 0, 0], "Don't give her the key."],
  ["Don't open the, open the file.", [0, 8, 10, 0, 0, 0], "Don't open the file."],
  ["I can't ren, rename the meeting.", [0, 0, 7, 0, 0, 0], "I can't rename the meeting."],
  [
    "We're not going to Osaka, sorry, Kyoto, this spring.",
    [0, 0, 0, 0, 11, 13, 0, 0, 0],
    "We're not going to Kyoto, this spring.",
  ],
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
  ["Don't stop, sorry, continue.", [0, 11, 13, 0]],
  ["Don't restart the server, sorry, just restart the worker.", [0, 0, 0, 11, 13, 0, 0, 0, 0]],
  ["I don't really want to use Redis, sorry, use Postgres.", [0, 0, 0, 0, 0, 11, 12, 13, 0, 0]],
  ["I'm not going to call Sam, sorry, call Priya.", [0, 0, 0, 0, 11, 12, 13, 0, 0]],
  [
    "We don't need to push to main, sorry, push to develop.",
    [0, 0, 0, 11, 12, 12, 12, 13, 0, 0, 0],
  ],
  ["Don't let Sam restart the server, sorry, stop the server.", [0, 0, 0, 0, 11, 12, 13, 0, 0, 0]],
  ["We're not merging it, sorry, closing it.", [0, 0, 11, 12, 13, 0, 0]],
  ["Don't push it to main, sorry, open a pull request.", [0, 0, 0, 0, 11, 13, 0, 0, 0, 0]],
  ["Let's not merge it, sorry, close it.", [0, 0, 11, 12, 13, 0, 0]],
  ["When asked about Redis, no, Memcached was installed.", [0, 0, 0, 11, 13, 0, 0, 0]],
])("keeps a no that negates, answers or is quoted: %s", (text, states) => {
  expect(survivors(text, states)).toBe(text);
});

it("replaces a corrected value next to a custom word", () => {
  const text = "Use model alpha, sorry, model beta.";
  const states = [0, 11, 12, 13, 0, 0];
  expect(survivors(text, states, ["model"])).toBe("Use model beta.");
  expect(survivors(text, states, ["model", "alpha"])).toBe("Use model beta.");
  expect(survivors(text, states, ["alpha"])).toBe(text);
});

it.each<[text: string, states: number[], expected: string]>([
  [
    "Don't um call Sam, sorry, call Priya.",
    [0, 3, 11, 12, 13, 0, 0],
    "Don't call Sam, sorry, call Priya.",
  ],
  [
    "I don't want to, uh, use Redis, sorry, use Postgres.",
    [0, 0, 0, 0, 3, 11, 12, 13, 0, 0],
    "I don't want to, use Redis, sorry, use Postgres.",
  ],
])("keeps both instructions around a removed filler: %s", (text, states, expected) => {
  expect(survivors(text, states)).toBe(expected);
});
