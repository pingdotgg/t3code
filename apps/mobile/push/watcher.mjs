#!/usr/bin/env node
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import { ORCHESTRATION_PROTOCOL_VERSION, WsRpcGroup } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import {
  Publisher,
  WatchState,
  WatcherError,
  validateConfig,
  acceptShellItem,
  hasReadOnlyScope,
} from "./watcher-core.mjs";

let config;
try {
  if (!process.env.HALO_PUSH_CONFIG) throw new Error("HALO_PUSH_CONFIG is required");
  config = validateConfig(JSON.parse(await NodeFSP.readFile(process.env.HALO_PUSH_CONFIG, "utf8")));
} catch {
  console.error("Cannot read valid watcher configuration");
  process.exit(1);
}
// The checkpoint holds only timestamps and opaque event IDs, never credentials or content.
const statePath = `${process.env.HALO_PUSH_CONFIG}.state`;
const validEventIds = (ids) =>
  Array.isArray(ids) && ids.every((id) => typeof id === "string" && id.length <= 512);
let checkpoint;
let isFresh = false;
try {
  const saved = JSON.parse(await NodeFSP.readFile(statePath, "utf8"));
  if (
    saved.environmentId !== config.environmentId ||
    !Number.isFinite(saved.initializedAt) ||
    !validEventIds(saved.acknowledged)
  )
    throw new Error("Invalid checkpoint");
  checkpoint = {
    initializedAt: saved.initializedAt,
    acknowledged: saved.acknowledged.slice(-4096),
    environmentId: config.environmentId,
  };
} catch (error) {
  if (error?.code !== "ENOENT") {
    console.error("Cannot read watcher checkpoint");
    process.exit(1);
  }
  checkpoint = { initializedAt: Date.now(), acknowledged: [], environmentId: config.environmentId };
  isFresh = true;
}

async function saveCheckpoint(next, first = false) {
  const temporary = `${statePath}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: "wx" });
    if (first) await NodeFSP.link(temporary, statePath);
    else await NodeFSP.rename(temporary, statePath);
    checkpoint = next;
  } catch {
    throw new WatcherError("checkpoint_write");
  } finally {
    await NodeFSP.rm(temporary, { force: true }).catch(() => {});
  }
}

const publisher = new Publisher(config, fetch, async (id) => {
  try {
    const acknowledged = [...checkpoint.acknowledged, id].slice(-4096);
    checkpoint = { ...checkpoint, acknowledged };
    await saveCheckpoint(checkpoint);
  } catch {
    console.error("Cannot save notification acknowledgement (checkpoint_write)");
  }
});
publisher.setRequestsPaused(true);
const state = new WatchState(
  config.environmentId,
  (event) => publisher.enqueue(event),
  isFresh ? null : checkpoint,
  (id) => publisher.cancel(id),
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readAuthResponse(path, method, stage) {
  let response;
  try {
    response = await fetch(new URL(path, config.origin), {
      method,
      headers: { authorization: `Bearer ${config.t3Token}` },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new WatcherError(`${stage}_connection`);
  }
  if (response.status === 401 || response.status === 403) throw new WatcherError(`${stage}_auth`);
  if (!response.ok) throw new WatcherError(`${stage}_http`);
  try {
    return await response.json();
  } catch {
    throw new WatcherError(`${stage}_payload`);
  }
}

async function connect() {
  const session = await readAuthResponse("/api/auth/session", "GET", "session");
  if (session?.authenticated !== true) throw new WatcherError("session_auth");
  if (!hasReadOnlyScope(session)) throw new WatcherError("session_scope");
  const response = await readAuthResponse("/api/auth/websocket-ticket", "POST", "ticket");
  const ticket = response?.ticket;
  if (typeof ticket !== "string" || !ticket) throw new WatcherError("ticket_payload");
  const url = new URL("/ws", config.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("orchestrationProtocol", ORCHESTRATION_PROTOCOL_VERSION);
  url.searchParams.set("wsTicket", ticket);
  state.begin();
  const program = Effect.scoped(
    Effect.gen(function* () {
      const protocol = yield* Layer.build(
        RpcClient.layerProtocolSocket().pipe(
          Layer.provide(Socket.layerWebSocket(url.toString())),
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(Socket.layerWebSocketConstructorGlobal),
        ),
      );
      const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
      const options = {
        requestCompletionMarker: true,
        ...(state.sequence === undefined ? {} : { afterSequence: state.sequence }),
      };
      yield* client["orchestration.subscribeShell"](options).pipe(
        Stream.runForEach((item) =>
          Effect.tryPromise({
            try: async () => {
              await acceptShellItem(state, item, (acknowledged) =>
                saveCheckpoint({ ...checkpoint, acknowledged }, true),
              );
              if (item.kind === "synchronized") {
                publisher.setRequestsPaused(false);
                console.log("Notification watcher synchronized");
              }
            },
            catch: (error) => error,
          }),
        ),
      );
    }),
  );
  const result = await Effect.runPromiseExit(program);
  if (Exit.isFailure(result)) {
    throw Option.getOrUndefined(Cause.findErrorOption(result.cause));
  }
}

for (;;) {
  try {
    await connect();
    console.error("Notification stream ended; reconnecting");
  } catch (error) {
    const reason = error instanceof WatcherError ? error.code : "stream_failed";
    if (reason === "snapshot_required") state.sequence = undefined;
    console.error(`Notification connection failed (${reason}); reconnecting`);
  } finally {
    publisher.setRequestsPaused(true);
  }
  await sleep(5000);
}
