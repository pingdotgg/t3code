import {
  AuthOrchestrationOperateScope,
  CommandId,
  MessageId,
  type ThreadId,
  VOICE_LIVE_INPUT_SAMPLE_RATE,
  VOICE_LIVE_MAX_CHUNK_BYTES,
  VOICE_LIVE_PATH,
  VoiceLiveCommand,
  type VoiceLiveEvent,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as LocalVoiceModel from "./LocalVoiceModel.ts";

const INSTRUCTIONS = `You are the voice of a coding app, talking with its user. Answer in one or two short spoken sentences.
For anything that needs files, code, apps, the computer or the web, call run_task with the user's request in full; never claim to do it yourself. While the task runs, say briefly that you're on it.
When a task result comes back, tell the user the outcome in a sentence or two.`;

// The model calls tools only when it answers in text, so a fresh session reads each reply aloud.
const VOICE_INSTRUCTIONS =
  "You are a text-to-speech voice. Read the user's message aloud exactly as written. Never answer it, add to it or change it.";

const RUN_TASK_TOOL = {
  type: "function",
  name: "run_task",
  description:
    "Hand a real task to the chat's coding agent: anything involving files, code, apps, the computer or the web. The agent does the work and its answer comes back as the result.",
  parameters: {
    type: "object",
    properties: { task: { type: "string", description: "The full task in the user's words." } },
    required: ["task"],
  },
};

// Long enough to read aloud, short enough to keep the small model on track.
const MAX_TASK_ANSWER_CHARS = 1_500;
const TASK_TIMEOUT_MS = 15 * 60_000;

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(VoiceLiveCommand));
const RealtimeEvent = Schema.Struct({
  type: Schema.String,
  delta: Schema.optional(Schema.String),
  response: Schema.optional(Schema.Struct({ status: Schema.optional(Schema.String) })),
  item: Schema.optional(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
      call_id: Schema.optional(Schema.String),
      arguments: Schema.optional(Schema.String),
    }),
  ),
});
const decodeRealtimeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(RealtimeEvent));
const TaskArguments = Schema.Struct({ task: Schema.String });
const decodeTaskArguments = Schema.decodeUnknownOption(Schema.fromJsonString(TaskArguments));

const newUuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));

/** One socket is one conversation about one thread. */
const runVoiceLiveSocket = Effect.fn("voiceLive.runSocket")(function* (client: Socket.Socket) {
  const model = yield* LocalVoiceModel.LocalVoiceModel;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const writeClient = yield* client.writer;
  const sendClient = (event: VoiceLiveEvent) => writeClient.write(JSON.stringify(event));
  const { pull } = yield* client.reader;

  const first = (yield* pull)[0];
  if (typeof first !== "string")
    return yield* sendClient({ type: "error", message: "Start first." });
  const start = yield* decodeCommand(first);
  if (start.type !== "start") return yield* sendClient({ type: "error", message: "Start first." });
  const threadId: ThreadId = start.threadId;
  const { thread } = yield* threads.getThreadRecords(threadId, []);

  const reportProgress = model.progress.pipe(
    Effect.flatMap((download) =>
      download ? sendClient({ type: "preparing", ...download }) : Effect.void,
    ),
    Effect.repeat(Schedule.spaced("500 millis")),
  );
  const modelUrl = yield* model.acquire.pipe(
    Effect.raceFirst(Effect.andThen(reportProgress, Effect.never)),
    Effect.tapError((error) => sendClient({ type: "error", message: error.message })),
  );
  const openModel = Socket.makeWebSocket(modelUrl, { openTimeout: "10 seconds" }).pipe(
    Effect.provide(upstreamWebSocketConstructor),
  );
  const upstream = yield* openModel;

  const speak = Effect.fn("voiceLive.speak")(function* (text: string) {
    const voice = yield* openModel;
    const write = yield* voice.writer;
    const send = (event: Record<string, unknown>) => write.write(JSON.stringify(event));
    const reader = yield* voice.reader;
    while (true) {
      for (const frame of yield* reader.pull) {
        if (typeof frame !== "string") continue;
        const event = decodeRealtimeEvent(frame);
        if (event._tag === "None") continue;
        const { type, delta } = event.value;
        if (type === "session.created") {
          yield* send({
            type: "session.update",
            session: {
              type: "realtime",
              output_modalities: ["text", "audio"],
              instructions: VOICE_INSTRUCTIONS,
            },
          });
        } else if (type === "session.updated") {
          yield* send({
            type: "conversation.item.create",
            item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
          });
          yield* send({ type: "response.create" });
        } else if (type === "response.output_audio.delta" && delta) {
          yield* writeClient.write(Buffer.from(delta, "base64"));
        } else if (type === "response.done") {
          return;
        }
      }
    }
  }, Effect.scoped);
  // One reply speaks at a time; a new reply or the user talking over it cuts it off.
  let speaking: Fiber.Fiber<void, unknown> | undefined;
  const stopSpeaking = Effect.suspend(() =>
    speaking === undefined ? Effect.void : Fiber.interrupt(speaking),
  );
  const writeUpstream = yield* upstream.writer;
  const sendUpstream = (event: Record<string, unknown>) =>
    writeUpstream.write(JSON.stringify(event));

  const runTask = Effect.fn("voiceLive.runTask")(function* (callId: string, task: string) {
    yield* sendClient({ type: "task", task, status: "working" });
    const answer = yield* Effect.gen(function* () {
      const sent = yield* threads.sendToThread({
        projectId: thread.projectId,
        commandId: CommandId.make(yield* newUuid),
        threadId,
        messageId: MessageId.make(yield* newUuid),
        text: task,
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "server",
      });
      const waited = yield* threads.waitForThread({
        projectId: thread.projectId,
        threadId,
        runId: sent.run.id,
        timeoutMs: TASK_TIMEOUT_MS,
        untilDelegatedWorkSettled: true,
      });
      if (waited.timedOut) return "The agent is still working. The result will show in the chat.";
      const runId = (waited.resultRun ?? waited.run)?.id ?? sent.run.id;
      const { messages } = yield* threads.getThreadRecords(threadId, ["messages"]);
      const text = messages
        .filter((message) => message.role === "assistant" && message.runId === runId)
        .at(-1)
        ?.text.trim();
      return text ? text.slice(0, MAX_TASK_ANSWER_CHARS) : "The agent finished without a reply.";
    }).pipe(
      Effect.tap(() => sendClient({ type: "task", task, status: "done" })),
      Effect.catchCause((cause) =>
        Effect.logWarning("live voice task failed", { cause }).pipe(
          Effect.andThen(sendClient({ type: "task", task, status: "failed" })),
          Effect.as("The task could not be started in this chat."),
        ),
      ),
    );
    yield* sendUpstream({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: callId, output: answer },
    });
    yield* sendUpstream({ type: "response.create" });
  });

  let configured = false;
  let replyText = "";
  const fromUpstream = Effect.fnUntraced(function* (frame: string | Uint8Array) {
    if (typeof frame !== "string") return;
    const event = decodeRealtimeEvent(frame);
    if (event._tag === "None") return;
    const { type, delta, item, response } = event.value;
    switch (type) {
      case "session.created":
        return yield* sendUpstream({
          type: "session.update",
          session: {
            type: "realtime",
            output_modalities: ["text"],
            instructions: INSTRUCTIONS,
            tools: [RUN_TASK_TOOL],
            audio: { input: { format: { rate: VOICE_LIVE_INPUT_SAMPLE_RATE } } },
          },
        });
      case "session.updated":
        if (configured) return;
        configured = true;
        return yield* sendClient({ type: "ready" });
      case "response.output_text.delta":
        if (!delta) return;
        replyText += delta;
        return yield* sendClient({ type: "say", delta });
      case "response.done": {
        // A reply the user talked over stays unsaid.
        const text = response?.status === "completed" ? replyText.trim() : "";
        replyText = "";
        yield* stopSpeaking;
        const done = sendClient({ type: "reply-done" });
        speaking = yield* Effect.forkScoped(
          text ? speak(text).pipe(Effect.ignore, Effect.andThen(done)) : done,
        );
        return;
      }
      case "response.output_item.done": {
        if (item?.type !== "function_call" || item.name !== "run_task" || !item.call_id) return;
        const task = decodeTaskArguments(item.arguments ?? "");
        if (task._tag === "None" || !task.value.task.trim()) return;
        yield* Effect.forkScoped(runTask(item.call_id, task.value.task.trim()));
        return;
      }
      case "error":
        return yield* Effect.logWarning("local voice model error", { event: frame });
    }
  });

  const fromClient = Effect.fnUntraced(function* (frame: string | Uint8Array) {
    if (typeof frame !== "string") {
      if (frame.byteLength > VOICE_LIVE_MAX_CHUNK_BYTES) return;
      return yield* sendUpstream({
        type: "input_audio_buffer.append",
        audio: Buffer.from(frame).toString("base64"),
      });
    }
    const command = yield* decodeCommand(frame);
    if (command.type === "commit") {
      yield* sendUpstream({ type: "input_audio_buffer.commit" });
      yield* sendUpstream({ type: "response.create" });
    } else if (command.type === "interrupt") {
      yield* stopSpeaking;
      yield* sendUpstream({ type: "response.cancel" });
    }
  });

  const pumpUpstream = Effect.gen(function* () {
    const reader = yield* upstream.reader;
    while (true) yield* Effect.forEach(yield* reader.pull, fromUpstream, { discard: true });
  });
  const pumpClient = Effect.gen(function* () {
    while (true) yield* Effect.forEach(yield* pull, fromClient, { discard: true });
  });
  return yield* Effect.raceFirst(pumpUpstream, pumpClient);
});

export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const services = yield* Effect.context<
      LocalVoiceModel.LocalVoiceModel | ThreadManagementService.ThreadManagementService
    >();
    return HttpRouter.add(
      "GET",
      VOICE_LIVE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        const socket = yield* request.upgrade;
        yield* runVoiceLiveSocket(socket).pipe(
          Effect.scoped,
          Effect.catchCause((cause) => Effect.logWarning("live voice session ended", { cause })),
          Effect.provide(services),
        );
        return HttpServerResponse.empty();
      }),
    );
  }),
);
