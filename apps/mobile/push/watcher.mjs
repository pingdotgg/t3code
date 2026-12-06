#!/usr/bin/env node
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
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
  DESCRIBE_TIMEOUT_MS,
  validateConfig,
  acceptShellItem,
  hasReadOnlyScope,
} from "./watcher-core.mjs";

const validEventIds = (ids) =>
  Array.isArray(ids) && ids.every((id) => typeof id === "string" && id.length <= 512);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function loadWatcherConfig(configPath, fs = NodeFSP) {
  if (!configPath) throw new Error("HALO_PUSH_CONFIG is required");
  return validateConfig(JSON.parse(await fs.readFile(configPath, "utf8")));
}

// The checkpoint holds only timestamps and opaque event IDs, never credentials or content.
export async function loadCheckpoint(statePath, environmentId, fs = NodeFSP, now = Date.now) {
  try {
    const saved = JSON.parse(await fs.readFile(statePath, "utf8"));
    if (
      saved.environmentId !== environmentId ||
      !Number.isFinite(saved.initializedAt) ||
      !validEventIds(saved.acknowledged)
    )
      throw new Error("Invalid checkpoint");
    return {
      checkpoint: {
        initializedAt: saved.initializedAt,
        acknowledged: saved.acknowledged.slice(-4096),
        environmentId,
      },
      isFresh: false,
    };
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return {
      checkpoint: { initializedAt: now(), acknowledged: [], environmentId },
      isFresh: true,
    };
  }
}

export function createCheckpointStore(statePath, initialCheckpoint, isFresh = false, fs = NodeFSP) {
  let checkpoint = initialCheckpoint;
  let needsCreate = isFresh;
  return {
    get current() {
      return checkpoint;
    },
    get isFresh() {
      return needsCreate;
    },
    async save(next) {
      const temporary = `${statePath}.${NodeCrypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: "wx" });
        if (needsCreate) {
          await fs.link(temporary, statePath);
          needsCreate = false;
        } else {
          await fs.rename(temporary, statePath);
        }
        checkpoint = next;
      } catch {
        throw new WatcherError("checkpoint_write");
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    },
  };
}

export async function readAuthResponse(config, path, method, stage, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(new URL(path, config.origin), {
      method,
      headers: { authorization: `Bearer ${config.t3Token}` },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new WatcherError(`${stage}_connection`);
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel?.().catch(() => {});
    throw new WatcherError(`${stage}_auth`);
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new WatcherError(`${stage}_http`);
  }
  try {
    return await response.json();
  } catch {
    throw new WatcherError(`${stage}_payload`);
  }
}

/** The last assistant message of a run, from a thread snapshot's messages. */
export function finalReplyText(projection, runId) {
  const messages = projection?.messages;
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message?.role === "assistant" &&
      message.runId === runId &&
      typeof message.text === "string" &&
      message.text.trim()
    )
      return message.text;
  }
  return null;
}

/** Reads one bounded thread snapshot and closes the subscription, at the latest when the lookup times out. */
export function readFinalReply(client, { threadId, runId }, timeoutMs = DESCRIBE_TIMEOUT_MS) {
  return Effect.runPromise(
    client["orchestration.subscribeThread"]({ threadId, acceptBoundedSnapshot: true }).pipe(
      Stream.filter((item) => item.kind === "snapshot"),
      Stream.runHead,
      Effect.timeoutOption(timeoutMs),
      Effect.map((item) =>
        Option.isSome(item) && Option.isSome(item.value)
          ? finalReplyText(item.value.value.projection, runId)
          : null,
      ),
    ),
  );
}

export async function handleShellItem(state, item, checkpointStore, publisher, logger = console) {
  await acceptShellItem(state, item, (acknowledged) =>
    checkpointStore.save({ ...checkpointStore.current, acknowledged }),
  );
  if (item.kind === "synchronized") {
    publisher.setRequestsPaused(false);
    logger.log("Notification watcher synchronized");
  }
}

export async function runWatcherStep({ connect, state, publisher, logger = console }) {
  try {
    await connect();
    logger.error("Notification stream ended; reconnecting");
    return { ok: true };
  } catch (error) {
    const reason = error instanceof WatcherError ? error.code : "stream_failed";
    if (reason === "snapshot_required") state.sequence = undefined;
    logger.error(`Notification connection failed (${reason}); reconnecting`);
    return { ok: false, reason };
  } finally {
    publisher.setRequestsPaused(true);
  }
}

export async function runWatcherLoop({
  connect,
  state,
  publisher,
  sleep = defaultSleep,
  signal,
  logger = console,
}) {
  for (;;) {
    if (signal?.aborted) break;
    await runWatcherStep({ connect, state, publisher, logger });
    if (signal?.aborted) break;
    await sleep(5000);
  }
}

export async function main() {
  let config;
  try {
    config = await loadWatcherConfig(process.env.HALO_PUSH_CONFIG);
  } catch {
    console.error("Cannot read valid watcher configuration");
    process.exit(1);
  }
  const statePath = `${process.env.HALO_PUSH_CONFIG}.state`;
  let loaded;
  try {
    loaded = await loadCheckpoint(statePath, config.environmentId);
  } catch {
    console.error("Cannot read watcher checkpoint");
    process.exit(1);
  }
  const checkpointStore = createCheckpointStore(statePath, loaded.checkpoint, loaded.isFresh);
  let liveClient;
  const describe = (reply) => (liveClient ? readFinalReply(liveClient, reply) : null);
  const publisher = new Publisher(
    config,
    fetch,
    async (id) => {
      try {
        const acknowledged = [...checkpointStore.current.acknowledged, id].slice(-4096);
        await checkpointStore.save({ ...checkpointStore.current, acknowledged });
      } catch {
        console.error("Cannot save notification acknowledgement (checkpoint_write)");
      }
    },
    describe,
  );
  publisher.setRequestsPaused(true);
  const state = new WatchState(
    config.environmentId,
    (event) => publisher.enqueue(event),
    loaded.isFresh ? null : checkpointStore.current,
    (id) => publisher.cancel(id),
  );

  async function connect() {
    const session = await readAuthResponse(config, "/api/auth/session", "GET", "session");
    if (session?.authenticated !== true) throw new WatcherError("session_auth");
    if (!hasReadOnlyScope(session)) throw new WatcherError("session_scope");
    const response = await readAuthResponse(config, "/api/auth/websocket-ticket", "POST", "ticket");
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
        liveClient = client;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (liveClient === client) liveClient = undefined;
          }),
        );
        const options = {
          requestCompletionMarker: true,
          ...(state.sequence === undefined ? {} : { afterSequence: state.sequence }),
        };
        yield* client["orchestration.subscribeShell"](options).pipe(
          Stream.runForEach((item) =>
            Effect.tryPromise({
              try: () => handleShellItem(state, item, checkpointStore, publisher),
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

  await runWatcherLoop({ connect, state, publisher });
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  NodeURL.pathToFileURL(NodePath.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  await main();
}
