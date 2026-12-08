import { schema, t, table, SenderError } from "spacetimedb/server";

// Whoever publishes the database: the host in development, later the relay.
const owner = table({ name: "owner" }, { identity: t.identity().primaryKey() });

// The identities besides the owner allowed to connect. A tunnel database serves one client and
// one host, so this holds one or two rows.
const peer = table({ name: "peer" }, { identity: t.identity().primaryKey() });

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

export const onConnect = spacetimedb.clientConnected((ctx) => {
  if (ctx.db.owner.identity.find(ctx.sender) || ctx.db.peer.identity.find(ctx.sender)) return;
  throw new SenderError("This identity may not use this tunnel.");
});

export const allow = spacetimedb.reducer({ identity: t.identity() }, (ctx, { identity }) => {
  if (!ctx.db.owner.identity.find(ctx.sender)) {
    throw new SenderError("Only the owner can allow identities.");
  }
  if (!ctx.db.peer.identity.find(identity)) ctx.db.peer.insert({ identity });
});

export const send = spacetimedb.reducer(
  { stream: t.u64(), seq: t.u32(), kind: t.u8(), meta: t.string(), data: t.byteArray() },
  (ctx, args) => {
    ctx.db.frame.insert({ sender: ctx.sender, ...args });
  },
);
