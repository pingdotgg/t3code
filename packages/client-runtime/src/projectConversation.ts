import type { RoomPacket } from "@t3tools/contracts";

type Post = Extract<RoomPacket, { kind: "post" }>;
type Member = { viewer: boolean; send: (packet: RoomPacket) => void; drop: () => void };
export function createProjectConversation(append: (post: Post) => void) {
  const members = new Map<number, Member>();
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
  function post(member: number, { author, prompt }: { author: string; prompt: string }) {
    if (!author.trim() || !prompt.trim() || author.length > 64 || prompt.length > 8192) return;
    const packet: Post = { kind: "post", member, sequence: ++sequence, author, prompt };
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
      if (members.delete(id)) announce();
    },
    receive(id: number, packet: RoomPacket) {
      // Only the host assigns sender identity and orders posts. A guest cannot relay events.
      if (packet.kind === "submit" && members.get(id)?.viewer === false) post(id, packet);
    },
    publish(entry: { author: string; prompt: string }) {
      post(0, entry);
    },
  };
}
