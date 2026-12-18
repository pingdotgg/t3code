// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-console, effecttsgo/crypto-random-uuid, effecttsgo/global-timers -- A standalone measurement script, run by hand.
// Measures a throwaway tunnel database on a running Spacetime server:
//   node scripts/bench.ts            (after `spacetime start` and `vp run module:build`)
// SPACETIME_URL picks the server; BENCH_MIB sets how much each throughput run sends.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Identity } from "spacetimedb";

import { DbConnection } from "../src/bindings/index.ts";

const SERVER = process.env.SPACETIME_URL ?? "http://127.0.0.1:3000";
const TOTAL_BYTES = Number(process.env.BENCH_MIB ?? "32") * 1024 * 1024;
const CHUNK_SIZES = [16, 64, 256, 1024].map((kib) => kib * 1024);
const IN_FLIGHT = Number(process.env.BENCH_IN_FLIGHT ?? "32");
const PING_ROUNDS = 200;

interface Account {
  readonly identity: string;
  readonly token: string;
}

interface Peer {
  readonly conn: DbConnection;
  readonly identity: Identity;
  /** Called for every frame another identity sent. */
  onFrame: (frame: { stream: bigint; seq: number; kind: number; data: Uint8Array }) => void;
  ownFramesSeen: number;
}

async function newAccount(): Promise<Account> {
  const response = await fetch(`${SERVER}/v1/identity`, { method: "POST" });
  if (!response.ok) throw new Error(`identity: ${response.status} ${await response.text()}`);
  return (await response.json()) as Account;
}

async function publish(database: string, owner: Account): Promise<void> {
  const bundle = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "../module/dist/bundle.js"),
  );
  const started = performance.now();
  const response = await fetch(`${SERVER}/v1/database/${database}?host_type=Js`, {
    method: "PUT",
    headers: { authorization: `Bearer ${owner.token}` },
    body: bundle,
  });
  if (!response.ok) throw new Error(`publish: ${response.status} ${await response.text()}`);
  console.log(`created ${database} in ${(performance.now() - started).toFixed(0)} ms`);
}

async function deleteDatabase(database: string, owner: Account): Promise<void> {
  const response = await fetch(`${SERVER}/v1/database/${database}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${owner.token}` },
  });
  console.log(`deleted ${database}: ${response.status}`);
}

function connect(database: string, account: Account, filterOwnFrames: boolean): Promise<Peer> {
  return new Promise((resolve, reject) => {
    DbConnection.builder()
      .withUri(SERVER.replace(/^http/, "ws"))
      .withDatabaseName(database)
      .withToken(account.token)
      .withCompression("none")
      .onConnect((conn, identity) => {
        const peer: Peer = { conn, identity, onFrame: () => {}, ownFramesSeen: 0 };
        conn.db.frame.onInsert((_ctx, row) => {
          if (row.sender.isEqual(identity)) {
            peer.ownFramesSeen += 1;
            return;
          }
          peer.onFrame(row);
        });
        const query = filterOwnFrames
          ? `SELECT * FROM frame WHERE sender != 0x${identity.toHexString()}`
          : "SELECT * FROM frame";
        conn
          .subscriptionBuilder()
          .onApplied(() => resolve(peer))
          .onError((ctx) => reject(new Error(`subscribe (${query}): ${String(ctx.event)}`)))
          .subscribe(query);
      })
      .onConnectError((_ctx, error) => reject(error))
      .build();
  });
}

function send(from: Peer, stream: bigint, seq: number, data: Uint8Array): Promise<void> {
  return from.conn.reducers.send({ stream, seq, kind: 1, meta: "", data });
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? Number.NaN;
}

async function pingPong(client: Peer, host: Peer): Promise<void> {
  host.onFrame = (frame) => void send(host, frame.stream, frame.seq, frame.data);
  const times: number[] = [];
  const payload = new Uint8Array(32);
  for (let round = 0; round < PING_ROUNDS; round += 1) {
    const started = performance.now();
    await new Promise<void>((resolve) => {
      client.onFrame = () => resolve();
      void send(client, 1n, round, payload);
    });
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  console.log(
    `round trip (32 B, ${PING_ROUNDS} rounds): p50 ${percentile(times, 0.5).toFixed(2)} ms, ` +
      `p95 ${percentile(times, 0.95).toFixed(2)} ms, max ${percentile(times, 1).toFixed(2)} ms`,
  );
}

async function throughput(label: string, from: Peer, to: Peer, chunkSize: number): Promise<void> {
  const chunks = Math.ceil(TOTAL_BYTES / chunkSize);
  const payload = new Uint8Array(chunkSize).fill(7);
  let received = 0;
  let outOfOrder = 0;
  let lastSeq = -1;
  const done = new Promise<void>((resolve) => {
    to.onFrame = (frame) => {
      if (frame.seq !== lastSeq + 1) outOfOrder += 1;
      lastSeq = frame.seq;
      received += frame.data.length;
      if (received >= chunks * chunkSize) resolve();
    };
  });
  const started = performance.now();
  const inFlight = new Set<Promise<void>>();
  for (let seq = 0; seq < chunks; seq += 1) {
    const call = send(from, 2n, seq, payload).finally(() => inFlight.delete(call));
    inFlight.add(call);
    if (inFlight.size >= IN_FLIGHT) await Promise.race(inFlight);
  }
  await done;
  const seconds = (performance.now() - started) / 1000;
  const mib = received / 1024 / 1024;
  console.log(
    `${label} ${String(chunkSize / 1024).padStart(4)} KiB chunks: ${(mib / seconds).toFixed(1)} MiB/s ` +
      `(${mib.toFixed(0)} MiB in ${seconds.toFixed(2)} s, ${outOfOrder} out of order)`,
  );
}

async function main(): Promise<void> {
  const [hostAccount, clientAccount] = await Promise.all([newAccount(), newAccount()]);
  const database = `tunnel-bench-${crypto.randomUUID().slice(0, 8)}`;
  await publish(database, hostAccount);
  try {
    let filter = process.env.BENCH_NO_FILTER === undefined;
    let host: Peer;
    try {
      host = await connect(database, hostAccount, filter);
    } catch (error) {
      console.log(`filtered subscription refused, falling back: ${String(error)}`);
      filter = false;
      host = await connect(database, hostAccount, filter);
    }
    await host.conn.reducers.allow({ identity: Identity.fromString(clientAccount.identity) });

    const stranger = await newAccount();
    const refusedAfter = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timed out")), 3000),
    );
    await Promise.race([connect(database, stranger, filter), refusedAfter]).then(
      (peer) => {
        console.log("WARNING: a stranger connected");
        peer.conn.disconnect();
      },
      () => console.log("stranger refused: yes"),
    );

    const client = await connect(database, clientAccount, filter);
    await pingPong(client, host);
    for (const chunkSize of CHUNK_SIZES) {
      await throughput("client -> host", client, host, chunkSize);
      await throughput("host -> client", host, client, chunkSize);
    }
    console.log(
      `own frames echoed back (filter ${filter ? "on" : "off"}): host ${host.ownFramesSeen}, client ${client.ownFramesSeen}`,
    );
    client.conn.disconnect();
    host.conn.disconnect();
  } finally {
    await deleteDatabase(database, hostAccount);
  }
}

await main();
