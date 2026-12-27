import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  PipelineFeishuConfig,
  PipelineFeishuInvalid,
  PipelineFeishuUnavailable,
  type PipelineFeishuConnection,
  type PipelineFeishuNotify,
  type PipelineFeishuTicket,
} from "@t3tools/contracts/pipelineFeishu";
import {
  FEISHU_RELAY_MAX_FRAME,
  FEISHU_RELAY_WS_PATH,
  FeishuRelayFrame,
  type FeishuInbound,
  type FeishuMacFrame,
} from "@t3tools/contracts/pipelineFeishuProtocol";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Socket from "effect/socket/Socket";
import type * as SqlError from "effect/sql/SqlError";

import * as Projects from "../../orchestration-v2/ProjectStore.ts";
import * as Sandbox from "./sandbox.ts";
import { makeStore } from "./store.ts";

type StoreFailure = SqlError.SqlError | Schema.SchemaError;

export class FeishuBridge extends Context.Service<
  FeishuBridge,
  {
    readonly config: () => Effect.Effect<PipelineFeishuConfig>;
    readonly setConfig: (
      input: PipelineFeishuConfig,
    ) => Effect.Effect<
      PipelineFeishuConfig,
      PipelineFeishuInvalid | StoreFailure | Projects.ProjectStoreV2Error
    >;
    readonly status: () => Effect.Effect<PipelineFeishuConnection>;
    readonly testConnection: () => Effect.Effect<PipelineFeishuConnection>;
    readonly tickets: () => Effect.Effect<readonly PipelineFeishuTicket[], StoreFailure>;
    readonly notifyOwner: (
      input: PipelineFeishuNotify,
    ) => Effect.Effect<void, PipelineFeishuUnavailable>;
  }
>()("t3/pipeline/feishu/bridge/FeishuBridge") {}

const unavailable = (code: PipelineFeishuUnavailable["code"]) =>
  new PipelineFeishuUnavailable({ code });
const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(FeishuRelayFrame));
const decodeConfig = Schema.decodeUnknownEffect(PipelineFeishuConfig);
const MacFrameJson = Schema.fromJsonString(Schema.Unknown);
const encodeFrame = Schema.encodeSync(MacFrameJson);
const decoder = new TextDecoder();

function webSocketUrl(origin: string) {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  url.pathname = FEISHU_RELAY_WS_PATH;
  url.searchParams.set("role", "mac-client");
  return url.href;
}

const make = Effect.gen(function* () {
  const store = yield* makeStore;
  const resolver = yield* SecretResolver.SecretResolver;
  const sandbox = yield* Sandbox.FeishuSandbox;
  const projects = yield* Projects.ProjectStoreV2;
  const desired = yield* SubscriptionRef.make({ config: yield* store.config(), fresh: false });
  const connection = yield* SubscriptionRef.make<PipelineFeishuConnection>({
    state: SubscriptionRef.getUnsafe(desired).config.relayUrl ? "connecting" : "unconfigured",
    queuedCount: null,
  });
  const configLock = yield* Semaphore.make(1);
  const notifyLock = yield* Semaphore.make(1);
  let liveWriter: Socket.Writer | undefined;
  let waitingNotification:
    | { key: string; receipt: Deferred.Deferred<boolean, PipelineFeishuUnavailable> }
    | undefined;

  const setState = (state: PipelineFeishuConnection["state"], queuedCount: number | null = null) =>
    SubscriptionRef.set(connection, { state, queuedCount });

  const receive = Effect.fn("FeishuBridge.receive")(function* (
    config: PipelineFeishuConfig & {
      readonly projectId: NonNullable<PipelineFeishuConfig["projectId"]>;
    },
    item: FeishuInbound,
    writer: Socket.Writer,
  ) {
    const ticket = yield* store.intake(item, config.projectId);
    const target = { ticketId: ticket.id, messageId: ticket.messageId };
    if (!config.autoReadOnlyReply || ticket.projectId === null) {
      return yield* writer.write(
        encodeFrame({ type: "feishu.received", ...target } satisfies FeishuMacFrame),
      );
    }
    const reply = ticket.replyText ?? (yield* sandbox.answer(ticket.projectId, item));
    if (ticket.replyText === null) yield* store.answer(ticket.id, reply);
    yield* writer.write(
      encodeFrame({
        type: "feishu.reply",
        ...target,
        replyText: reply,
        replyInThread: config.replyInThread,
      } satisfies FeishuMacFrame),
    );
  });

  const connect = Effect.fn("FeishuBridge.connect")(function* (
    config: PipelineFeishuConfig,
    fresh: boolean,
  ) {
    if (config.relayUrl === null || config.relayToken === null || config.projectId === null) {
      return yield* setState("unconfigured");
    }
    const activeConfig = { ...config, projectId: config.projectId };
    const [token] = yield* resolver.read([config.relayToken], { fresh });
    if (!token || /\s/.test(token)) return yield* setState("secret_unavailable");
    const socket = yield* Socket.makeWebSocket(webSocketUrl(config.relayUrl), {
      openTimeout: "8 seconds",
      highWaterMark: FEISHU_RELAY_MAX_FRAME,
      headers: { authorization: "Bearer " + token },
    }).pipe(Effect.provide(NodeSocket.layerWebSocketConstructor));
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    const inbox = yield* Queue.bounded<FeishuInbound>(16);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        liveWriter = undefined;
        if (waitingNotification)
          yield* Deferred.fail(waitingNotification.receipt, unavailable("disconnected"));
      }),
    );
    const read = Effect.gen(function* () {
      for (;;) {
        const frames = yield* reader.pull.pipe(Effect.timeout("65 seconds"));
        for (const frame of frames) {
          if (
            (typeof frame === "string" ? frame.length : frame.byteLength) > FEISHU_RELAY_MAX_FRAME
          ) {
            return yield* unavailable("disconnected");
          }
          const message = decodeFrame(typeof frame === "string" ? frame : decoder.decode(frame));
          if (Option.isNone(message)) return yield* unavailable("disconnected");
          switch (message.value.type) {
            case "feishu.status":
              liveWriter = writer;
              yield* setState("connected", message.value.queuedCount);
              break;
            case "feishu.inbound":
              yield* Queue.offer(inbox, message.value.item);
              break;
            case "feishu.notify.result":
              if (waitingNotification?.key === message.value.dedupeKey) {
                yield* Deferred.succeed(waitingNotification.receipt, message.value.ok);
              }
              break;
          }
        }
      }
    });
    const answer = Effect.forever(
      Queue.take(inbox).pipe(Effect.flatMap((item) => receive(activeConfig, item, writer))),
    );
    return yield* Effect.raceFirst(read, answer);
  }, Effect.scoped);

  const run = Effect.fn("FeishuBridge.run")(function* (input: {
    config: PipelineFeishuConfig;
    fresh: boolean;
  }) {
    if (!input.config.relayUrl) return yield* setState("unconfigured");
    let fresh = input.fresh;
    for (;;) {
      yield* connect(input.config, fresh).pipe(
        // SDK errors can include the upgrade request. Keep the cause inside the adapter.
        Effect.catchCause(() => setState("offline")),
      );
      fresh = false;
      yield* Effect.sleep("3 seconds");
    }
  });
  yield* SubscriptionRef.changes(desired).pipe(
    Stream.switchMap((input) => Stream.fromEffectDrain(run(input))),
    Stream.runDrain,
    Effect.forkScoped,
  );

  const setConfig = Effect.fn("FeishuBridge.setConfig")(function* (input: PipelineFeishuConfig) {
    const config = yield* decodeConfig(input);
    if (
      (config.relayUrl === null) !== (config.relayToken === null) ||
      (config.relayUrl && !config.projectId)
    )
      return yield* new PipelineFeishuInvalid({ code: "config" });
    if (config.projectId && Option.isNone(yield* projects.get(config.projectId)))
      return yield* new PipelineFeishuInvalid({ code: "project" });
    yield* store.setConfig(config);
    yield* setState(config.relayUrl ? "connecting" : "unconfigured");
    yield* SubscriptionRef.set(desired, { config, fresh: true });
    return config;
  }, configLock.withPermits(1));

  const testConnection = Effect.fn("FeishuBridge.testConnection")(function* () {
    const status = yield* SubscriptionRef.get(connection);
    if (status.state === "connected" || status.state === "unconfigured") return status;
    if (status.state !== "connecting") {
      yield* configLock.withPermits(1)(
        Effect.gen(function* () {
          const { config } = yield* SubscriptionRef.get(desired);
          if (!config.relayUrl) return;
          yield* setState("connecting");
          yield* SubscriptionRef.set(desired, { config, fresh: true });
        }),
      );
    }
    const result = yield* SubscriptionRef.changes(connection).pipe(
      Stream.filter((status) => status.state !== "connecting"),
      Stream.runHead,
      Effect.timeoutOption("10 seconds"),
    );
    return Option.flatten(result).pipe(
      Option.getOrElse(() => SubscriptionRef.getUnsafe(connection)),
    );
  });

  const notifyOwner = Effect.fn("FeishuBridge.notifyOwner")(function* ({
    kind,
    ...notification
  }: PipelineFeishuNotify) {
    const { config } = yield* SubscriptionRef.get(desired);
    if (kind === "needs-you" && !config.notifyOnNeedsYou)
      return yield* unavailable("notifications_disabled");
    const writer = liveWriter;
    if (!writer || SubscriptionRef.getUnsafe(connection).state !== "connected")
      return yield* unavailable("disconnected");
    const receipt = yield* Deferred.make<boolean, PipelineFeishuUnavailable>();
    waitingNotification = { key: notification.dedupeKey, receipt };
    return yield* writer
      .write(encodeFrame({ type: "feishu.notify", ...notification } satisfies FeishuMacFrame))
      .pipe(
        Effect.catchTags({ SocketError: () => unavailable("disconnected") }),
        Effect.andThen(Deferred.await(receipt)),
        Effect.timeoutOption("10 seconds"),
        Effect.flatMap((sent) =>
          Option.contains(sent, true) ? Effect.void : unavailable("notification_failed"),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            waitingNotification = undefined;
          }),
        ),
      );
  }, notifyLock.withPermits(1));

  return FeishuBridge.of({
    config: Effect.fn("FeishuBridge.config")(() =>
      SubscriptionRef.get(desired).pipe(Effect.map(({ config }) => config)),
    ),
    setConfig,
    status: Effect.fn("FeishuBridge.status")(() => SubscriptionRef.get(connection)),
    testConnection,
    tickets: store.list,
    notifyOwner,
  });
});

export const layer = Layer.effect(FeishuBridge, make);
