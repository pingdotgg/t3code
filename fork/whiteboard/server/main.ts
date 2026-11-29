// Runs the sync service and HTTP API for the machine's single shared whiteboard.
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import * as NodeStreamConsumers from "node:stream/consumers";
import { InMemorySyncStorage, TLSocketRoom, type RoomSnapshot } from "@tldraw/sync-core";
import type { TLRecord } from "@tldraw/tlschema";
import { WebSocketServer } from "ws";
import { config } from "./config.mjs";
import { normalizeMath } from "../web/mathsplit";
import { boardSchema as schema } from "./schema";

const PERSIST_INTERVAL_MS = 30_000;
const snapshotPath = `${config.dataDir}/room-main.json`;

await NodeFSP.mkdir(config.dataDir, { recursive: true });
let initial: RoomSnapshot | undefined;
try {
  initial = JSON.parse(await NodeFSP.readFile(snapshotPath, "utf8")) as RoomSnapshot;
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const storage = new InMemorySyncStorage<TLRecord>({ snapshot: initial });
const room = new TLSocketRoom<TLRecord, undefined>({ storage, schema });
let save = Promise.resolve();

const legacySnapshots = (await NodeFSP.readdir(config.dataDir).catch(() => [])).filter(
  (name) => name.startsWith("room-") && name.endsWith(".json") && name !== "room-main.json",
);
if (legacySnapshots.length > 0) {
  console.warn(
    `whiteboard sync: serving only room-main.json; ${legacySnapshots.length} legacy room snapshot(s) in ${config.dataDir} were left untouched on disk`,
  );
}

function persist() {
  save = save
    .catch(() => undefined)
    .then(async () => {
      const temp = `${snapshotPath}.tmp`;
      await NodeFSP.writeFile(temp, JSON.stringify(storage.getSnapshot()));
      await NodeFSP.rename(temp, snapshotPath);
    });
  return save;
}

setInterval(() => void persist().catch(console.error), PERSIST_INTERVAL_MS).unref();

function json(res: NodeHttp.ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

const server = NodeHttp.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/api/board")
      return json(
        res,
        200,
        room.getCurrentSnapshot().documents.map((entry) => entry.state),
      );
    if (req.method !== "POST" || url.pathname !== "/api/board/edit")
      return json(res, 404, { error: "not found" });
    if (url.searchParams.has("room"))
      return json(res, 400, {
        error: "room query parameter is not supported; omit room and use pages instead",
      });
    const body = JSON.parse(await NodeStreamConsumers.text(req)) as {
      puts: Array<{ typeName?: string; props?: { richText?: unknown } }>;
      deletes: string[];
    };
    const puts = body.puts.map((record) => {
      const candidate = structuredClone(record);
      if (candidate.typeName === "shape" && candidate.props?.richText)
        candidate.props.richText = normalizeMath(candidate.props.richText);
      const recordType =
        candidate.typeName && schema.types[candidate.typeName as keyof typeof schema.types];
      if (!recordType) throw new Error(`unknown record type: ${String(candidate.typeName)}`);
      return recordType.validate(candidate) as TLRecord;
    });
    await room.updateStore((store) => {
      for (const record of puts) store.put(record);
      for (const id of body.deletes) store.delete(id);
    });
    await persist();
    json(res, 200, { ok: true });
  } catch (error) {
    json(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});

const sockets = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== "/connect") return socket.destroy();
  sockets.handleUpgrade(req, socket, head, (ws) =>
    room.handleSocketConnect({
      sessionId: url.searchParams.get("sessionId") ?? NodeCrypto.randomUUID(),
      socket: ws,
    }),
  );
});

async function stop() {
  await persist();
  room.close();
  server.close(() => process.exit(0));
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
server.listen(config.port, config.host, () =>
  console.log(`whiteboard sync listening on ${config.host}:${config.port}`),
);
