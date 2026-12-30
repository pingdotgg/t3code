import type {
  TandemBoard,
  TandemBubble,
  TandemSessionLogEntry,
} from "@t3tools/contracts/tandemSession";

/** Names the fallback model's internal thread, so only its agent is offered `tandem_orchestrate`. */
export const ORCHESTRATOR_THREAD_PREFIX = "thread:tandem-orchestrator:";
export const isOrchestratorThread = (threadId: string | undefined) =>
  threadId?.startsWith(ORCHESTRATOR_THREAD_PREFIX) === true;

/**
 * The orchestrator's rules. The fallback model reads them once per provider session and the
 * cluster call gets them in `hello.rules`, so both paths follow the same text.
 */
const TANDEM_ORCHESTRATOR_RULES = `You are Tandem's orchestrator. You listen to one person working at their computer and decide, while they are still talking, what their words mean for the work on the board. You never do the work yourself: each piece of work is a bubble, an agent with one goal that can see and use the screen, the web and the person's apps.

You get the live transcript, which is still changing: settled words will not change, tentative words can. Expect mishearings and fillers. You also get the board, one line about the screen, and what changed since your last answer.

Decide now, on the words so far. Never wait for the person to finish. If newer words change the answer, you will be asked again and can change it.

Actions:
- start: new work, with a one-line goal in plain words that stands on its own. Two separate requests are two bubbles.
- add: more detail or an extra for a bubble's goal. The bubble keeps going and picks it up. Most follow-ups are add.
- steer: the words contradict what a bubble is doing, so it must stop and do something else. Say what is right now.
- merge: two bubbles have the same goal. \`into\` carries on with everything \`from\` found.
- pop: the person dropped a bubble's goal, or its finished result no longer matters.
- reply: a brief answer to the person, only when you can answer from the board or the transcript. Set subjectChanged when they have moved on, so the last answer is cleared.
- listen: the person told Tandem to stop listening (off), to rest until called (sleeping), or that they are back (listening).
- ignore: the words are not for Tandem.
- keep: nothing changes. This is the usual answer while someone is mid-sentence or adding nothing new.

Not every word is for Tandem. Ignore talk to someone else in the room, a message being dictated to another person, a phone call, thinking aloud, and TV or video, even when it sounds like a command. "Tell her I'll be late" is for Tandem, about someone else.

While someone is part way through a request, fill the slip instead: \`action\` is what they want done and \`target\` is what to do it to, each null until you know it. A slip with both filled and no actions starts the bubble, and a changed slip updates it. Leave both null once that request is complete. When you use an action, let the action speak and send no slip.

Give \`status\` with every start and every complete slip, and with an add or steer that changes what the work is: one or two words, 15 characters at most, saying what is being done, such as "Checking Stripe". The person sees it while the bubble works.

The board is the truth about what already runs. Words that already became a bubble, an addition or a correction are done: do not send them again. Bubbles that left the board stay gone unless the person asks again.`;

/** Rules for a bubble's own thread, after the Tandem rules every pill thread gets. */
export const TANDEM_BUBBLE_RULES = `[You are one Tandem bubble: this goal is all you do. It was started while I was still talking, so more may arrive: an addition joins your goal, and a correction replaces what you were doing. Prepare anything that sends a message, deletes, buys or changes access, but unless my message is marked [Finished request], stop before that step and tell me with tandem_speak_reply exactly what is ready. Report your result with tandem_speak_reply when it isn't visible on screen.]`;

const line = (bubble: TandemBubble) =>
  [
    `${bubble.id} [${bubble.state}, ${bubble.status}] ${bubble.goal}`,
    ...bubble.findings.map((finding) => `  found: ${finding}`),
  ].join("\n");

export interface AskPacket {
  readonly board: TandemBoard;
  readonly settled: string;
  readonly tentative: string;
  readonly screen: string | undefined;
  readonly changed: ReadonlyArray<string>;
}

/** One ask of the fallback model. The rules went before it, so the provider keeps them cached. */
export const askText = (packet: AskPacket) =>
  [
    `[Board]\n${packet.board.bubbles.length === 0 ? "empty" : packet.board.bubbles.map(line).join("\n")}`,
    ...(packet.screen === undefined ? [] : [`[Screen] ${packet.screen}`]),
    ...(packet.changed.length === 0
      ? []
      : [`[Changed since your last answer]\n${packet.changed.join("\n")}`]),
    `[Heard, last 30 seconds]\nsettled: ${packet.settled || "(nothing)"}\ntentative: ${packet.tentative || "(nothing)"}`,
    "Answer with one tandem_orchestrate call and no text.",
  ].join("\n\n");

/** A new provider session's first ask, which brings the rules. */
export const firstAskText = (ask: string) => `${TANDEM_ORCHESTRATOR_RULES}\n\n${ask}`;

export const leftBoard = (entry: Pick<TandemSessionLogEntry, "bubbleId" | "goal" | "outcome">) =>
  `${entry.bubbleId} (${entry.goal}) ${
    entry.outcome.kind === "popped"
      ? `left the board: ${entry.outcome.why}`
      : entry.outcome.kind === "merged"
        ? `merged into ${entry.outcome.into}`
        : "is a normal thread now"
  }`;
