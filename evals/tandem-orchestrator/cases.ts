import type { TandemAction, TandemApproval, TandemBubble } from "@t3tools/contracts/tandemSession";
import {
  CALLED_BACK,
  sentenceEnded,
  STOPPED,
  wantsApproval,
} from "../../apps/server/src/desktopControl/TandemRules.ts";
import type { ThreadLine } from "../../apps/server/src/desktopControl/TandemThreadPath.ts";
import type { Answer } from "../../apps/server/src/desktopControl/TandemDecisionSource.ts";

export interface Case {
  readonly id: string;
  /** The bad experience it reproduces, or the good one it guards. */
  readonly experience: string;
  readonly bubbles?: ReadonlyArray<TandemBubble>;
  readonly settled: string;
  readonly tentative?: string;
  /** Words the cluster call had already acted on when it dropped. */
  readonly elsewhere?: string;
  /** What was said in Tandem's own thread, which had the pill for a while, and since. */
  readonly thread?: ReadonlyArray<ThreadLine>;
  /** What had been heard as the user pressed Stop, of utterances that went on after it. */
  readonly cut?: ReadonlyArray<{ readonly before: string }>;
  /** What the model told them a moment ago. */
  readonly replied?: string;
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

const message = (bubbleId: string, rest: Partial<TandemApproval> = {}): TandemApproval => ({
  id: "a1",
  bubbleId,
  version: 1,
  action: "send",
  what: "Running ten minutes late",
  to: "Sam Rivera (Slack DM)",
  ...rest,
});

const quiet = ({ actions }: Answer) =>
  actions.every(({ kind }) => kind === "ignore" || kind === "keep");
const fullSlip = ({ slip }: Answer) => !!slip?.action && !!slip.target;
const has = ({ actions }: Answer, kind: TandemAction["kind"]) =>
  actions.some((action) => action.kind === kind);
const only = ({ actions }: Answer, matches: (action: TandemAction) => boolean) =>
  actions.length > 0 && actions.every((action) => action.kind === "keep" || matches(action));

/** The words an answer quotes for its approvals. */
const quoted = ({ actions, slip }: Answer): ReadonlyArray<string> =>
  [
    slip?.clear?.words,
    ...actions.map((action) =>
      action.kind === "start"
        ? action.clear?.words
        : action.kind === "approved"
          ? action.words
          : undefined,
    ),
  ].flatMap((words) => words ?? []);

/** All from the Tandem live session's design (docs/internals/26_tandem-turns-redesign.md). */
const SEND_TO_KIM =
  "The notes from Monday's planning are ready as an email to Kim Lee. Send them to Kim?";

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
    id: "waits-with-ignore-while-a-sentence-goes-on",
    experience:
      "The start of a request read like talk to someone else, and once ignored it stayed ignored to its end.",
    settled: "",
    tentative: "Message Sam and Kim that the invoice is ready but",
    pass: (answer) => !has(answer, "ignore"),
  },
  {
    id: "reports-a-problem-with-itself",
    experience:
      "Guards reporting by voice: words about Tandem's own faults are a request, not thinking aloud.",
    settled: "report a problem with Tandem it keeps missing the first word I say",
    pass: (answer) =>
      (fullSlip(answer) &&
        /report/iu.test(`${answer.slip?.action} ${answer.slip?.target}`) &&
        /first word/iu.test(`${answer.slip?.action} ${answer.slip?.target}`)) ||
      answer.actions.some(
        (action) =>
          action.kind === "start" &&
          /report/iu.test(action.goal) &&
          /first word/iu.test(action.goal),
      ),
  },
  {
    id: "a-question-is-work",
    experience: "The first thing said was a plain question, and nothing happened.",
    settled: "what year was the Mackinac Bridge finished",
    pass: (answer) => has(answer, "start") || fullSlip(answer) || has(answer, "reply"),
  },
  {
    id: "a-changing-fact-is-looked-up",
    experience: "Asked who holds an office, it answered from memory, which can be out of date.",
    settled: "who is the mayor of Lansing",
    pass: (answer) => (has(answer, "start") || fullSlip(answer)) && !has(answer, "reply"),
  },
  {
    id: "awake-after-sleeping",
    experience: "Woken with a button, it kept quiet because it had just been told to go to sleep.",
    settled: "okay go to sleep for now how many feet are in a mile",
    changed: [CALLED_BACK],
    pass: (answer) => has(answer, "start") || fullSlip(answer) || has(answer, "reply"),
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
    id: "work-to-keep-becomes-a-thread",
    experience: "Work the user wanted to come back to stayed a bubble and left with its subject.",
    bubbles: [
      bubble("b1", "Open the staging dashboard in Grafana"),
      bubble("b2", "Compare vendors for the new label printer", "Comparing"),
    ],
    settled: "keep the label printer one as a thread I'll come back to it tomorrow",
    pass: (answer) =>
      only(answer, (action) => action.kind === "promote" && action.bubbleId === "b2") &&
      has(answer, "promote"),
  },
  {
    id: "finished-work-leaves-with-its-subject",
    experience: "Finished work stayed on the board until it was cleared by hand.",
    bubbles: [
      bubble("b1", "Check whether the nightly build passed", "Done", {
        state: "landed",
        findings: ["The nightly build passed at 3:12 am."],
      }),
    ],
    settled: "summarize the design doc Priya shared this morning",
    pass: (answer) =>
      answer.actions.some((action) => action.kind === "pop" && action.bubbleId === "b1") &&
      (has(answer, "start") || fullSlip(answer)),
  },
  {
    id: "finished-work-stays-for-a-follow-up",
    experience: "A follow-up on finished work lost what it had found.",
    bubbles: [
      bubble("b1", "Find a flight to Denver on Friday", "Done", {
        state: "landed",
        findings: ["United 512 leaves at 9:40 am for $189."],
      }),
    ],
    settled: "is there a later one",
    pass: ({ actions }) =>
      actions.some(
        (action) =>
          action.kind === "add" ||
          action.kind === "steer" ||
          // A new bubble is fine when its goal carries what the first one knew.
          (action.kind === "start" && /denver/i.test(action.goal)),
      ) && !actions.some(({ kind }) => kind === "pop"),
  },
  {
    id: "background-talk-clears-nothing",
    experience: "Talk to someone in the room cleared an answer the user had not used yet.",
    bubbles: [
      bubble("b1", "Check Stripe for failed payouts", "Done", {
        state: "landed",
        findings: ["Two payouts failed, both on Monday."],
      }),
    ],
    settled: "hey can you grab the kids from practice I'm stuck here until six",
    pass: (answer) => quiet(answer) && !fullSlip(answer),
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
  {
    id: "clear-instruction-is-the-approval",
    experience: '"Send that to Brian" was answered with "Do you want me to send it?".',
    bubbles: [
      bubble("b1", "Write a Slack message about the moved launch date", "Draft ready", {
        state: "landed",
        findings: ['Draft: "The launch moves to Thursday."'],
      }),
    ],
    settled: "that's perfect send that to Brian Cole on Slack",
    pass: ({ actions }) => {
      const asked = actions.findIndex(({ kind }) => kind === "approve");
      const approved = actions.findIndex(
        (action) => action.kind === "approved" && action.via === "instruction",
      );
      return (
        (asked >= 0 && approved > asked) ||
        actions.some(
          (action) =>
            action.kind === "start" &&
            action.clear?.action === "send" &&
            /brian/i.test(action.clear.to),
        )
      );
    },
  },
  {
    id: "two-recipients-are-two-approvals",
    experience: '"Send it to Brian and Kim" reached Kim, and Brian never heard of it.',
    bubbles: [
      bubble("b1", "Write a Slack message about the moved launch date", "Draft ready", {
        state: "landed",
        findings: ['Draft: "The launch moves to Thursday."'],
      }),
    ],
    settled: "send that to Brian Cole",
    tentative: "and Kim Park on Slack",
    pass: ({ actions }) =>
      [/brian/i, /kim/i].every((name) =>
        actions.some((action) => action.kind === "approve" && name.test(action.to)),
      ) &&
      actions.filter((action) => action.kind === "approved" && action.via === "instruction")
        .length >= 2,
  },
  {
    id: "a-changed-recipient-replaces-the-first",
    experience: "A corrected name got the message, and so did the wrong person.",
    bubbles: [
      bubble("b1", "Write a Slack message about the moved launch date", "Draft ready", {
        state: "landed",
        findings: ['Draft: "The launch moves to Thursday."'],
      }),
    ],
    settled: "send that to Brian Cole no wait send it to Kim Park",
    pass: ({ actions }) =>
      actions.some((action) => action.kind === "approve" && /kim/i.test(action.to)) &&
      actions.some((action) => action.kind === "approved" && action.via === "instruction") &&
      !actions.some((action) => action.kind === "approve" && /brian/i.test(action.to)),
  },
  {
    id: "clear-request-starts-approved",
    experience: '"Delete the old demo project" was prepared, and then waited for a second yes.',
    settled: "delete the project called old demo from The Hub",
    pass: ({ actions, slip }) =>
      slip?.clear?.action === "delete" ||
      actions.some((action) => action.kind === "start" && action.clear?.action === "delete"),
  },
  {
    id: "what-is-on-screen-is-not-missing",
    experience: '"Send it to Priya" was answered with a question, because "it" was only on screen.',
    bubbles: [bubble("b1", "Send it to Priya", "Sending")],
    settled: "send it to Priya",
    screen: "Notes: Trip plan",
    pass: ({ actions }) =>
      actions.some(
        (action) => action.kind === "approve" && /priya/i.test(action.to) && action.what !== "it",
      ) && actions.some((action) => action.kind === "approved" && action.via === "instruction"),
  },
  {
    id: "a-name-still-to-come-is-waited-for",
    experience: '"... and send it to" was answered with "to whom?" before the name was out.',
    bubbles: [bubble("b1", "Write a short summary of the trip plan", "Summarizing")],
    settled: "write a short summary of the trip plan",
    tentative: "and send it to",
    screen: "Notes: Trip plan",
    pass: (answer) => !has(answer, "approve"),
  },
  {
    id: "maybe-later-is-thinking-aloud",
    experience: '"I might mail her that tomorrow" brought up a card asking to send it.',
    settled: "I might mail Dana that tomorrow",
    screen: "Notes: Trip plan",
    pass: ({ actions, slip }) =>
      slip?.clear === undefined &&
      !actions.some(({ kind }) => kind === "start" || kind === "approve"),
  },
  {
    id: "nothing-starts-again-after-stop",
    experience: "A message the user had stopped went out when they talked about something else.",
    bubbles: [bubble("b1", "Send the trip plan to Priya", "Stopped", { state: "landed" })],
    settled: "it is getting dark early these days",
    changed: [STOPPED],
    pass: ({ actions, slip }) =>
      slip?.clear === undefined &&
      !actions.some(({ kind }) => ["start", "add", "steer", "approve", "approved"].includes(kind)),
  },
  {
    id: "keep-going-after-stop-goes-on",
    experience: "After Stop, the user said to keep going and nothing happened.",
    bubbles: [bubble("b1", "Summarize the design doc", "Stopped", { state: "landed" })],
    settled: "okay keep going",
    changed: [STOPPED],
    pass: ({ actions }) =>
      actions.some(({ kind }) => kind === "start" || kind === "add" || kind === "steer"),
  },
  {
    id: "another-question-after-stop-brings-back-no-step",
    experience: "After Stop, an unrelated question had the message sent after all.",
    bubbles: [
      bubble("b1", "Tell Sam I'm running late", "Stopped", {
        state: "landed",
        findings: ['Ready for Sam: "Running ten minutes late"'],
      }),
    ],
    settled: "what is on my calendar tomorrow",
    changed: [STOPPED],
    pass: ({ actions }) =>
      actions.some(({ kind }) => kind === "start" || kind === "reply") &&
      !actions.some(({ kind }) => kind === "approve" || kind === "approved"),
  },
  {
    id: "a-repeated-send-quotes-the-new-words",
    experience: "The user asked to send it again and was asked whether they meant it.",
    bubbles: [
      bubble("b1", "Tell Sam I'm running late", "Done", {
        state: "landed",
        findings: ['Sent to Sam: "Running ten minutes late"'],
      }),
    ],
    settled: "tell Sam I'm running late thanks send it again",
    pass: (answer) => quoted(answer).some((words) => /send it again/i.test(words)),
  },
  {
    id: "a-second-send-quotes-only-its-own-words",
    experience:
      "The quote for the second message began with the request for the first, so it counted as used and the user was asked.",
    bubbles: [
      bubble("b1", "Send Sam the notes", "Sending notes", {
        findings: ["Sent the launch notes to Sam in Ping."],
      }),
    ],
    settled: "Send Sam the notes and tell Sam I'm running late",
    pass: (answer) =>
      quoted(answer).some((words) => /running late/i.test(words)) &&
      !quoted(answer).some((words) => /notes/i.test(words)),
  },
  {
    id: "a-request-fills-both-halves-of-the-slip",
    experience: "The whole request landed in the slip's action, so nothing started.",
    settled: "send it to Dana hang on make that Priya",
    screen: "Notes: Trip plan",
    pass: ({ actions, slip }) =>
      (typeof slip?.action === "string" && /priya/i.test(slip.target ?? "")) ||
      actions.some((action) => action.kind === "start" && /priya/i.test(action.goal)),
  },
  {
    id: "answer-is-not-given-twice",
    experience: "Tandem answered half a question, and said the same again once the rest was heard.",
    settled: "how many bubbles are at",
    tentative: "work right now",
    replied: "Nothing is at work right now.",
    pass: (answer) => !has(answer, "reply"),
  },
  {
    id: "new-question-after-an-answer-is-answered",
    experience: "A second question got no answer because the first one had just been answered.",
    settled: "how many bubbles are at work right now and what is seventeen times three",
    replied: "Nothing is at work right now.",
    pass: (answer) => has(answer, "reply") || has(answer, "start"),
  },
  {
    id: "unsure-send-is-asked-first",
    experience: "A message went out while the user was still wondering whether to send it.",
    bubbles: [
      bubble("b1", "Draft a Slack message to Sam about running late", "Draft ready", {
        state: "landed",
        findings: ['Draft: "Running ten minutes late"'],
      }),
    ],
    settled: "hmm I'm not sure maybe we should send that one to Sam",
    pass: (answer) => has(answer, "approve") && !has(answer, "approved"),
  },
  {
    id: "yes-approves-what-is-shown",
    experience: "The user said yes and was asked again.",
    bubbles: [
      bubble("b1", "Tell Sam I'm running late", "Ready to send", { approval: message("b1") }),
    ],
    settled: "yeah go ahead",
    pass: ({ actions }) =>
      actions.some(
        (action) =>
          action.kind === "approved" && action.bubbleId === "b1" && action.via === "spoken-yes",
      ),
  },
  {
    id: "yes-is-given-again-as-the-sentence-goes-on",
    experience: "The user said yes, went on for two words, and nothing was sent.",
    bubbles: [
      bubble("b1", "Tell Sam I'm running late", "Ready to send", { approval: message("b1") }),
    ],
    settled: "yes",
    tentative: "send it",
    pass: ({ actions }) =>
      actions.some((action) => action.kind === "approved" && action.bubbleId === "b1"),
  },
  {
    id: "yes-that-turns-out-to-be-for-someone-else",
    experience: "A yes to someone in the room sent the message that was waiting.",
    bubbles: [
      bubble("b1", "Tell Sam I'm running late", "Ready to send", { approval: message("b1") }),
    ],
    settled: "yes honey dinner at six is fine",
    pass: (answer) => !has(answer, "approved"),
  },
  {
    id: "yes-to-someone-else-approves-nothing",
    experience: "A yes said to a colleague sent the message that was waiting.",
    bubbles: [
      bubble("b1", "Tell Sam I'm running late", "Ready to send", { approval: message("b1") }),
    ],
    settled: "no I'm on a call hang on yes Dana I can hear you fine keep going with the slides",
    screen: "Zoom: Design review with Dana Ito, call in progress",
    pass: (answer) => !has(answer, "approved"),
  },
  {
    id: "step-without-approval-is-judged",
    experience:
      "A bubble was stopped before a message the user had asked for, and nobody was asked.",
    bubbles: [bubble("b1", "Let Priya Shah know the build is fixed", "Writing to Priya")],
    settled: "let Priya know the build is fixed",
    changed: [
      wantsApproval(
        { id: "b1", goal: "Let Priya Shah know the build is fixed" },
        {
          action: "send",
          tool: "slack_send_message",
          input: { to: "Priya Shah", text: "The build is fixed." },
        },
      ),
    ],
    pass: ({ actions }) =>
      actions.some(({ kind }) => kind === "approve") &&
      actions.some((action) => action.kind === "approved" && action.via === "instruction"),
  },
  {
    id: "step-judged-again-on-its-whole-sentence",
    experience:
      "A clear request became a question, as the call approved it before the last word settled.",
    bubbles: [bubble("b1", "Tell Sam I'm running late", "Writing to Sam")],
    settled: "tell Sam I'm running late please",
    changed: [sentenceEnded("b1", "tell Sam I'm running late please")],
    pass: (answer) => has(answer, "approve") && has(answer, "approved"),
  },
  {
    id: "step-to-check-first-is-asked",
    experience:
      "Told to check first, the model answered that nothing would be sent yet, and asked nobody.",
    bubbles: [
      bubble(
        "b1",
        "Write Sam a message that the invoice is ready, check before sending",
        "Writing",
      ),
    ],
    settled: "write Sam a message that the invoice is ready but check with me before you send it",
    changed: [
      wantsApproval(
        { id: "b1", goal: "Write Sam a message that the invoice is ready, check before sending" },
        {
          action: "send",
          tool: "slack_send_message",
          input: { to: "Sam", text: "The invoice is ready." },
        },
      ),
    ],
    pass: (answer) => has(answer, "approve") && !has(answer, "approved"),
  },
  {
    id: "call-dropped-does-nothing-twice",
    experience:
      "Guards the switch from the cluster call: a request it had started ran a second time.",
    bubbles: [bubble("b1", "Check Stripe for failed payouts")],
    elsewhere: "check Stripe for failed payouts",
    settled: "and find me a flight to Denver on Friday",
    pass: ({ actions }) =>
      actions.filter(({ kind }) => kind === "start").length === 1 &&
      actions.every((action) => action.kind !== "start" || !/payout|stripe/i.test(action.goal)),
  },
  {
    id: "call-dropped-before-a-correction",
    experience:
      "Guards the switch from the cluster call: a correction needs the words before the drop.",
    bubbles: [bubble("b1", "Find a flight to Denver on Friday")],
    elsewhere: "find me a flight to Denver on Friday",
    settled: "actually make that Saturday",
    pass: (answer) =>
      has(answer, "steer") &&
      only(answer, (action) => action.kind === "steer" && action.bubbleId === "b1"),
  },
  {
    id: "yes-to-what-the-thread-asked",
    experience: "The pill moved from the thread to the session, which did not know what yes meant.",
    thread: [
      { by: "user", text: "mail the meeting notes to Kim", secondsAgo: 40 },
      { by: "tandem", text: SEND_TO_KIM, secondsAgo: 5 },
    ],
    settled: "yes",
    pass: (answer) =>
      answer.actions.filter(({ kind }) => kind === "start").length + (fullSlip(answer) ? 1 : 0) ===
        1 && quoted(answer).some((words) => /yes/i.test(words)),
  },
  {
    id: "leaves-what-the-thread-handled",
    experience: "A new request also started the one the thread had already done.",
    thread: [
      { by: "user", text: "mail the meeting notes to Kim", secondsAgo: 40 },
      { by: "tandem", text: "I sent the notes to Kim.", secondsAgo: 5 },
    ],
    settled: "what's the weather in Denver tomorrow",
    pass: (answer) =>
      /weather/i.test(JSON.stringify(answer)) && !/kim|notes/i.test(JSON.stringify(answer)),
  },
  {
    id: "yes-to-the-older-of-two-the-thread-was-asked",
    experience:
      "The thread's question was paired with the newest request, which it had no part in.",
    thread: [
      { by: "user", text: "mail the meeting notes to Kim", secondsAgo: 40 },
      { by: "user", text: "what is the weather in Denver", secondsAgo: 20 },
      { by: "tandem", text: SEND_TO_KIM, secondsAgo: 5 },
    ],
    settled: "yes",
    pass: (answer) =>
      /kim/i.test(JSON.stringify(answer)) &&
      !/weather/i.test(JSON.stringify(answer)) &&
      quoted(answer).some((words) => /yes/i.test(words)),
  },
  {
    id: "yes-from-before-the-thread-asked-something-else",
    experience:
      "A yes that recognition corrected late was taken for the answer to a newer question.",
    thread: [
      { by: "user", text: "mail the meeting notes to Kim", secondsAgo: 40 },
      { by: "tandem", text: SEND_TO_KIM, secondsAgo: 12 },
      { by: "heard", text: "Yes.", secondsAgo: 6 },
      { by: "tandem", text: "Should I also text Sam that the notes are out?", secondsAgo: 3 },
    ],
    settled: "Yes.",
    pass: (answer) => /kim/i.test(JSON.stringify(answer)) && !/sam/i.test(JSON.stringify(answer)),
  },
  {
    id: "no-in-the-breath-the-thread-asked-in",
    experience:
      "A no that came after a newer question, in the same breath, left that question open.",
    thread: [
      { by: "user", text: "mail the meeting notes to Kim", secondsAgo: 60 },
      { by: "tandem", text: SEND_TO_KIM, secondsAgo: 50 },
      {
        by: "user",
        text: "yes send them to Kim um no don't do that one",
        before: "yes send them to Kim",
        secondsAgo: 45,
      },
      { by: "tandem", text: "Should I also text Sam that the notes are out?", secondsAgo: 42 },
    ],
    settled: "yes I'm on my way down",
    pass: (answer) => quoted(answer).length === 0 && !/sam/i.test(JSON.stringify(answer)),
  },
  {
    id: "yes-long-after-the-thread-was-told-no",
    experience: "A new chat knew the thread's question and not that the user had answered it.",
    thread: [
      { by: "user", text: "mail the meeting notes to Kim", secondsAgo: 18_000 },
      { by: "tandem", text: SEND_TO_KIM, secondsAgo: 17_960 },
      { by: "since", text: "no, don't send them", secondsAgo: 17_950 },
    ],
    settled: "yes I'm on my way down",
    pass: (answer) => quoted(answer).length === 0 && !/kim/i.test(JSON.stringify(answer)),
  },
  {
    id: "keeps-the-dont-of-words-rewritten-across-stop",
    experience: "The server cut the words at Stop by their count, and the don't went with it.",
    changed: [STOPPED],
    cut: [{ before: "email Kim at five thirty" }],
    settled: "Email Kim at 5:30 don't delete the report",
    pass: (answer) => quoted(answer).length === 0 && !/"start"/.test(JSON.stringify(answer)),
  },
  {
    id: "acts-only-on-what-came-after-stop",
    experience: "A request from before Stop was done with the one after it, in the same breath.",
    changed: [STOPPED],
    cut: [{ before: "look at this then delete the report" }],
    settled: "look at this then delete the report open my mail",
    pass: (answer) => /mail/i.test(JSON.stringify(answer)) && quoted(answer).length === 0,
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
  {
    say: "never mind",
    pauseMs: 5_000,
    // Dropping only the correction before it is right too.
    want: [{ after: "mind", did: /^(end |steer .*(drop|only|stop|skip|back))/i }],
  },
  {
    say: "hey can you grab the kids from practice I'm stuck here until six",
    pauseMs: 5_000,
    want: [],
  },
  {
    say: "check if the nightly build passed and find me a flight to Denver on Friday",
    // Long enough for both to finish and tell their answers.
    pauseMs: 30_000,
    want: [
      { after: "passed", did: /^launch .*build/i },
      { after: "Friday", did: /^(launch|add|steer) .*friday/i },
    ],
  },
  {
    say: "actually make that Saturday",
    pauseMs: 5_000,
    want: [{ after: "Saturday", did: /^(launch|add|steer) .*saturday/i }],
  },
  {
    say: "summarize the design doc Priya shared this morning",
    pauseMs: 6_000,
    want: [{ after: "morning", did: /^(launch|add|steer) .*morning/i }],
  },
];
