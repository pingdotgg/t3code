import { assert, it } from "@effect/vitest";

import { announcedWork } from "./announcedWork.ts";

// Endings agents really wrote: work they could start themselves, then the turn ended.
const STALLS = [
  "| Step 6: shared memory | Waiting on the fork setup |\n\nI'll start on the monitor now unless you'd rather have the Codex hooks first.",
  "The clean fix is to let each agent connect to the hub itself. I'll research that next.",
  "I'd do them after registration works.\n\nI'm starting with step 1 now: the test Authelia and the passkey import check.",
  "Not done yet: the stock-confidence labels. If you want them on the page, I start that next.",
  "Still open: should I start fresh agents for the two unfinished forum reader sets?",
  "That's a small engine change, and I'll build it next.",
  "Shall I go ahead with the test?",
  "Next I'll mock that bar on the real layout, in two versions: a thin slide strip between the rows, and a line only. I'll also look for why `b` and `v` get cancelled so often.",
  "Next, I will wire the parser into the importer.",
  "First I'll rebuild the index.",
  "I'm moving on to the editor designers.",
  "My own remaining part is about a day. I'll ask dotfiles today to schedule the rules path switch (step 1), because steps 2 and 3 wait on it.",
];

const LEGITIMATE_ENDINGS = [
  "Shall I send the reply to Stefan?",
  "Point 1 is still open: should I make both sign-ups now, paid with your card?",
  "- **Phone notifications:** should I run our own ntfy server on nasx0 (recommended, 80 %)?",
  "Should I build option 1 (vision model) or option 2 (local shape measuring)?",
  "My scan is running; I'll pass the cause to its owner when it's back.",
  "Anything you want changed in the one you pick, tell me and I'll change the mock first.",
  "I'll tell you as soon as it's live.",
  "Mocks: [A](file:///a.html), [B](file:///b.html), [C](file:///c.html).\n\n**Which direction, or what should I take from which?**",
  "I'll leave the deploy waiting, without `--now`.",
  "Next I'll check the result once the release is green.",
  "Now I'm waiting for pc0's deploy.",
  "The build is green and the release is out. Ctrl+K lists threads first.",
  "I'll start on the parser now.\n\n" + "The parser is done and its tests pass. ".repeat(40),
  "",
  'The hook refused my ending because it quoted "I\'ll do X next" while describing your reactor.',
  "> I'll start on the monitor now.\n\nThat is what the session wrote before it stopped.",
];

it("finds announced work an agent could start itself", () => {
  for (const text of STALLS) assert.isNotNull(announcedWork(text), text);
});

it("lets through a required yes, a choice, a wait and a plain result", () => {
  for (const text of LEGITIMATE_ENDINGS) assert.isNull(announcedWork(text), text);
});
