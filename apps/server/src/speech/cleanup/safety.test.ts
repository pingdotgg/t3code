import { expect, it } from "vite-plus/test";

import { type Action, enforce, ProtectedTerms } from "./safety.ts";

/** Words the safety pass leaves when the tagger marks every "I mean" as filler. */
function kept(text: string) {
  const words = text.split(" ");
  const actions = words.map((word, i): Action => {
    const isI = word === "I" && words[i + 1]?.startsWith("mean");
    const isMean = word.startsWith("mean") && words[i - 1] === "I";
    return isI || isMean ? "filler" : "keep";
  });
  enforce(
    words,
    actions,
    words.map(() => false),
    new ProtectedTerms(),
  );
  return words.filter((_, i) => actions[i] === "keep").join(" ");
}

it.each([
  "Delete the staging database, I mean the test database.",
  "Add it to the header, I mean the footer.",
  "Run the tests in the web app, I mean in the server.",
  "Use Postgres, I mean MySQL, for this.",
  "Set the timeout to thirty, I mean sixty seconds.",
  "Make the button blue, I mean green.",
])("keeps a filler-tagged I mean that corrects a word: %s", (text) => {
  expect(kept(text)).toBe(text);
});

it.each([
  ["On the server, I mean the logs are empty.", "On the server, the logs are empty."],
  ["For the record, I mean the build passed.", "For the record, the build passed."],
  ["The build is green, I mean the tests all pass.", "The build is green, the tests all pass."],
  ["I use Postgres, I mean I love it.", "I use Postgres, I love it."],
  ["It works, I mean obviously.", "It works, obviously."],
  ["We should, I mean, probably add a test.", "We should, probably add a test."],
  ["I mean, we should just rewrite it.", "we should just rewrite it."],
])("still removes I mean before a new clause: %s", (text, cleaned) => {
  expect(kept(text)).toBe(cleaned);
});
