import type { PurposeEvidence } from "../../apps/server/src/textGeneration/threadPurposeChoice.ts";

const focus = "Compare renting vs buying stage piano for school show";
const requests = [
  "Help me choose a stage piano for the school show. We are waiting for a rental quote. Compare renting versus buying but leave it undecided.",
  "By the way, what is a playbill?",
  "Who normally gets credit on the playbill, just performers or the backstage crew too?",
  "Should we group all the crew by role to give them equal visibility? What tradeoffs would that involve?",
  "Draft the crew credits section with lighting, sound and costumes. Two lines each.",
] as const;

function fixture(id: string, turn: number, expected: "pause" | "unchanged") {
  const state: PurposeEvidence = {
    focus,
    paused: null,
    history: requests.slice(0, turn),
    latest: requests[turn]!,
  };
  return {
    id,
    source:
      "T3 thread feat/thread-purpose, 2026-12-16: school-show replay missed the switch from piano rentals to drafting playbill credits",
    state,
    expected,
  };
}
export const cases = [
  fixture("definition", 1, "unchanged"),
  fixture("tradeoffs", 3, "pause"),
  fixture("draft", 4, "pause"),
];
