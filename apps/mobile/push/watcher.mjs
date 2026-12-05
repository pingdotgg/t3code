#!/usr/bin/env node
import * as NodeFSP from "node:fs/promises";
import { ORCHESTRATION_PROTOCOL_VERSION, WsRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import {
  Publisher,
  WatchState,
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
let checkpoint;
try {
  const saved = JSON.parse(await NodeFSP.readFile(statePath, "utf8"));
  if (
    saved.environmentId !== config.environmentId ||
    !Number.isFinite(saved.initializedAt) ||
    !Array.isArray(saved.acknowledged) ||
    !saved.acknowledged.every((id) => typeof id === "string" && id.length <= 512)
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
  // A newly created checkpoint must use the first snapshot as a baseline.
  checkpoint.fresh = true;
}
const isFresh = checkpoint.fresh === true;
delete checkpoint.fresh;
const publisher = new Publisher(config, fetch, async (id) => {
  checkpoint.acknowledged.push(id);
  if (checkpoint.acknowledged.length > 4096) checkpoint.acknowledged.shift();
  try {
    await NodeFSP.writeFile(`${statePath}.tmp`, JSON.stringify(checkpoint), { mode: 0o600 });
    await NodeFSP.rename(`${statePath}.tmp`, statePath);
  } catch {
    console.error("Cannot save watcher checkpoint");
  }
});
const state = new WatchState(
  config.environmentId,
  (event) => publisher.enqueue(event),
  isFresh ? null : checkpoint,
  (id) => publisher.cancel(id),
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect() {
  const sessionResponse = await fetch(new URL("/api/auth/session", config.origin), {
    headers: { authorization: `Bearer ${config.t3Token}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!sessionResponse.ok || !hasReadOnlyScope(await sessionResponse.json()))
    throw new Error("Session must have only orchestration:read");
  const response = await fetch(new URL("/api/auth/websocket-ticket", config.origin), {
    method: "POST",
    headers: { authorization: `Bearer ${config.t3Token}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Ticket request failed");
  const { ticket } = await response.json();
  if (typeof ticket !== "string" || !ticket) throw new Error("Invalid ticket");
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
          Effect.tryPromise(async () => {
            await acceptShellItem(state, item, async () => {
              await NodeFSP.writeFile(statePath, JSON.stringify(checkpoint), {
                mode: 0o600,
                flag: "wx",
              });
            });
            if (item.kind === "synchronized") console.log("Notification watcher synchronized");
          }),
        ),
      );
    }),
  );
  await Effect.runPromise(program);
}

for (;;) {
  try {
    await connect();
    console.error("Notification stream ended; reconnecting");
  } catch {
    console.error("Notification connection failed; reconnecting");
  }
  await sleep(5000);
}
