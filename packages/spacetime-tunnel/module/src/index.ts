import { schema, t, table, SenderError } from "spacetimedb/server";

// Whoever publishes the database: the relay, or a host that made its own tunnel.
const owner = table({ name: "owner" }, { identity: t.identity().primaryKey() });

// The identities besides the owner allowed to connect: the host for good, and the client's
// identities until they expire. The relay gives a client a new identity each time it connects.
const peer = table(
  { name: "peer" },
  { identity: t.identity().primaryKey(), until: t.option(t.timestamp()) },
);

// Bytes in flight. Event rows reach subscribers when the sending transaction commits and are
// never stored, so the database keeps no traffic between transactions.
const frame = table(
  { name: "frame", public: true, event: true },
  {
    sender: t.identity(),
    stream: t.u64(),
    seq: t.u32(),
    kind: t.u8(),
    meta: t.string(),
    data: t.byteArray(),
  },
);

const spacetimedb = schema({ owner, peer, frame });
export default spacetimedb;

export const init = spacetimedb.init((ctx) => {
  ctx.db.owner.insert({ identity: ctx.sender });
});

type Peer = { readonly until: { readonly microsSinceUnixEpoch: bigint } | undefined };
type Now = { readonly timestamp: { readonly microsSinceUnixEpoch: bigint } };
const expired = (peer: Peer, ctx: Now) =>
  peer.until !== undefined && peer.until.microsSinceUnixEpoch <= ctx.timestamp.microsSinceUnixEpoch;

export const onConnect = spacetimedb.clientConnected((ctx) => {
  if (ctx.db.owner.identity.find(ctx.sender)) return;
  const peer = ctx.db.peer.identity.find(ctx.sender);
  if (peer && !expired(peer, ctx)) return;
  throw new SenderError("This identity may not use this tunnel.");
});

/** Lets `identity` connect, for good or until `until`. Only the owner may. */
export const allow = spacetimedb.reducer(
  { identity: t.identity(), until: t.option(t.timestamp()) },
  (ctx, { identity, until }) => {
    if (!ctx.db.owner.identity.find(ctx.sender)) {
      throw new SenderError("Only the owner can allow identities.");
    }
    for (const peer of [...ctx.db.peer.iter()].filter((peer) => expired(peer, ctx))) {
      ctx.db.peer.identity.delete(peer.identity);
    }
    ctx.db.peer.identity.delete(identity);
    ctx.db.peer.insert({ identity, until });
  },
);

export const send = spacetimedb.reducer(
  { stream: t.u64(), seq: t.u32(), kind: t.u8(), meta: t.string(), data: t.byteArray() },
  (ctx, args) => {
    ctx.db.frame.insert({ sender: ctx.sender, ...args });
  },
);
