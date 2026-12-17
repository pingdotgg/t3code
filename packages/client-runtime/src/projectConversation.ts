import type { RoomPacket } from "@t3tools/contracts";

type Post = Extract<RoomPacket, { kind: "post" }>;
type Submission = Omit<Extract<RoomPacket, { kind: "submit" }>, "kind">;
type Member = { viewer: boolean; send: (packet: RoomPacket) => void; drop: () => void };
export function createProjectConversation(append: (post: Post) => void) {
  const members = new Map<number, Member>();
  const live = new Map<number, Submission>();
  let sequence = 0;
  function multicast(packet: (id: number, member: Member) => RoomPacket) {
    const failed: Member[] = [];
    for (const [id, member] of members) {
      try {
        member.send(packet(id, member));
      } catch {
        failed.push(member);
      }
    }
    for (const member of failed) member.drop();
  }
  function announce() {
    multicast((member, { viewer }) => ({
      kind: "membership",
      member,
      viewer,
      count: members.size + 1,
    }));
  }
  function post(member: number, { author, prompt, turn }: Submission) {
    if (!author.trim() || !prompt.trim() || author.length > 64 || prompt.length > 8192) return;
    if (turn) {
      const prior = live.get(member);
      if (
        prior &&
        (prior.turn?.id !== turn.id || prior.prompt !== prompt || prior.author !== author)
      )
        return;
      if (turn.state === "live") live.set(member, { author, prompt, turn });
      else live.delete(member);
    }
    const packet: Post = {
      kind: "post",
      member,
      sequence: ++sequence,
      author,
      prompt,
      ...(turn && { turn }),
    };
    append(packet);
    multicast(() => packet);
  }
  return {
    join(id: number, member: Member) {
      if (id <= 0 || members.has(id)) throw new Error("Duplicate membership");
      members.set(id, member);
      announce();
    },
    remove(id: number) {
      if (!members.delete(id)) return;
      const prior = live.get(id);
      if (prior?.turn) post(id, { ...prior, turn: { ...prior.turn, state: "stopped" } });
      announce();
    },
    receive(id: number, packet: RoomPacket) {
      // Only the host assigns sender identity and orders posts. A guest cannot relay events.
      if (packet.kind === "submit" && members.get(id)?.viewer === false) post(id, packet);
    },
    publish(entry: Submission) {
      post(0, entry);
    },
  };
}

export type RoomProjection = {
  readonly runs: readonly { id: string; userMessageId: string; status: string }[];
  readonly messages: readonly { id: string; runId: string | null; role: string; text: string }[];
};

export function roomTurn(projection: RoomProjection | null, runId?: string) {
  if (!projection) return;
  const run =
    runId === undefined
      ? projection.runs.at(-1)
      : projection.runs.findLast((row) => row.id === runId);
  if (!run || run.status === "rolled_back") return;
  const prompt = projection.messages
    .findLast((row) => row.id === run.userMessageId && row.role === "user")
    ?.text.trim();
  if (!prompt || prompt.length > 8192) return;
  let reply = "";
  for (const message of projection.messages) {
    if (message.runId !== run.id || message.role !== "assistant" || !message.text) continue;
    reply += (reply ? "\n\n" : "") + message.text;
    if (reply.length > 8192)
      return {
        runId: run.id,
        prompt,
        reply: reply.slice(0, 8191) + "…",
        state: "stopped" as const,
      };
  }
  const state =
    run.status === "completed"
      ? ("done" as const)
      : run.status === "failed" || run.status === "cancelled" || run.status === "interrupted"
        ? ("stopped" as const)
        : ("live" as const);
  return { runId: run.id, prompt, reply, state };
}
