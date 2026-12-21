import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EMPTY_SHELL_STATE, EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { ThreadOpens } from "@t3tools/client-runtime/state/thread-search";
import {
  ChatAttachmentId,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  ORCHESTRATION_V2_WS_METHODS,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ProviderInstanceId,
  ServerProvider,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import { assert, expect, it, vi } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AtomRegistry } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
import * as ComposerApi from "./ComposerApi.ts";
import { readDraftContext, writeDraftContext } from "../components/composer/draftContext.ts";
import { DraftPendingKeys } from "../components/composer/pendingKeys.ts";
import {
  APPS_WEB_STASH_KEY,
  appsWebPromptStash,
  memoryStorage,
} from "../domain/composer/appsWebDrafts.test-fixtures.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import * as T3RpcFixtures from "./T3Rpc.test-fixtures.ts";
import * as EnvironmentsFixtures from "./Environments.test-fixtures.ts";
import * as AttachmentUploads from "./AttachmentUploads.ts";
import * as AttachmentUploadsFixtures from "./AttachmentUploads.test-fixtures.ts";

const sourceThreadId = ThreadId.make("thread-1");

const socketClosed = new RpcClientError.RpcClientError({
  reason: new RpcClientError.RpcClientDefect({
    message: "socket closed",
    cause: new Error("socket closed"),
  }),
});

/**
 * ComposerApi over one connected environment whose forks close the socket before their reply
 * while `losesForks` returns true; each lost fork brings up a new session, as a reconnect does.
 */
const makeComposer = Effect.fn("ComposerApiTest.makeComposer")(function* (
  losesForks: () => boolean,
  /** The environment's HTTP routes, such as voice transcription; unavailable when omitted. */
  http?: HttpClient.HttpClient,
  /** Message sends close the socket after the server accepted them while this returns true. */
  losesMessages: () => boolean = () => false,
  uploads: Layer.Layer<AttachmentUploads.AttachmentUploads> = AttachmentUploadsFixtures.layerMemory,
  /** Whether a lost message send was committed before the socket closed. */
  landsLostMessages = true,
) {
  const forks: Array<Extract<OrchestrationV2Command, { type: "thread.fork" }>> = [];
  const dispatched: Array<OrchestrationV2Command> = [];
  const committed: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
  const session = yield* SubscriptionRef.make(Option.none<RpcSession>());
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
      Effect.gen(function* () {
        dispatched.push(command);
        if (command.type === "message.dispatch" && losesMessages()) {
          if (landsLostMessages) committed.push(command);
          yield* SubscriptionRef.set(session, Option.some(makeSession()));
          return yield* socketClosed;
        }
        if (command.type === "message.dispatch") committed.push(command);
        if (command.type !== "thread.fork") return { sequence: 0 };
        forks.push(command);
        if (!losesForks()) return { sequence: forks.length };
        yield* SubscriptionRef.set(session, Option.some(makeSession()));
        return yield* socketClosed;
      }),
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (input: { readonly threadId: ThreadId }) =>
      Effect.succeed({
        thread: { id: input.threadId, archivedAt: null, deletedAt: null },
        runs: committed
          .filter((command) => command.threadId === input.threadId)
          .map((command) => ({ userMessageId: command.messageId })),
      }),
  } as unknown as WsRpcProtocolClient;
  const makeSession = (): RpcSession => ({
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: () => client.subscribeServerConfig({}),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  });
  yield* SubscriptionRef.set(session, Option.some(makeSession()));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: memoryEnvironmentId,
      label: "Local",
      httpBaseUrl: "https://environment.example.test",
      wsBaseUrl: "wss://environment.example.test",
    }),
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      phase: "connected",
    }),
    session,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const rpc = Layer.effect(
    T3Rpc.T3Rpc,
    Effect.map(Effect.service(T3Rpc.T3Rpc), (unavailable) => ({
      ...unavailable,
      ...(http === undefined ? {} : { http }),
      client: Effect.succeed(client),
      run: <A, E>(
        operation: Effect.Effect<
          A,
          E,
          EnvironmentSupervisor.EnvironmentSupervisor | SecureRandom.SecureRandom
        >,
      ) =>
        operation.pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
        ),
    })),
  ).pipe(Layer.provide(T3RpcFixtures.layerUnavailable));
  // Built in the test's scope: held sends fork into the service's scope, which must stay open.
  const services = yield* Layer.build(
    ComposerApi.layer.pipe(
      Layer.provide([
        rpc,
        EnvironmentsFixtures.makeMemory([]),
        // Each fork's side chat reaches this client at once, as its shell row arrives.
        Layer.mock(EnvironmentShells.EnvironmentShells, {
          changes: () =>
            Stream.sync(() => ({
              ...EMPTY_SHELL_STATE,
              snapshot: Option.some({
                threads: forks.map((fork) => ({
                  id: fork.targetThreadId,
                  runtimeMode: "full-access",
                  archivedAt: null,
                  latestRunId: null,
                  latestUserMessageAt: null,
                })),
              } as unknown as OrchestrationV2ShellSnapshot),
            })),
        }),
        Layer.mock(EnvironmentServers.EnvironmentServers, { subscription: {} }),
        ThreadOpens.layer,
        uploads,
      ]),
    ),
  );
  const composer = Context.get(services, ComposerApi.ComposerApi);
  return { composer, forks, dispatched };
});

it.effect("a side chat fork lost to a reconnect is resent once with the same ids", () =>
  Effect.gen(function* () {
    let lost = 0;
    const { composer, forks } = yield* makeComposer(() => lost++ === 0);

    const sideChatId = yield* composer.forkSideChat(sourceThreadId, null);

    expect(forks).toHaveLength(2);
    assert.deepStrictEqual(forks[1], forks[0]);
    expect(forks[0]!.targetThreadId).toBe(sideChatId);
  }),
);

const sideChatQuestion = {
  threadId: sourceThreadId,
  text: "Why did the build fail?",
  provider: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  modelOptions: [],
  attachments: [],
  dispatchMode: "auto" as const,
  freshContext: false,
  threadMentions: [],
  compactFirst: false,
};
const messageSends = (dispatched: ReadonlyArray<OrchestrationV2Command>) =>
  dispatched.filter((command) => command.type === "message.dispatch");

it.effect(
  "a side chat question whose reply was lost is not resent; again opens where it landed",
  () =>
    Effect.gen(function* () {
      let lost = 0;
      const { composer, dispatched, forks } = yield* makeComposer(
        () => false,
        undefined,
        () => lost++ === 0,
      );

      yield* Effect.flip(composer.sendSideChat(sideChatQuestion, null));
      expect(messageSends(dispatched)).toHaveLength(1);

      const again = yield* composer.sendSideChat(sideChatQuestion, null);
      assert.deepStrictEqual(again, { _tag: "Started", threadId: forks[0]!.targetThreadId });
      expect(messageSends(dispatched)).toHaveLength(1);
      expect(forks).toHaveLength(1);
    }),
);

it.effect("a side chat question that may not have landed asks before starting another", () =>
  Effect.gen(function* () {
    let lost = 0;
    const { composer, dispatched, forks } = yield* makeComposer(
      () => false,
      undefined,
      () => lost++ === 0,
      undefined,
      false,
    );

    yield* Effect.flip(composer.sendSideChat(sideChatQuestion, null));
    const unconfirmed = yield* composer.sendSideChat(sideChatQuestion, null);
    assert.strictEqual(unconfirmed._tag, "Unconfirmed");
    expect(messageSends(dispatched)).toHaveLength(1);

    // An edited draft is a different message, so it starts its own side chat meanwhile.
    const edited = yield* composer.sendSideChat({ ...sideChatQuestion, text: "And now?" }, null);
    assert.strictEqual(edited._tag, "Started");
    assert.strictEqual((yield* composer.sendSideChat(sideChatQuestion, null))._tag, "Unconfirmed");

    if (unconfirmed._tag === "Unconfirmed") {
      yield* composer.forgetSideChatAttempt(unconfirmed.attempt);
    }
    const restarted = yield* composer.sendSideChat(sideChatQuestion, null);
    assert.strictEqual(restarted._tag, "Started");
    expect(forks).toHaveLength(3);
    expect(new Set(forks.map((fork) => fork.targetThreadId)).size).toBe(3);
    expect(messageSends(dispatched)).toHaveLength(3);
  }),
);

it.effect("an ordinary send whose reply was lost is resent twice, then fails, as apps/web", () =>
  Effect.gen(function* () {
    const prompt = {
      threadId: sourceThreadId,
      text: "Ship it",
      provider: ProviderInstanceId.make("codex"),
      model: "gpt-5",
      modelOptions: [],
      attachments: [],
      dispatchMode: "auto" as const,
      freshContext: false,
      threadMentions: [],
      compactFirst: false,
    };
    const sendsOf = (dispatched: ReadonlyArray<OrchestrationV2Command>) =>
      dispatched.filter((command) => command.type === "message.dispatch");

    let lostTwice = 0;
    const recovered = yield* makeComposer(
      () => false,
      undefined,
      () => lostTwice++ < 2,
    );
    yield* recovered.composer.sendPrompt(prompt);
    expect(sendsOf(recovered.dispatched)).toHaveLength(3);
    expect(new Set(sendsOf(recovered.dispatched).map((command) => command.commandId)).size).toBe(1);

    const gone = yield* makeComposer(
      () => false,
      undefined,
      () => true,
    );
    const failed = yield* Effect.flip(gone.composer.sendPrompt(prompt));
    expect(failed._tag).toBe("ComposerRequestError");
    expect(sendsOf(gone.dispatched)).toHaveLength(3);
  }),
);

it.effect("starting a side chat again after its fork was lost reuses that fork's ids", () =>
  Effect.gen(function* () {
    let reconnecting = true;
    const { composer, forks } = yield* makeComposer(() => reconnecting);

    yield* Effect.flip(composer.forkSideChat(sourceThreadId, null));
    reconnecting = false;
    const sideChatId = yield* composer.forkSideChat(sourceThreadId, null);

    expect(new Set(forks.map((fork) => fork.commandId)).size).toBe(1);
    expect(new Set(forks.map((fork) => fork.targetThreadId))).toEqual(new Set([sideChatId]));
  }),
);

it.effect("a side chat started again after a reload reuses the fork it lost (#47803)", () =>
  Effect.gen(function* () {
    const stored = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));

    const lost = yield* makeComposer(() => true);
    yield* Effect.flip(lost.composer.forkSideChat(sourceThreadId, null));
    // A reload builds the composer again; only session storage remembers the lost fork.
    const reloaded = yield* makeComposer(() => false);
    const sideChatId = yield* reloaded.composer.forkSideChat(sourceThreadId, null);

    expect(reloaded.forks).toHaveLength(1);
    assert.deepStrictEqual(reloaded.forks[0], lost.forks[0]);
    expect(sideChatId).toBe(lost.forks[0]!.targetThreadId);
    expect(stored.size).toBe(0);
  }),
);

it.effect(
  "an image sent without text goes as apps/web sends it: a prompt, its record, sources",
  () =>
    Effect.gen(function* () {
      const { composer, dispatched } = yield* makeComposer(() => false);
      const image = {
        type: "image" as const,
        id: ChatAttachmentId.make("att-shot"),
        name: "Screenshot.png",
        mimeType: "image/png",
        sizeBytes: 4_632,
      };
      const pasted = {
        type: "file" as const,
        id: ChatAttachmentId.make("att-paste"),
        name: "pasted-text.txt",
        mimeType: "text/plain",
        sizeBytes: 40_000,
        source: { _tag: "pasted-text" as const },
      };
      yield* composer.sendPrompt({
        threadId: sourceThreadId,
        text: "",
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5",
        modelOptions: [],
        attachments: [image, pasted],
        dispatchMode: "auto",
        freshContext: false,
        threadMentions: [],
        compactFirst: false,
      });

      const sent = dispatched.find((command) => command.type === "message.dispatch");
      assert(sent?.type === "message.dispatch");
      expect(sent.text).toBe(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);
      expect(sent.attachments).toEqual([image, pasted]);
      // The image has no chip in the text, yet its record goes, as apps/web's buildMessageContext.
      expect(
        sent.context?.records.map((record) => [
          record.kind,
          "attachmentId" in record ? record.attachmentId : null,
        ]),
      ).toEqual([["image", "att-shot"]]);
    }),
);

it.effect(
  "a send first saves the checkout's branch, the permission mode and the interaction mode",
  () =>
    Effect.gen(function* () {
      const { composer, dispatched } = yield* makeComposer(() => false);
      yield* composer.sendPrompt({
        threadId: sourceThreadId,
        text: "Carry on",
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5",
        modelOptions: [],
        attachments: [],
        dispatchMode: "auto",
        freshContext: false,
        threadMentions: [],
        compactFirst: false,
        nextTurn: { branch: "main", runtimeMode: "auto", interactionMode: "default" },
      });
      // apps/web persistThreadSettingsForNextTurn's order, before the message.
      expect(dispatched.map((command) => command.type)).toEqual([
        "thread.metadata.update",
        "thread.runtime-mode.set",
        "thread.interaction-mode.set",
        "message.dispatch",
      ]);
      const metadata = dispatched[0];
      assert(metadata?.type === "thread.metadata.update");
      expect([metadata.branch, metadata.worktreePath]).toEqual(["main", null]);
    }),
);

const decodeProvider = Schema.decodeSync(ServerProvider);

const fx = (fields: Partial<typeof ServerProvider.Encoded>) =>
  ComposerApi.catalogProviderFromServer(
    decodeProvider({
      instanceId: "fx",
      driver: "fx",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-01T00:00:00.000Z",
      models: [],
      ...fields,
    }),
  );

it("carries each model's backend and the provider's backends for the picker's sections", () => {
  const provider = fx({
    status: "warning",
    subProviders: [{ name: "Bedrock" }, { name: "Vertex", unavailableReason: "Signed out." }],
    models: [
      { slug: "opus", name: "Opus", subProvider: "Bedrock", isCustom: false, capabilities: null },
    ],
  });
  assert.strictEqual(provider.models[0]?.subProvider, "Bedrock");
  assert.deepStrictEqual(provider.subProviders, [
    { name: "Bedrock" },
    { name: "Vertex", unavailableReason: "Signed out." },
  ]);
  // apps/web: a warning still offers the models of a backend with no problem of its own.
  assert.isTrue(provider.pickerReady);
});

it("keeps a provider turned off in settings in the catalog, marked off and not picker-ready", () => {
  const provider = fx({ enabled: false });
  assert.isFalse(provider.enabled);
  assert.isFalse(provider.pickerReady);
  assert.isFalse(provider.offersSetup);
});

it("offers setup for a signed-out provider that setup can sign in, as apps/web", () => {
  const provider = fx({
    status: "error",
    auth: { status: "unauthenticated" },
    setup: { canAuthenticate: true, canInstall: false },
  });
  assert.isTrue(provider.offersSetup);
  assert.isFalse(provider.pickerReady);
  assert.strictEqual(provider.statusMessage, "Open provider setup to sign in.");
});

it.effect("Retry transcribes the recording a failed transcription kept, once", () =>
  Effect.gen(function* () {
    const transcribed: Array<number> = [];
    let available = false;
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.body._tag === "Uint8Array") transcribed.push(request.body.body.length);
        return HttpClientResponse.fromWeb(
          request,
          available
            ? new Response(JSON.stringify({ text: " hello world " }))
            : new Response("transcriber down", { status: 503 }),
        );
      }),
    );
    const { composer } = yield* makeComposer(
      () => false,
      // The real client resolves routes against the environment's origin.
      http.pipe(
        HttpClient.mapRequest(HttpClientRequest.prependUrl("https://environment.example.test")),
      ),
    );
    const pcm = new Uint8Array(new Float32Array([0.1, 0.2]).buffer);

    const first = yield* composer.voice.keepRecording(pcm);
    const failed = yield* Effect.flip(composer.voice.retry(first));
    // The failure keeps the audio again, under a new id, so the next Retry needs no recording.
    expect(failed.stage).toBe("transcribe");
    expect(failed.recording).toBeDefined();
    expect(failed.recording).not.toBe(first);

    available = true;
    expect(yield* composer.voice.retry(failed.recording!)).toBe("hello world");
    expect(transcribed).toHaveLength(2);
    // Taken once: the same recording cannot be transcribed twice.
    const dropped = yield* Effect.flip(composer.voice.retry(failed.recording!));
    expect(dropped.recording).toBeUndefined();
    expect(transcribed).toHaveLength(2);
  }),
);

it.effect("cancel drops a kept recording, so Retry has nothing left to transcribe", () =>
  Effect.gen(function* () {
    const { composer } = yield* makeComposer(() => false);
    const recording = yield* composer.voice.keepRecording(new Uint8Array(8));
    yield* composer.voice.cancel;
    expect(yield* composer.voice.takeRecording(recording)).toBeNull();
  }),
);

it.effect("a cloud recording goes to the provider's transcribe route with the chosen model", () =>
  Effect.gen(function* () {
    const sent: Array<{ readonly url: string; readonly body: Uint8Array | null }> = [];
    const http = HttpClient.make((request, url) =>
      Effect.sync(() => {
        sent.push({
          url: `${url.pathname}${url.search}`,
          body: request.body._tag === "Uint8Array" ? request.body.body : null,
        });
        return HttpClientResponse.fromWeb(
          request,
          sent.length === 1
            ? new Response(JSON.stringify({ text: " hello world " }))
            : new Response(
                JSON.stringify({
                  _tag: "CloudSpeechError",
                  provider: "openrouter",
                  reason: "rate-limit",
                }),
                { status: 422 },
              ),
        );
      }),
    ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("https://environment.example.test")));
    const pcm = new Uint8Array(new Float32Array([0.1, 0.2]).buffer);
    const request = ComposerApi.transcriptionRequest(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, {
      provider: "openrouter",
      model: "openai/whisper-large-v3",
    });

    expect(yield* ComposerApi.transcribeWith(http, request)).toBe("hello world");
    expect(sent[0]?.url).toBe(
      "/api/voice/cloud/openrouter/transcribe?model=openai%2Fwhisper-large-v3",
    );
    expect(sent[0]?.body).toEqual(
      encodeSpeechPcmRequest(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS),
    );
    // The provider's refusal is what the error pill's tooltip shows, as apps/web's.
    const refused = yield* Effect.flip(ComposerApi.transcribeWith(http, request));
    expect(refused.message).toBe(
      "OpenRouter reached a usage limit. Check the account's quota or try again later.",
    );
  }),
);

it.effect("a reload while a held send uploads keeps its message saved, as apps/web (#56406)", () =>
  Effect.gen(function* () {
    const { storage } = memoryStorage();
    const page = Object.assign(new EventTarget(), { localStorage: storage });
    vi.stubGlobal("window", page);
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const uploads = Context.get(
      yield* Layer.build(
        AttachmentUploadsFixtures.makeMemory({
          transfer: () => Effect.never,
        }).pipe(Layer.provide(AtomRegistry.layer)),
      ),
      AttachmentUploads.AttachmentUploads,
    );
    const { composer } = yield* makeComposer(
      () => false,
      undefined,
      undefined,
      Layer.succeed(AttachmentUploads.AttachmentUploads, uploads),
    );
    yield* uploads.start({
      id: "upload-1",
      owner: "draft",
      environmentId: memoryEnvironmentId,
      type: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      file: new Blob(["notes"]),
    });
    const settled = yield* Deferred.make<string | null>();
    const draft = { text: "Read my notes", attachments: [], previews: {}, imageBytes: {} };
    yield* composer.sendWhenUploaded(
      {
        threadId: sourceThreadId,
        text: "Read my notes",
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5",
        modelOptions: [],
        attachments: [],
        dispatchMode: "auto",
        freshContext: false,
        threadMentions: [],
        compactFirst: false,
      },
      [{ id: "upload-1", type: "file", replaces: [] }],
      (failure) => Deferred.succeed(settled, failure),
      { key: "draft", draft },
    );

    page.dispatchEvent(new Event("pagehide"));
    assert.strictEqual(ComposerApi.readStoredDraft("draft")?.text, "Read my notes");

    // A page kept for back navigation drops the copy once the send is over.
    yield* uploads.release("upload-1");
    assert.isString(yield* Deferred.await(settled));
    assert.isNull(ComposerApi.readStoredDraft("draft"));
  }),
);

it.effect("the stash lists apps/web's stashed prompts after this app's own, once", () =>
  Effect.gen(function* () {
    const own = {
      id: "own-1",
      createdAt: "2026-12-02T00:00:00.000Z",
      text: "mine",
      attachments: [],
    };
    const { storage, values } = memoryStorage({
      [APPS_WEB_STASH_KEY]: JSON.stringify(appsWebPromptStash),
      "t3code.effect.prompt-stash.v1": JSON.stringify([own]),
    });
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const { composer } = yield* makeComposer(() => false);

    const listed = yield* composer.listStash;
    assert.deepStrictEqual(
      listed.map((entry) => entry.id),
      ["own-1", "stash-1", "stash-2"],
    );
    // A stash entry taken here stays taken.
    yield* composer.removeStash("stash-1");
    assert.deepStrictEqual(
      (yield* composer.listStash).map((entry) => entry.id),
      ["own-1", "stash-2"],
    );
    assert.strictEqual(values.get(APPS_WEB_STASH_KEY), JSON.stringify(appsWebPromptStash));
  }),
);

it.effect(
  "the stash follows another tab, emptying when site data is cleared but kept when storage can't be read, as apps/web (#51947)",
  () =>
    Effect.gen(function* () {
      const key = "t3code.effect.prompt-stash.v1";
      const entry = {
        id: "other-1",
        createdAt: "2026-12-02T00:00:00.000Z",
        text: "x",
        attachments: [],
      };
      const { storage, values } = memoryStorage({ [key]: JSON.stringify([entry]) });
      const target = new EventTarget();
      let readable = true;
      const guarded: Storage = {
        ...storage,
        getItem: (name) => {
          if (!readable) throw new DOMException("denied", "SecurityError");
          return storage.getItem(name);
        },
      };
      vi.stubGlobal("window", Object.assign(target, { localStorage: guarded }));
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const storageEvent = (name: string | null) =>
        Effect.sync(() => target.dispatchEvent(Object.assign(new Event("storage"), { key: name })));
      const seen: Array<ReadonlyArray<string>> = [];
      yield* ComposerApi.otherTabStash.pipe(
        Stream.runForEach((entries) => Effect.sync(() => seen.push(entries.map((e) => e.id)))),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      yield* storageEvent(key);
      readable = false;
      yield* storageEvent(key);
      readable = true;
      yield* storageEvent("unrelated");
      values.delete(key);
      yield* storageEvent(null);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(seen, [["other-1"], []]);
    }),
);

it.effect(
  "a draft open in two tabs keeps what each tab changed, and waits out unreadable storage, as apps/web (#56802, #56835)",
  () =>
    Effect.gen(function* () {
      const key = "two-tab-thread";
      const storageKey = `t3code.effect.draft.${key}`;
      const { storage, values } = memoryStorage({
        [storageKey]: JSON.stringify({ text: "draft", attachments: [] }),
      });
      let readable = true;
      const guarded: Storage = {
        ...storage,
        getItem: (name) => {
          if (!readable) throw new DOMException("denied", "SecurityError");
          return storage.getItem(name);
        },
      };
      vi.stubGlobal("window", { localStorage: guarded });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const { composer } = yield* makeComposer(() => false);
      const image = {
        type: "image" as const,
        id: ChatAttachmentId.make("first"),
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 1,
      };
      const saved = () => JSON.parse(values.get(storageKey) ?? "null");
      const otherTabSaves = (draft: object) =>
        Effect.sync(() => values.set(storageKey, JSON.stringify(draft)));

      assert.strictEqual(ComposerApi.readStoredDraft(key)?.text, "draft");
      yield* otherTabSaves({
        text: "draft",
        attachments: [image],
        previews: { first: "data:image/png;base64,AA==" },
      });
      yield* composer.persistDraft(key, { text: "edited draft", attachments: [] });
      assert.deepStrictEqual(saved(), {
        text: "edited draft",
        attachments: [image],
        previews: { first: "data:image/png;base64,AA==" },
      });

      readable = false;
      yield* composer.saveDraft(key, { text: "edited again", attachments: [] });
      assert.strictEqual(saved().text, "edited draft");
      readable = true;
      yield* composer.saveDraft(key, { text: "edited again", attachments: [] });
      assert.deepStrictEqual(saved().attachments, [image]);
      assert.strictEqual(saved().text, "edited again");

      // A message typed after a send is new: it takes none of the old message's images.
      yield* composer.saveDraft(key, { text: "", attachments: [] });
      yield* otherTabSaves({ text: "edited again", attachments: [image] });
      yield* composer.persistDraft(key, { text: "follow-up", attachments: [] });
      assert.deepStrictEqual(saved(), { text: "follow-up", attachments: [] });
    }),
);

it.effect(
  "an unsent draft follows its thread to another machine, unless one waits there, as apps/web (#59951)",
  () =>
    Effect.gen(function* () {
      const stored = (key: string) => `t3code.effect.draft.${key}`;
      const { storage, values } = memoryStorage({
        [stored("here")]: JSON.stringify({ text: "unsent", attachments: [] }),
        [stored("busy")]: JSON.stringify({ text: "mine", attachments: [] }),
        [stored("taken")]: JSON.stringify({ text: "theirs", attachments: [] }),
      });
      vi.stubGlobal("window", { localStorage: storage });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const { composer } = yield* makeComposer(() => false);

      yield* composer.moveDraft("here", "there");
      assert.isFalse(values.has(stored("here")));
      assert.strictEqual(ComposerApi.readStoredDraft("there")?.text, "unsent");

      yield* composer.moveDraft("busy", "taken");
      assert.strictEqual(ComposerApi.readStoredDraft("busy")?.text, "mine");
      assert.strictEqual(ComposerApi.readStoredDraft("taken")?.text, "theirs");

      // Its context and pasted keys go too, even with no text beside them.
      const registry = yield* AtomRegistry.AtomRegistry;
      const mention = { threadId: ThreadId.make("thread-x"), title: "Other thread" };
      writeDraftContext("keys", { annotations: [], threadMentions: [mention], replyTo: null });
      const pasted = {
        id: 1,
        name: "OPENAI_API_KEY",
        value: Redacted.make("sk-fake-0123456789"),
        text: Redacted.make("OPENAI_API_KEY=sk-fake-0123456789"),
      };
      registry.set(DraftPendingKeys.family("keys"), [pasted]);
      yield* composer.moveDraft("keys", "moved");
      assert.deepStrictEqual(readDraftContext("moved").threadMentions, [mention]);
      assert.deepStrictEqual(readDraftContext("keys").threadMentions, []);
      assert.deepStrictEqual(registry.get(DraftPendingKeys.family("moved")), [pasted]);
      assert.deepStrictEqual(registry.get(DraftPendingKeys.family("keys")), []);
    }).pipe(Effect.provide(AtomRegistry.layer)),
);

it("files up to 2 GiB attach on this machine, over a direct LAN and over Tailscale, the usual cap elsewhere, as apps/web", () => {
  const at = (httpBaseUrl: string) => ({
    target: new PrimaryConnectionTarget({
      environmentId: memoryEnvironmentId,
      label: "Local",
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
    }),
    httpBaseUrl,
  });
  const offer = { maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES };
  const limit = ComposerApi.fileAttachmentMaxBytes;
  assert.strictEqual(
    limit(offer, at("http://127.0.0.1:3773/")),
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  );
  assert.strictEqual(
    limit(offer, at("http://100.101.102.103:3773/")),
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  );
  assert.strictEqual(
    limit(offer, at("http://192.168.1.10:3773/")),
    PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  );
  assert.strictEqual(
    limit(offer, at("https://desk.example.com/")),
    PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
  assert.strictEqual(limit(offer, null), PROVIDER_SEND_TURN_MAX_FILE_BYTES);
  assert.isNull(limit(undefined, at("http://127.0.0.1:3773/")));
});
