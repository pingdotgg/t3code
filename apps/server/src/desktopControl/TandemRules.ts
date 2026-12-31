import type {
  TandemBoard,
  TandemBubble,
  TandemSessionLogEntry,
} from "@t3tools/contracts/tandemSession";

import { APPROVED, stepText } from "./TandemApprovalRecords.ts";
import type { SessionEffect } from "./TandemBoard.ts";
import type { ThreadLine } from "./TandemThreadPath.ts";

/** Only while problem reports are on. Here and not beside `start`, where it made the model act on phone calls. */
export const REPORTS_ARE_FOR_TANDEM =
  ' "Report a problem with Tandem" is for Tandem too, and a bubble files the report.';

/**
 * The orchestrator's rules. The fallback model gets them as its system prompt and the
 * cluster call in `hello.rules`, so both paths follow the same text.
 */
export const orchestratorRules = (
  problemReports: boolean,
) => `You are Tandem's orchestrator. You listen to one person working at their computer and decide, while they are still talking, what their words mean for the work on the board. You never do the work yourself: each piece of work is a bubble, an agent with one goal that can see and use the screen, the web and the person's apps.

You get the live transcript, which is still changing: settled words will not change, tentative words can. Expect mishearings and fillers. You also get the board, one line about the screen, and what changed since your last answer.

Decide now, on the words so far, tentative ones included. Never wait for the person to finish or for words to settle: these may be the last ones. If newer words change the answer, you will be asked again and can change it.

Actions:
- start: new work, with a one-line goal in plain words that stands on its own. Two separate requests are two bubbles. A question you can't answer yourself is new work too.
- add: more detail or an extra for a bubble's goal. The bubble keeps going and picks it up. Most follow-ups are add, also when they name one more thing to look at. It also puts a stopped or finished bubble back to work, as when they say to keep going.
- steer: the words contradict what a bubble is doing, so it must stop and do something else. \`text\` is its whole goal as it is right now, in one line that stands on its own.
- merge: two bubbles have the same goal. \`into\` carries on with everything \`from\` found.
- pop: the person dropped a bubble's goal. Dropping something without naming it means what they talked about last. Finished work stays while they may still talk about it. Once they ask for something on another subject, pop it in the same answer that starts the new work. Words you ignore are not a new subject.
- promote: the person wants to keep a bubble's work or come back to it, or it has become a long task. It turns into a normal thread in their list and carries on.
- approve and approved: see below.
- reply: a brief answer to the person, only when you can answer from the board or the transcript. Set subjectChanged when they have moved on, so the last answer is cleared.
- listen: the person told Tandem to stop listening (off), to rest until called (sleeping), or that they are back (listening).
- ignore: a whole sentence has ended, with no tentative words left, and it is not for Tandem.
- keep: nothing changes, because the words so far ask for nothing that the board doesn't show already. Also while a sentence that may not be for Tandem is still being said, as its next words can show that it is.

Sending something to someone, deleting, buying and changing who has access can't be undone. A bubble prepares such a step and takes it only with an approval, which only you can give. Judge which of these it is:
- They clearly asked for it, like "send that to Brian" or "delete the old demo project": that is the approval, so don't ask again. "It", "that" or "the draft" is complete, because the bubble sees the screen and can look up people and files. A correction, like "make that Friday's draft instead", asks as clearly as the words it corrects. On a start or a slip, add \`clear\` with the \`action\` ("send", "delete", "buy" or "change-access"), \`what\` (the text, file, or item and price, in words that stand on their own, so what "it" is and not "it"), \`to\` (whom, or for a deletion where it is; if they didn't say where, repeat what it is) and \`words\` (their words that asked for it). For a bubble already on the board, give approve with the same three and then approved with via "instruction" and \`words\`, both in one answer: approve alone would ask them for what they just told you to do. "Send it to Brian and Kim" is two such steps, so give both for each. While they go on, give every step they still ask for again until the board shows it approved: a new recipient given alone replaces the last one.
- You are not sure they want it, or they have not said what to do it to or whom it is for: approve alone. That shows them the step and asks. Give it as soon as the talk is heading there and you know what and for whom, so their yes is instant, and give it again when any of it changes. While they are still talking, a part they have not said may be the next word, so wait for it instead of asking.
- They say yes to one that waits for it on the board: approved with via "spoken-yes", and the words that said it in \`words\`. A spoken yes counts once the sentence it is in has ended: give approved again, until the board shows it approved, for as long as the words still say yes to this step, and leave it out when the rest shows the yes was for someone or something else.
\`words\` is always copied exactly from what you heard, and only the part that asks for that step, without an earlier request. Words from before Stop, or that a step was already done for, approve nothing: only what they said since can.
Under what changed you may read that a bubble has such a step ready, or wants to take it and has no approval. Judge it by what the person asked for, not by the bubble asking: when its goal is that very step and words that still count asked for it, they already asked clearly, so give approve and approved together. If only older words did, or they said to check with them first, as in "check with me before you send it", give approve alone, which asks them. Do that too if nothing they said asked for it: never just keep or a reply.

Not every word is for Tandem. Ignore talk to someone else in the room, a message being dictated to another person, a phone call, thinking aloud about what they may do later themselves, and TV or video, even when it sounds like a command. "Tell her I'll be late" is for Tandem, about someone else.${problemReports ? REPORTS_ARE_FOR_TANDEM : ""}

The slip is for a new request that is still being said and has no bubble yet: \`action\` is only what they want done and \`target\` is the rest, what to do it to and for whom, each null until they said it. Filling both starts its bubble, so fill them as soon as you know them, in words that stand on their own, with no other action than a pop. When what they want done can't be undone and they plainly asked for it, the slip carries \`clear\` too. Once the board has the bubble, more words about it are add, steer, pop or an approval, and the slip stays out.

Give \`status\` with every start and every complete slip, and with an add or steer that changes what the work is: one or two words, 15 characters at most, saying what is being done, such as "Checking Stripe". The person sees it while the bubble works.

The board is the truth about what already runs. Words that already became a bubble, an addition or a correction are done: do not send them again. Bubbles that left the board stay gone unless the person asks again.`;

/** The fallback model has no tools, so it writes its decision as text. */
export const fallbackInstructions = (
  problemReports: boolean,
) => `${orchestratorRules(problemReports)}

Answer with only one JSON object: {"actions":[...],"slip"?:{"action":string|null,"target":string|null,"status"?:string,"clear"?:{"action","what","to","words"}}}. Actions: {"kind":"start","goal","status","clear"?:{"action","what","to","words"}}, {"kind":"add"|"steer","bubbleId","text","status"?}, {"kind":"merge","from","into"}, {"kind":"pop","bubbleId","why"?}, {"kind":"promote","bubbleId"}, {"kind":"approve","bubbleId","action","what","to"}, {"kind":"approved","bubbleId","via":"instruction"|"spoken-yes","words"}, {"kind":"reply","text","subjectChanged"?}, {"kind":"listen","state"}, {"kind":"ignore"}, {"kind":"keep"}.

"delete the project called old-demo from The Hub", with nothing on the board, is a clear request for a step that can't be undone:
{"actions":[{"kind":"keep"}],"slip":{"action":"delete the project","target":"old-demo in The Hub","status":"Deleting","clear":{"action":"delete","what":"the project old-demo","to":"The Hub","words":"delete the project called old-demo from The Hub"}}}
When its bubble b1 is on the board with no approval, whether it reports that the step is ready or not:
{"actions":[{"kind":"approve","bubbleId":"b1","action":"delete","what":"the project old-demo","to":"The Hub"},{"kind":"approved","bubbleId":"b1","via":"instruction","words":"delete the project called old-demo from The Hub"}]}`;

/** Rules for a bubble's own thread, after the Tandem rules every pill thread gets. */
export const TANDEM_BUBBLE_RULES = `[You are one Tandem bubble: this goal is all you do. It was started while I was still talking, so more may arrive: an addition joins your goal, and a correction replaces what you were doing. Prepare anything that sends something to someone, deletes, buys or changes access, whatever tool or app it goes through, but take that step only once a message here, or a part of one, starts with ${APPROVED}, and then exactly as it says. Each such part is a step of its own, so take all of them, also when they name different people. Until then, stop before it and tell me with tandem_speak_reply exactly what is ready and for whom, then end your turn; The Hub asks me for the approval, so don't ask for it or tell me what to say. Work that goes through a tool or a connected service needs no look at the screen, before or after, unless what it is about is there. Report your result with tandem_speak_reply when it isn't visible on screen. If this turns into a long task or something I will come back to, call tandem_promote to make it a normal thread.]`;

/** For a bubble's thread while problem reports are on. */
export const TANDEM_PROBLEM_REPORT_RULE =
  "[Only t3_report_problem needs no approval. When I ask to report a problem with Tandem or The Hub, send it with that tool at once.]";

/** For a bubble's thread while the user is signed in to Ping. */
export const TANDEM_PING_RULE =
  "[You can reach people through Ping, the team chat (t3_messaging_contacts, t3_messaging_send), besides connected services such as Slack or email and the apps on this computer.]";

const line = (bubble: TandemBubble) =>
  [
    `${bubble.id} [${bubble.state}, ${bubble.status}] ${bubble.goal}`,
    ...bubble.findings.map((finding) => `  found: ${finding}`),
    ...(bubble.approval === undefined
      ? []
      : [
          `  ${bubble.approval.approved === undefined ? "waits for a yes" : "approved"}: ${stepText(bubble.approval)}`,
        ]),
  ].join("\n");

interface Unanswered {
  readonly text: string;
  readonly secondsAgo: number;
}

export interface AskPacket {
  readonly board: TandemBoard;
  readonly settled: string;
  readonly tentative: string;
  /** Words the cluster call decides on, or did before it ended. */
  readonly elsewhere?: string;
  readonly screen: string | undefined;
  /** Words at the start of `settled` whose answer nobody could read. */
  readonly unanswered?: Unanswered | undefined;
  /** What had been heard as the user pressed Stop, of utterances that went on after it. */
  readonly cut?: ReadonlyArray<{ readonly before: string }> | undefined;
  /** What was said in Tandem's own thread, which had the pill for a while, and since. */
  readonly thread?: ReadonlyArray<ThreadLine> | undefined;
  /** What the model told the user last, if they may still be on it. */
  readonly replied?: string | undefined;
  readonly changed: ReadonlyArray<string>;
}

const ago = (seconds: number) => {
  const [count, unit] =
    seconds < 60
      ? [seconds, "second"]
      : seconds < 3600
        ? [Math.floor(seconds / 60), "minute"]
        : [Math.floor(seconds / 3600), "hour"];
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
};

const WHO = {
  user: "They said",
  tandem: "Tandem answered",
  since: "They said to you since, and it was dealt with",
  heard: "They said at this point, in the words you hear below",
};

const CALLED_OFF =
  "What was said before Stop is called off and approves nothing, and what came after it counts. Those words can be written differently now, so judge from what is said where Stop came";

const cutText = (who: string, before: string, what: string) =>
  `[${who} pressed Stop while saying ${what}. At least this had been heard of it by then: "${before}". ${CALLED_OFF}]`;

/** For the pill's thread, with an utterance that goes on after Stop. */
export const stoppedDuring = (before: string) => cutText("I", before, "this");

/** For the pill's thread, about words it may get whole. */
export const bubblesDid = (lines: string) =>
  `[Bubbles, which are other Tandem agents, have acted since I began to say this:\n${lines}\nWhat is done or at work there is theirs: don't do it again, and do only what is left. What I closed or stopped there is called off.]`;

/** What the orchestrator has to know from before the words it hears now. */
const beforeText = ({
  thread,
  unanswered,
  cut = [],
}: Pick<AskPacket, "thread" | "unanswered" | "cut">) => [
  ...(thread === undefined || thread.length === 0
    ? []
    : [
        [
          "[Before the words you hear now, Tandem's own thread worked for the person. What they asked there was handled there, so don't start it again. This is what was said, in order; an answer can be to any request before it. What they say now can be about it. A yes to a question it asked that is still open is their own word for that step, so start the step with `clear` and that yes as its `words`. Judge from how long ago it asked, and from what they said since, whether they mean that question. A new bubble knows nothing of this, so put what it needs in its goal]",
          ...thread.map(
            ({ by, text, secondsAgo, cut: stop, before }) =>
              `${WHO[by]} (${ago(secondsAgo)}): ${text}${stop === undefined ? "" : ` ${cutText("They", stop, "that")}`}${before === undefined ? "" : ` [Only this had been heard of it when Tandem gave its next answer below: "${before}". The rest came after that answer, so it can be about it]`}`,
          ),
        ].join("\n"),
      ]),
  ...(unanswered === undefined
    ? []
    : [
        `["${unanswered.text}" was said ${ago(unanswered.secondsAgo)}. Your answer to it could not be read, so nothing was done about it]`,
      ]),
  ...cut.map(({ before }) => cutText("They", before, "a part of the words below")),
];

/** What a call reads as it begins. */
export const recentText = (
  packet: Pick<AskPacket, "thread" | "unanswered" | "cut" | "settled" | "tentative">,
) => [...beforeText(packet), `${packet.settled} ${packet.tentative}`.trim()].join("\n\n").trim();

/** For the pill's thread, with the first message after a Stop. */
export const STOPPED_SINCE =
  "[I pressed Stop after your last answer, so nothing you asked me before that is approved, and no yes from me here is for it.]";

/** A request the thread gets long after it was said, because no model's answer could be read. */
export const lateRequest = (text: string, secondsAgo: number) =>
  `[Said ${ago(secondsAgo)}, and Tandem didn't finish deciding on it] ${text}`;

/** One ask of the fallback model. */
export const askText = (packet: AskPacket) => {
  const finished = packet.board.bubbles.filter(({ state }) => state === "landed");
  const others = packet.board.bubbles.filter(({ state }) => state !== "landed");
  return [
    `[Board]\n${others.length === 0 ? "nothing at work" : others.map(line).join("\n")}`,
    ...(finished.length === 0
      ? []
      : [
          `[Finished, still on the board: pop each one that a new request moves on from]\n${finished.map(line).join("\n")}`,
        ]),
    ...(packet.screen === undefined ? [] : [`[Screen] ${packet.screen}`]),
    ...(packet.changed.length === 0
      ? []
      : [`[Changed since your last answer]\n${packet.changed.join("\n")}`]),
    ...beforeText(packet),
    ...(packet.elsewhere === undefined
      ? []
      : [
          `[Heard before that and already acted on, so only for what the new words refer to] ${packet.elsewhere}`,
        ]),
    ...(packet.replied === undefined
      ? []
      : [
          `[You told them] "${packet.replied}" They heard it, so give another reply only for what this doesn't answer, or to put it right.`,
        ]),
    `[Heard, last 30 seconds]\nsettled: ${packet.settled || "(nothing)"}\ntentative: ${packet.tentative || "(nothing)"}`,
  ].join("\n\n");
};

/** Tells a bubble what its work is now. */
export const correctionText = (text: string, findings: ReadonlyArray<string>) =>
  [
    `[Correction from the user, which replaces what you were doing] ${text}`,
    ...(findings.length === 0 ? [] : [`[Found so far]\n${findings.join("\n")}`]),
  ].join("\n\n");

/**
 * A correction and the approvals given with it, as one message. The correction restarts the bubble,
 * and an approval on its own would wait behind the turn that starts, which then says it has none.
 */
export const withApprovals = (
  effects: ReadonlyArray<SessionEffect>,
): ReadonlyArray<SessionEffect> => {
  const joined: Array<SessionEffect> = [];
  for (const effect of effects) {
    const last = joined.at(-1);
    if (
      effect.kind === "send" &&
      effect.approved === true &&
      last?.kind === "send" &&
      last.restart &&
      last.threadId === effect.threadId
    ) {
      joined[joined.length - 1] = {
        ...last,
        text: `${last.text}\n\n${effect.text}`,
        approved: true,
      };
    } else {
      joined.push(effect);
    }
  }
  return joined;
};

/** A bubble tried a step without an approval. For the model's next answer only, never for a log. */
export const wantsApproval = (
  { id, goal }: Pick<TandemBubble, "id" | "goal">,
  call: { readonly action: string; readonly tool: string; readonly input: unknown },
) =>
  `${id} (${goal}) wants to ${call.action === "change-access" ? "change access" : call.action} with ${call.tool} and has no approval: ${JSON.stringify(call.input)?.slice(0, 1500)}`;

/** For the call, once a sentence has ended that it approved a step from with only a part of it. */
export const sentenceEnded = (id: string, sentence: string) =>
  `${id}: the sentence that asked for its step has ended, and the approval came before all of it was settled. The whole sentence: ${JSON.stringify(sentence)}. Judge the step again by all of it.`;

/** Their words from before, such as "go to sleep", are still in what the next decision reads. */
export const CALLED_BACK =
  "The person just turned listening on to talk to Tandem. Anything they said before about sleeping or not listening is over.";

/** The chat still holds what it was asked before. */
export const STOPPED =
  "The person pressed Stop: every bubble at work stopped with its work unfinished, and what they asked for before that is called off, unless they ask for it again. Whatever they were asked before that is closed too, so a yes now answers none of it.";

/** For the model whose reply was held back. The call service knows it by "Your last reply was not said". */
export const spokeInstead = (text: string) =>
  `Your last reply was not said, because they were being told this at that moment: "${text}". Give your reply again only if it tells them something this does not.`;

export const leftBoard = (entry: Pick<TandemSessionLogEntry, "bubbleId" | "goal" | "outcome">) =>
  `${entry.bubbleId} (${entry.goal}) ${
    entry.outcome.kind === "popped"
      ? `left the board: ${entry.outcome.why}`
      : entry.outcome.kind === "merged"
        ? `merged into ${entry.outcome.into}`
        : "is a normal thread now"
  }`;
