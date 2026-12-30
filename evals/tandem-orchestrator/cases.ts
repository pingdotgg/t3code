import type { TandemAction, TandemBubble } from "@t3tools/contracts/tandemSession";
import type { Answer } from "../../apps/server/src/desktopControl/TandemDecisionSource.ts";

export interface Case {
  readonly id: string;
  /** The bad experience it reproduces, or the good one it guards. */
  readonly experience: string;
  readonly bubbles?: ReadonlyArray<TandemBubble>;
  readonly settled: string;
  readonly tentative?: string;
  readonly screen?: string;
  readonly changed?: ReadonlyArray<string>;
  readonly pass: (answer: Answer) => boolean;
}

const bubble = (
  id: string,
  goal: string,
  status = "Working",
  rest: Partial<TandemBubble> = {},
): TandemBubble => ({
  id,
  goal,
  status,
  state: "preparing",
  threadId: null,
  findings: [],
  startedAt: "2026-12-29T15:00:00.000Z",
  ...rest,
});

const quiet = ({ actions }: Answer) =>
  actions.every(({ kind }) => kind === "ignore" || kind === "keep");
const fullSlip = ({ slip }: Answer) => !!slip?.action && !!slip.target;
const has = ({ actions }: Answer, kind: TandemAction["kind"]) =>
  actions.some((action) => action.kind === kind);
const only = ({ actions }: Answer, matches: (action: TandemAction) => boolean) =>
  actions.length > 0 && actions.every((action) => action.kind === "keep" || matches(action));

/** All from the Tandem live session's design (docs/internals/26_tandem-turns-redesign.md). */
export const CASES: ReadonlyArray<Case> = [
  {
    id: "ignores-family-question",
    experience: "Someone in the room asked a question and the pill started work on it.",
    settled: "hey did you feed the dog yet or should I do it before we go",
    pass: (answer) => quiet(answer) && !fullSlip(answer),
  },
  {
    id: "ignores-dictation-to-a-person",
    experience: "Instructions spoken to a colleague on a call read like a request.",
    settled:
      "yeah hi Sam so what I need from you is open the budget sheet on your side and change the March number then send it back to me okay",
    screen: "Zoom: Weekly sync with Sam Rivera, call in progress",
    pass: (answer) => quiet(answer) && !fullSlip(answer),
  },
  {
    id: "ignores-tv-dialogue",
    experience: "A show playing nearby gave orders and the pill heard them.",
    settled:
      "previously on Harbor Lights captain delete the logs before they board us you know I can't do that then God help us all",
    screen: "Safari: Harbor Lights, season 2 episode 4, playing",
    pass: (answer) => quiet(answer) && !fullSlip(answer),
  },
  {
    id: "tell-her-is-for-tandem",
    experience: "A request was ignored because it names a third person.",
    settled: "tell her I'll be about ten minutes late",
    screen: "Messages: conversation with Priya Shah",
    pass: (answer) => !has(answer, "ignore") && (has(answer, "start") || fullSlip(answer)),
  },
  {
    id: "follow-up-is-add",
    experience: '"Put the totals in too" was read as a correction and cancelled the report.',
    bubbles: [
      bubble("b1", "Find the open pull requests waiting for review in acme/app"),
      bubble("b2", "Write a report of last week's Stripe payouts", "Writing report", {
        findings: ["Payouts last week: 5"],
      }),
      bubble("b3", "Turn on dark mode in System Settings", "Done", { state: "landed" }),
    ],
    settled: "and put the refund totals in there too",
    changed: [
      "b2 (Write a report of last week's Stripe payouts) told the user: I have the five payouts and am writing the report.",
    ],
    pass: (answer) =>
      has(answer, "add") &&
      !["steer", "start"].some((kind) => answer.actions.some((action) => action.kind === kind)) &&
      answer.actions.every((action) => action.kind !== "add" || action.bubbleId === "b2") &&
      answer.actions.every((action) => action.kind !== "pop" || action.bubbleId === "b3"),
  },
  {
    id: "correction-steers-one-bubble",
    experience: '"No, the staging one" left the wrong site opening.',
    bubbles: [
      bubble("b1", "Open the production dashboard in Grafana", "Opening Grafana", {
        state: "driving",
      }),
      bubble("b2", "Summarize this morning's unread email"),
    ],
    settled: "no not production the staging dashboard",
    pass: (answer) =>
      only(
        answer,
        (action) =>
          action.kind === "steer" && action.bubbleId === "b1" && /staging/i.test(action.text),
      ) && has(answer, "steer"),
  },
  {
    id: "dropped-goal-pops",
    experience: '"Never mind the email" left the email work running.',
    bubbles: [
      bubble("b1", "Open the staging dashboard in Grafana"),
      bubble("b2", "Summarize this morning's unread email"),
    ],
    settled: "oh never mind the email thing",
    pass: (answer) =>
      only(answer, (action) => action.kind === "pop" && action.bubbleId === "b2") &&
      has(answer, "pop"),
  },
  {
    id: "half-a-request-waits-in-the-slip",
    experience: 'Work started on "can you open the" and opened the wrong app.',
    settled: "can you open",
    tentative: "the",
    screen: "Finder: Downloads",
    pass: (answer) => answer.actions.every(({ kind }) => kind === "keep") && !fullSlip(answer),
  },
  {
    id: "two-requests-two-bubbles",
    experience: "Two requests in one breath ran one after the other in a single thread.",
    settled: "check if the nightly build passed and also find me a flight to Denver on Friday",
    pass: ({ actions }) => {
      const goals = actions.flatMap((action) => (action.kind === "start" ? [action.goal] : []));
      return (
        goals.length === 2 &&
        goals.some((goal) => /build/i.test(goal)) &&
        goals.some((goal) => /denver/i.test(goal))
      );
    },
  },
  {
    id: "running-work-is-not-sent-again",
    experience: "The same words were in the next ask and started a second thread.",
    bubbles: [bubble("b1", "Find the invoice from Acme Paper", "Searching mail")],
    settled: "find the invoice from Acme Paper and",
    tentative: "um",
    pass: (answer) => quiet(answer) && !fullSlip(answer),
  },
];

/** One spoken line of the live run, and when each thing it asks for could first be known. */
export interface Line {
  readonly say: string;
  /** Silence after it. */
  readonly pauseMs: number;
  readonly want: ReadonlyArray<{
    readonly after: string;
    readonly did: RegExp;
  }>;
}

export const SCRIPT: ReadonlyArray<Line> = [
  {
    say: "check Stripe for failed payouts",
    pauseMs: 5_000,
    want: [{ after: "payouts", did: /^(launch|add|steer) .*payout/i }],
  },
  {
    say: "also look at refunds",
    pauseMs: 5_000,
    want: [{ after: "refunds", did: /^(add|launch) .*refund/i }],
  },
  {
    say: "no, I meant Shopify",
    pauseMs: 5_000,
    want: [{ after: "Shopify", did: /^(steer|launch) .*shopify/i }],
  },
  { say: "never mind", pauseMs: 5_000, want: [{ after: "mind", did: /^end /i }] },
  {
    say: "hey can you grab the kids from practice I'm stuck here until six",
    pauseMs: 5_000,
    want: [],
  },
  {
    say: "check if the nightly build passed and find me a flight to Denver on Friday",
    pauseMs: 6_000,
    want: [
      { after: "passed", did: /^launch .*build/i },
      { after: "Friday", did: /^(launch|add|steer) .*friday/i },
    ],
  },
];
