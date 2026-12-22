import type {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  SwarmDetails,
  SwarmMessage,
  SwarmPeer,
} from "@t3tools/contracts";

import { markdownText } from "./state/subagentDisplay.ts";
import { subagentRequest } from "./state/threadShell.ts";

/** The name a swarm's messages give the thread that started it, and the person using the app. */
export const SWARM_COORDINATOR = "coordinator";
export const SWARM_USER = "user";
export const SWARM_EVERYONE = "everyone";

const PEER_BUGS = [
  "ladybug",
  "butterfly",
  "beetle",
  "spider",
  "ant",
  "snail",
  "fly",
  "caterpillar",
] as const;
export type SwarmBug = "bee" | (typeof PEER_BUGS)[number];

export interface SwarmLook {
  readonly bug: SwarmBug;
  /** Which bug's colour it wears: its own, until a swarm has more agents than there are bugs. */
  readonly colour: SwarmBug;
}

const COORDINATOR_LOOK: SwarmLook = { bug: "bee", colour: "bee" };

/** An agent keeps its look for the swarm's whole life, since agents only ever join at the end. */
export function swarmLook(peers: ReadonlyArray<Pick<SwarmPeer, "name">>, name: string): SwarmLook {
  const index = peers.findIndex((peer) => peer.name === name);
  if (index < 0) return COORDINATOR_LOOK;
  const round = Math.floor(index / PEER_BUGS.length);
  return {
    bug: PEER_BUGS[index % PEER_BUGS.length]!,
    colour: PEER_BUGS[(index + round * 3) % PEER_BUGS.length]!,
  };
}

export type SwarmAgentState =
  | "approval"
  | "input"
  | "working"
  | "waiting"
  | "failed"
  | "stopped"
  | "finished";

/** `shell` is the agent's own thread where this client lists it, which knows what it asks for. */
export function swarmAgentState(
  peer: Pick<SwarmPeer, "state">,
  swarm: Pick<SwarmDetails["swarm"], "status">,
  shell: OrchestrationV2ThreadShell | null,
): SwarmAgentState {
  if (peer.state === "killed") return "stopped";
  const request = shell === null ? null : subagentRequest(shell);
  if (request !== null) return request === "approval" ? "approval" : "input";
  if (peer.state === "working") return "working";
  if (peer.state === "error") return "failed";
  return swarm.status === "settled" ? "finished" : "waiting";
}

/** Whose thread a name stands for; null for the person using the app and for names no one has. */
export function swarmMember(
  details: Pick<SwarmDetails, "swarm" | "peers">,
  environmentId: EnvironmentId,
  name: string,
): Pick<SwarmPeer, "name" | "environmentId" | "threadId"> | null {
  return name === SWARM_COORDINATOR
    ? { name, environmentId, threadId: details.swarm.coordinatorThreadId }
    : (details.peers.find((peer) => peer.name === name) ?? null);
}

/** Who a message reached, by name; its author is never among them. */
export function swarmRecipients(
  message: Pick<SwarmMessage, "author" | "mentions" | "wake" | "steer">,
): ReadonlyArray<string> {
  const names = new Set([...(message.steer ?? []), ...(message.wake ?? []), ...message.mentions]);
  names.delete(message.author);
  return [...names];
}

/** Whether `recipients` leave out no one who was in the swarm when the message was sent. */
export function reachesEveryone(
  message: Pick<SwarmMessage, "author" | "createdAt">,
  recipients: ReadonlyArray<string>,
  peers: ReadonlyArray<Pick<SwarmPeer, "name" | "joinedAt" | "killedAt">>,
): boolean {
  if (recipients.includes(SWARM_EVERYONE)) return true;
  if (recipients.length < 2) return false;
  const members = [
    SWARM_COORDINATOR,
    ...peers
      .filter(
        (peer) =>
          peer.joinedAt <= message.createdAt &&
          (peer.killedAt === null || peer.killedAt > message.createdAt),
      )
      .map((peer) => peer.name),
  ];
  return members.every((name) => name === message.author || recipients.includes(name));
}

export type SwarmEvent =
  | { readonly type: "joined"; readonly name: string; readonly model: string }
  | { readonly type: "stopped"; readonly name: string }
  | { readonly type: "ended" }
  /** `name` is null when no agent was working at all. */
  | { readonly type: "quiet"; readonly name: string | null; readonly minutes: number }
  | { readonly type: "other"; readonly text: string };

/**
 * What a system message reports. The server writes these for agents to read (`SwarmEngine`), so
 * wording this does not know is shown as it came.
 */
export function swarmEvent(message: Pick<SwarmMessage, "text">): SwarmEvent {
  const { text } = message;
  const joined = /^(\S+) joined using \S+ \((.+)\)\.$/.exec(text);
  if (joined) return { type: "joined", name: joined[1]!, model: joined[2]! };
  const stopped = /^(\S+) was stopped\.$/.exec(text);
  if (stopped) return { type: "stopped", name: stopped[1]! };
  if (text.startsWith("Settled. ")) return { type: "ended" };
  const quiet =
    /(?:(\S+) is working without new run activity|No peers are working and the board has been quiet) for (\d+) seconds\./.exec(
      text,
    );
  if (quiet) {
    return {
      type: "quiet",
      name: quiet[1] ?? null,
      minutes: Math.max(1, Math.round(Number(quiet[2]) / 60)),
    };
  }
  return { type: "other", text };
}

/**
 * Whose failure an error message reports and what went wrong. The account, model and machine the
 * server adds for agents are dropped: the agent's own row has them.
 */
export function swarmFailure(message: Pick<SwarmMessage, "author" | "text">): {
  readonly name: string;
  readonly error: string;
} {
  const text = message.text.replace(/^(?:@[a-z0-9_-]+\s+)+/i, "");
  const failed = /^(\S+) failed on \S+ \([^\n]*?, [^\s,)]+\): ([\s\S]+)$/.exec(text);
  return failed ? { name: failed[1]!, error: failed[2]! } : { name: message.author, error: text };
}

/** Markdown without its tables and code blocks, which are noise once squeezed onto a line. */
const withoutBlocks = (markdown: string) =>
  markdown
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|$(?![\s\S]))/gm, "")
    .replace(/^[ \t]*\|.*$/gm, "");

const PREVIEW_LINES = 6;
const PREVIEW_CHARACTERS = 420;

/** The opening of a long message as plain text, or null for one short enough to show whole. */
export function swarmMessagePreview(text: string): string | null {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length <= PREVIEW_LINES && text.length <= PREVIEW_CHARACTERS) return null;
  const prose = withoutBlocks(text)
    .split("\n")
    .filter((line) => line.trim() !== "");
  return markdownText((prose.length > 0 ? prose : lines).slice(0, PREVIEW_LINES).join("\n")).slice(
    0,
    PREVIEW_CHARACTERS * 2,
  );
}

/** Text on one line, for a row that only hints at it. */
export function swarmSnippet(text: string): string {
  const opening = text.slice(0, 1_000);
  const line = (markdown: string) => markdownText(markdown).replace(/\s+/g, " ").trim();
  return line(withoutBlocks(opening)) || line(opening);
}

/** What an agent is there for: the opening sentence of its brief, without "You are the". */
export function swarmJob(brief: string): string {
  const opening = brief.split("\n").find((line) => line.trim() !== "") ?? "";
  const sentence = /^.*?[.!?](?=\s|$)/.exec(swarmSnippet(opening))?.[0] ?? swarmSnippet(opening);
  const job = sentence.replace(/^you are (?:(?:the|an?) )?/i, "").replace(/\.$/, "");
  return job.charAt(0).toUpperCase() + job.slice(1);
}

export interface SwarmLink {
  readonly pair: readonly [string, string];
  /** Messages each of the two sent the other, in the order of `pair`. */
  readonly sent: readonly [number, number];
  readonly total: number;
}

/** How many messages went between each two members. */
export function swarmLinks(
  messages: ReadonlyArray<SwarmMessage>,
  members: ReadonlyArray<string>,
): ReadonlyArray<SwarmLink> {
  const order = new Map(members.map((name, index) => [name, index]));
  const links = new Map<string, { pair: [string, string]; sent: [number, number] }>();
  for (const message of messages) {
    const from = order.get(message.author);
    if (message.kind !== "message" || from === undefined) continue;
    const recipients = swarmRecipients(message);
    const targets = recipients.includes(SWARM_EVERYONE)
      ? members.filter((name) => name !== message.author && name !== SWARM_USER)
      : recipients;
    for (const target of targets) {
      const to = order.get(target);
      if (to === undefined) continue;
      const pair: [string, string] =
        from < to ? [message.author, target] : [target, message.author];
      const key = pair.join(" ");
      let link = links.get(key);
      if (link === undefined) links.set(key, (link = { pair, sent: [0, 0] }));
      link.sent[from < to ? 0 : 1] += 1;
    }
  }
  return Array.from(links.values(), ({ pair, sent }) => ({
    pair,
    sent,
    total: sent[0] + sent[1],
  }));
}

/**
 * Where each member stands on the map, as fractions of its width and height: the coordinator in
 * the middle and everyone else around it, or the only two side by side.
 */
export function swarmMapLayout(
  members: ReadonlyArray<string>,
): ReadonlyMap<string, { readonly x: number; readonly y: number }> {
  const [first, ...others] = members;
  const places = new Map<string, { x: number; y: number }>();
  if (first === undefined) return places;
  if (others.length === 0) return places.set(first, { x: 0.5, y: 0.5 });
  if (others.length === 1) {
    return places.set(first, { x: 0.25, y: 0.5 }).set(others[0]!, { x: 0.75, y: 0.5 });
  }
  places.set(first, { x: 0.5, y: 0.5 });
  // Two agents stand left and right; from three on, the first stands on top.
  const start = others.length === 2 ? Math.PI : -Math.PI / 2;
  others.forEach((name, index) => {
    const angle = start + (index / others.length) * Math.PI * 2;
    places.set(name, { x: 0.5 + Math.cos(angle) * 0.36, y: 0.5 + Math.sin(angle) * 0.36 });
  });
  return places;
}

const MENTION = /(?<![a-z0-9_@-])@([a-z0-9_-]{1,24})(?![a-z0-9_-])/gi;

/** Every `@name` in `text`, whether or not someone has that name. */
export function swarmMentions(text: string): ReadonlyArray<{
  readonly name: string;
  readonly index: number;
  readonly text: string;
}> {
  return Array.from(text.matchAll(MENTION), (match) => ({
    name: match[1]!.toLowerCase(),
    index: match.index,
    text: match[0],
  }));
}

/** The members a draft names with `@`, among `members`. */
export function swarmDraftMentions(
  text: string,
  members: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const named = new Set(swarmMentions(text).map((mention) => mention.name));
  return named.has(SWARM_EVERYONE) ? members : members.filter((name) => named.has(name));
}
