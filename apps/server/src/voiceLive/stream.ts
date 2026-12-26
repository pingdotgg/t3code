import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  VOICE_LIVE_INPUT_SAMPLE_RATE,
  VOICE_LIVE_MAX_CHUNK_BYTES,
  VOICE_LIVE_PATH,
  VoiceLiveCommand,
  type VoiceLiveEvent,
} from "@t3tools/contracts/voiceLive";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as LocalVoiceModel from "./LocalVoiceModel.ts";

// The small model picks tools badly, so it routes with a text prefix that code reads instead.
const INSTRUCTIONS = `You are Cue's voice assistant. Cue runs coding agents that work on the user's project.

Reply in exactly one of these three forms:
- An answer in one or two short spoken sentences. This is the default. Any question you can answer from what you know gets a direct answer: facts, maths, definitions, explanations, jokes, thanks and small talk.
- TASK: <the request> only when the user tells you to do something to their project: build, fix, change, add, remove, rename, test or run it.
- STATUS only when the user asks how their agents or chats are going: what is running, finished or waiting on them.

Examples:
User: What is the capital of France?
You: Paris.
User: What is a closure in JavaScript?
You: A function that remembers the variables around where it was made.
User: Who painted the Mona Lisa?
You: Leonardo da Vinci.
User: What is ten times three?
You: Thirty.
User: Thanks, that's all.
You: Anytime.
User: Fix the failing tests.
You: TASK: Fix the failing tests.
User: Add a dark mode toggle.
You: TASK: Add a dark mode toggle.
User: Does the build pass?
You: TASK: Check whether the build passes.
User: Start the dev server and see if it loads.
You: TASK: Start the dev server and see if it loads.
User: What's running?
You: STATUS
User: Is the agent done yet?
You: STATUS`;

// The model routes only when it answers in text, so a fresh session reads each reply aloud.
const VOICE_INSTRUCTIONS =
  "You are a text-to-speech voice. Read the user's message aloud exactly as written. Never answer it, add to it or change it.";

const TASK_PREFIX = "TASK:";
const STATUS_REPLY = "STATUS";
const TASK_TIMEOUT_MS = 15 * 60_000;
// The home composer sends the new chat and opens it; voice follows once it is on screen.
const NEW_CHAT_TIMEOUT = "30 seconds";
const SPOKEN_ANSWER_CHARS = 280;

/** The opening of an agent's markdown reply, as plain sentences worth saying aloud. */
function speakableAnswer(markdown: string): string {
  const lines = markdown
    .replace(/```[\s\S]*?(```|$)/g, "\n")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .split("\n")
    .map((line) => line.replace(/^\s*(#+|[-+>]|\d+[.)])\s+/, "").trim())
    .filter((line) => line.length > 0 && !/^\|/.test(line));
  let spoken = "";
  for (const line of lines) {
    const sentence = /[.!?:]$/.test(line) ? line : `${line}.`;
    if (spoken && spoken.length + sentence.length > SPOKEN_ANSWER_CHARS) break;
    spoken = spoken ? `${spoken} ${sentence}` : sentence;
  }
  return spoken.slice(0, SPOKEN_ANSWER_CHARS * 2);
}

const count = (n: number, one: string, many: string) =>
  `${n === 1 ? "One" : n} ${n === 1 ? one : many}`;

/** What a "what's running?" question hears: working chats, chats waiting on the user, failures. */
function describeChats(
  shells: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadShell,
      "title" | "status" | "pendingRuntimeRequest" | "lineage" | "archivedAt" | "settledAt"
    >
  >,
): string {
  const chats = shells.filter(
    (shell) =>
      shell.lineage.relationshipToParent !== "subagent" &&
      shell.archivedAt === null &&
      shell.settledAt === null,
  );
  const needYou = chats.filter((shell) => shell.pendingRuntimeRequest !== null);
  const working = chats.filter(
    (shell) =>
      shell.pendingRuntimeRequest === null &&
      ["preparing", "queued", "starting", "running", "waiting"].includes(shell.status),
  );
  const failed = chats.filter((shell) => shell.status === "failed");
  const titles = (list: typeof chats) =>
    list
      .slice(0, 3)
      .map((shell) => shell.title)
      .join(", ");
  const parts = [
    working.length > 0 &&
      `${count(working.length, "chat is", "chats are")} working: ${titles(working)}.`,
    needYou.length > 0 &&
      `${count(needYou.length, "chat needs", "chats need")} you: ${titles(needYou)}.`,
    failed.length > 0 && `${count(failed.length, "chat", "chats")} failed: ${titles(failed)}.`,
  ].filter((part) => typeof part === "string");
  return parts.length > 0 ? parts.join(" ") : "Nothing is running and nothing needs you.";
}

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(VoiceLiveCommand));
const RealtimeEvent = Schema.Struct({
  type: Schema.String,
  delta: Schema.optional(Schema.String),
  response: Schema.optional(Schema.Struct({ status: Schema.optional(Schema.String) })),
});
const decodeRealtimeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(RealtimeEvent));

const newUuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));

/** One socket is one conversation, following the chat on screen. */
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
  let focused: ThreadId | null = start.threadId;
  let focusWaiter: Deferred.Deferred<ThreadId> | undefined;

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

  // `caption` sends the words too, for replies the user has not seen as text yet.
  const speak = Effect.fn("voiceLive.speak")(function* (text: string, caption: boolean) {
    if (caption) yield* sendClient({ type: "say", delta: text });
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
  const reply = Effect.fnUntraced(function* <E, R>(
    answer: Effect.Effect<{ readonly text: string; readonly caption: boolean }, E, R>,
  ) {
    yield* stopSpeaking;
    speaking = yield* Effect.forkScoped(
      answer.pipe(
        Effect.flatMap(({ text, caption }) =>
          text ? speak(text, caption).pipe(Effect.ignore) : Effect.void,
        ),
        Effect.andThen(sendClient({ type: "reply-done" })),
      ),
    );
  });
  const writeUpstream = yield* upstream.writer;
  const sendUpstream = (event: Record<string, unknown>) =>
    writeUpstream.write(JSON.stringify(event));

  // The chat that does the work: the one on screen, or a new one the home composer sends.
  const taskChat = Effect.fn("voiceLive.taskChat")(function* (task: string) {
    if (focused !== null) {
      const threadId = focused;
      const { thread } = yield* threads.getThreadRecords(threadId, []);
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
      return { projectId: thread.projectId, threadId, runId: sent.run.id };
    }
    const opened = yield* Deferred.make<ThreadId>();
    focusWaiter = opened;
    yield* sendClient({ type: "start-thread", task });
    const threadId = yield* Deferred.await(opened).pipe(
      Effect.timeoutOrElse({
        duration: NEW_CHAT_TIMEOUT,
        orElse: () => Effect.fail("the new chat did not open"),
      }),
    );
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    return { projectId: thread.projectId, threadId, runId: undefined };
  });

  const runTask = Effect.fn("voiceLive.runTask")(function* (task: string) {
    yield* sendClient({ type: "task", task, status: "working" });
    return yield* Effect.gen(function* () {
      const chat = yield* taskChat(task);
      // A new chat's run may land just after it opens.
      const waited = yield* threads
        .waitForThread({
          projectId: chat.projectId,
          threadId: chat.threadId,
          ...(chat.runId === undefined ? {} : { runId: chat.runId }),
          timeoutMs: TASK_TIMEOUT_MS,
          untilDelegatedWorkSettled: true,
        })
        .pipe(
          Effect.filterOrFail((result) => result.run !== null),
          Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 20 }),
        );
      if (waited.timedOut) return "The agent is still working. The result will show in the chat.";
      const runId = (waited.resultRun ?? waited.run)?.id;
      const { messages } = yield* threads.getThreadRecords(chat.threadId, ["messages"]);
      const text = messages
        .filter((message) => message.role === "assistant" && message.runId === runId)
        .at(-1)?.text;
      return (text && speakableAnswer(text)) || "The agent finished without a reply.";
    }).pipe(
      Effect.tap(() => sendClient({ type: "task", task, status: "done" })),
      Effect.catchCause((cause) =>
        Effect.logWarning("live voice task failed", { cause }).pipe(
          Effect.andThen(sendClient({ type: "task", task, status: "failed" })),
          Effect.as("The task could not be started."),
        ),
      ),
    );
  });

  const chatStatus = threads.getShellSnapshot({ location: "active" }).pipe(
    Effect.map((snapshot) => describeChats(snapshot.threads)),
    Effect.orElseSucceed(() => "I couldn't check your chats just now."),
  );

  let configured = false;
  let replyText = "";
  let captioned = false;
  const fromUpstream = Effect.fnUntraced(function* (frame: string | Uint8Array) {
    if (typeof frame !== "string") return;
    const event = decodeRealtimeEvent(frame);
    if (event._tag === "None") return;
    const { type, delta, response } = event.value;
    switch (type) {
      case "session.created":
        return yield* sendUpstream({
          type: "session.update",
          session: {
            type: "realtime",
            output_modalities: ["text"],
            instructions: INSTRUCTIONS,
            audio: { input: { format: { rate: VOICE_LIVE_INPUT_SAMPLE_RATE } } },
          },
        });
      case "session.updated":
        if (configured) return;
        configured = true;
        return yield* sendClient({ type: "ready" });
      case "response.output_text.delta": {
        if (!delta) return;
        replyText += delta;
        if (captioned) return yield* sendClient({ type: "say", delta });
        // Routing replies are never shown; hold the start until it cannot be one.
        const head = replyText.trimStart().toUpperCase();
        if (
          [TASK_PREFIX, STATUS_REPLY].some((word) => word.startsWith(head) || head.startsWith(word))
        )
          return;
        captioned = true;
        return yield* sendClient({ type: "say", delta: replyText.trimStart() });
      }
      case "response.done": {
        // A reply the user talked over stays unsaid.
        const text = response?.status === "completed" ? replyText.trim() : "";
        replyText = "";
        captioned = false;
        const head = text.toUpperCase();
        if (head.startsWith(TASK_PREFIX)) {
          const task = text.slice(TASK_PREFIX.length).trim();
          return yield* reply(
            task
              ? runTask(task).pipe(Effect.map((answer) => ({ text: answer, caption: true })))
              : Effect.succeed({ text: "", caption: false }),
          );
        }
        if (head.startsWith(STATUS_REPLY))
          return yield* reply(
            chatStatus.pipe(Effect.map((answer) => ({ text: answer, caption: true }))),
          );
        return yield* reply(Effect.succeed({ text, caption: false }));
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
    } else if (command.type === "focus") {
      focused = command.threadId;
      if (focused !== null && focusWaiter !== undefined) {
        yield* Deferred.succeed(focusWaiter, focused);
        focusWaiter = undefined;
      }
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
