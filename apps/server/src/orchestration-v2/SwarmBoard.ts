import type { SwarmMessage, SwarmPeer, SwarmTokens } from "@t3tools/contracts";

export function mentions(text: string) {
  const names = Array.from(
    text.matchAll(/(?<![a-z0-9_@-])@([a-z0-9_-]{1,24})(?![a-z0-9_-])/gi),
    (m) => m[1]!,
  );
  return [...new Set(names.map((n) => n.toLowerCase()))];
}

export function resolveDelivery(
  live: readonly string[],
  author: string | undefined,
  wake: readonly string[] = [],
  steer: readonly string[] = [],
) {
  const eligible = new Set(["coordinator", ...live]);
  if (author !== undefined) eligible.delete(author);
  const expand = (targets: readonly string[]) => {
    const names = new Set<string>();
    for (const target of targets) {
      const name = target.trim().replace(/^@/, "").toLowerCase();
      if (name === "everyone") {
        for (const recipient of eligible) names.add(recipient);
      } else if (eligible.has(name)) names.add(name);
    }
    return names;
  };
  const urgent = expand(steer);
  return { wake: [...expand(wake)].filter((name) => !urgent.has(name)), steer: [...urgent] };
}

export function alerts(peer: SwarmPeer) {
  return [
    "coordinator",
    ...(["coordinator", "user", peer.name].includes(peer.spawnedBy) ? [] : [peer.spawnedBy]),
  ];
}

export function totals(peers: readonly SwarmPeer[]): SwarmTokens {
  const input = peers.reduce((sum, p) => sum + p.tokens.input, 0);
  const output = peers.reduce((sum, p) => sum + p.tokens.output, 0);
  const status = peers.every((p) => p.tokens.status === "complete")
    ? "complete"
    : peers.every((p) => p.tokens.status === "unavailable")
      ? "unavailable"
      : "partial";
  return { input, output, total: input + output, status };
}

// Advance only over complete rows. The full first row remains readable if even it is too large.
export function wakeText(
  swarmId: string,
  name: string,
  rows: readonly SwarmMessage[],
  more: boolean,
  offset = 0,
) {
  let text = `Swarm ${swarmId} for @${name}\n`;
  let through = rows[0]!.seq - 1;
  let nextOffset = 0;
  for (const row of rows) {
    const line = `#${row.seq} ${row.author} (${row.kind}) ${row.text}${row.attachments?.length ? " " + JSON.stringify(row.attachments) : ""}\n`;
    const rest = row === rows[0] ? line.slice(offset) : line;
    if (text.length + rest.length > 11500) {
      if (row === rows[0]) {
        const end = 11500 - text.length;
        // Never split a surrogate pair between turns.
        const chunk = rest.slice(0, end).replace(/[\uD800-\uDBFF]$/u, "");
        text += chunk;
        nextOffset = offset + chunk.length;
      }
      more = true;
      break;
    }
    through = row.seq;
    text += rest;
  }
  if (more) text += `\nRead the remaining messages with swarm_read afterSeq=${through}.`;
  return { text, through, offset: nextOffset };
}
