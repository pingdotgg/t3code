import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  StashEntry,
  StoredDraft,
  ComposerCatalog,
  type ComposerEnvironmentNotices,
  type LaunchThreadInput,
  ThreadMention,
  type SendPromptInput,
} from "../domain/composer/composerSchemas.ts";
import * as T3Server from "./T3Server.ts";
import {
  ComposerRequestError,
  type SideChatStart,
  type DraftRef,
  type DraftRefPage,
  IDLE_ACTIVITY,
  ComposerApi,
  makeStashEntry,
} from "./ComposerApi.ts";

const NO_NOTICES: ComposerEnvironmentNotices = { connection: null, serverUpdate: null };

// Written as the wire carries it; decoding brands its ids.
export const MEMORY_COMPOSER_CATALOG = Schema.decodeSync(ComposerCatalog)({
  freshContextSupported: true,
  fileAttachmentMaxBytes: 50 * 1024 * 1024,
  multipleModelsSupported: true,
  environmentId: "env-local",
  serverVersion: null,
  providers: [
    {
      instanceId: "devReplay",
      driver: "devReplay",
      displayName: "Replay (dev)",
      supportedRuntimeModes: [],
      showInteractionModeToggle: true,
      enabled: true,
      pickerReady: true,
      offersSetup: false,
      statusMessage: "",
      models: [{ slug: "showcase", name: "Showcase", descriptors: [] }],
      skills: [
        {
          name: "review",
          displayName: "Review",
          description: "Review the current diff",
          path: "/skills/review/SKILL.md",
          enabled: true,
        },
      ],
      slashCommands: [{ name: "compact", description: "Summarize the conversation" }],
    },
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      supportedRuntimeModes: ["approval-required", "auto", "full-access"],
      showInteractionModeToggle: true,
      enabled: true,
      pickerReady: true,
      offersSetup: false,
      statusMessage: "",
      models: [
        {
          slug: "gpt-5",
          name: "GPT-5",
          descriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium", isDefault: true },
                { id: "high", label: "High" },
              ],
            },
            { id: "fastMode", label: "Fast mode", type: "boolean", currentValue: false },
          ],
        },
      ],
      skills: [],
      slashCommands: [{ name: "usage-limits", description: "Show this provider's usage limits" }],
    },
  ],
});

const MEMORY_THREADS = Schema.decodeSync(Schema.Array(ThreadMention))([
  { threadId: "thread-1", title: "Try Effect UI" },
]);

export interface ComposerApiMemoryOptions {
  readonly catalog?: ComposerCatalog;
  readonly threads?: ReadonlyArray<ThreadMention>;
  readonly suggestion?: string;
  readonly onSend?: (input: SendPromptInput) => void;
  /** Every send fails, as a dropped connection would. */
  readonly failSend?: boolean;
  readonly onDiscardSideChat?: (threadId: ThreadId) => void;
  readonly onForkSideChat?: (threadId: ThreadId) => void;
  /** Side chat messages find an earlier send of theirs that went unanswered. */
  readonly unconfirmedSideChat?: boolean;
  readonly onLaunch?: (input: LaunchThreadInput) => void;
  /** The banner stack's environment state, so a test can drive offline and update notices. */
  readonly notices?: Stream.Stream<ComposerEnvironmentNotices>;
  readonly onRetryConnection?: (environmentId: EnvironmentId) => void;
  readonly onDisconnect?: (environmentId: EnvironmentId) => Effect.Effect<void>;
  readonly refs?: ReadonlyArray<DraftRef>;
  /** The branch list's pages by cursor; without them `refs` is the only page. */
  readonly refPages?: Readonly<Record<number, DraftRefPage>>;
  readonly tracksFolders?: boolean;
  /** Codex `/feedback`: whether the thread has a provider session, and what the upload answers. */
  readonly providerThreadStarted?: boolean;
  readonly feedback?: Effect.Effect<string, ComposerRequestError>;
  /** Dictation in place of the microphone and transcriber, which tests never touch. */
  readonly voice?: Partial<ComposerApi["Service"]["voice"]>;
  /** Runs before each draft load, so a test can hold one in flight. */
  readonly beforeLoadDraft?: Effect.Effect<void>;
}

export const makeMemory = (options?: ComposerApiMemoryOptions) =>
  Layer.effect(
    ComposerApi,
    Effect.gen(function* () {
      const drafts = yield* Ref.make(new Map<string, StoredDraft>());
      const stash = yield* Ref.make<ReadonlyArray<StashEntry>>([]);
      // With a memory T3Server alongside, sends reach its thread so app-level tests see replies.
      const server = yield* Effect.serviceOption(T3Server.T3Server);
      let launched = 0;
      // Whether a recording is under way, as the real service's capture: start opens it, and
      // stopping or cancelling ends it.
      let recording = false;
      const voiceCapture = (voice: ComposerApiMemoryOptions["voice"]) => {
        const ended = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.andThen(
            Effect.sync(() => {
              recording = false;
            }),
            effect,
          );
        return {
          start: (...args: Parameters<ComposerApi["Service"]["voice"]["start"]>) =>
            Effect.tap(voice?.start?.(...args) ?? Effect.void, () =>
              Effect.sync(() => {
                recording = true;
              }),
            ),
          stop: ended(voice?.stop ?? Effect.succeed("")),
          stopRecording: ended(voice?.stopRecording ?? Effect.succeed(null)),
          cancel: ended(voice?.cancel ?? Effect.void),
        };
      };
      return {
        catalog: Stream.succeed(options?.catalog ?? MEMORY_COMPOSER_CATALOG),
        loadDraft: (key) =>
          Effect.andThen(
            options?.beforeLoadDraft ?? Effect.void,
            Ref.get(drafts).pipe(Effect.map((map) => Option.fromNullishOr(map.get(key)))),
          ),
        saveDraft: (key, draft) =>
          Ref.update(drafts, (map) => {
            const next = new Map(map);
            if (draft.text.length === 0 && draft.attachments.length === 0) next.delete(key);
            else next.set(key, draft);
            return next;
          }),
        moveDraft: (from, to) =>
          Ref.update(drafts, (map) => {
            const draft = map.get(from);
            if (draft === undefined || map.has(to)) return map;
            const next = new Map(map);
            next.set(to, draft);
            next.delete(from);
            return next;
          }),
        persistDraft: (key, draft) =>
          Ref.update(drafts, (map) => {
            const next = new Map(map);
            if (draft.text.length === 0 && draft.attachments.length === 0) next.delete(key);
            else next.set(key, draft);
            return next;
          }).pipe(Effect.as([])),
        listStash: Ref.get(stash),
        saveStash: (input) =>
          makeStashEntry(input).pipe(
            Effect.flatMap((entry) => Ref.updateAndGet(stash, (list) => [entry, ...list])),
          ),
        removeStash: (id) => Ref.updateAndGet(stash, (list) => list.filter((e) => e.id !== id)),
        // The memory queue has every upload landed, so a held send goes at once.
        sendWhenUploaded: (input, _waitFor, settle) =>
          Effect.sync(() => options?.onSend?.(input)).pipe(
            Effect.andThen(
              options?.failSend === true
                ? Effect.fail(
                    new ComposerRequestError({ operation: "sendPrompt", cause: "offline" }),
                  )
                : Effect.void,
            ),
            Effect.match({ onSuccess: () => null, onFailure: (error) => error.message }),
            Effect.flatMap(settle),
          ),
        sendPrompt: (input) =>
          Effect.sync(() => options?.onSend?.(input)).pipe(
            Effect.andThen(
              options?.failSend === true
                ? Effect.fail(
                    new ComposerRequestError({ operation: "sendPrompt", cause: "offline" }),
                  )
                : Effect.void,
            ),
            Effect.andThen(
              Option.match(server, {
                onNone: () => Effect.void,
                onSome: (t3) =>
                  t3.sendMessage({
                    threadId: input.threadId,
                    text: input.text,
                    provider: input.provider,
                    model: input.model,
                    attachments: input.attachments,
                  }),
              }),
            ),
            Effect.catchTags({
              T3ServerRequestError: (cause) =>
                Effect.fail(new ComposerRequestError({ operation: "sendPrompt", cause })),
            }),
          ),
        launchThread: (input, threadId) =>
          Effect.sync(() => {
            options?.onLaunch?.(input);
            launched += 1;
            return threadId ?? ThreadId.make(`thread-launched-${launched}`);
          }),
        listDraftRefs: () => Effect.succeed(options?.refs ?? []),
        listDraftRefPage: (_cwd, cursor) =>
          Effect.succeed(
            options?.refPages?.[cursor] ?? { refs: options?.refs ?? [], nextCursor: null },
          ),
        previousWorktree: () => Stream.succeed(null),
        tracksFolders: () => Stream.succeed(options?.tracksFolders ?? false),
        ensureScratchProject: Effect.fail(
          new ComposerRequestError({ operation: "ensureScratch", cause: "no scratch project" }),
        ),
        refreshWorkspace: () => Effect.void,
        canManageProviders: Effect.succeed(true),
        consumeResetCredit: () => Effect.succeed({ outcome: "reset" }),
        providerThreadStarted: () => Effect.succeed(options?.providerThreadStarted ?? true),
        uploadFeedback: () => options?.feedback ?? Effect.succeed("feedback-1"),
        limitRecovery: () => Stream.succeed(null),
        updateLimitRecovery: () => Effect.void,
        providerStatus: () => Stream.succeed(null),
        refreshProviderStatus: () => Effect.void,
        projectClone: () => Stream.succeed(null),
        projectCloneAction: () => Effect.void,
        searchThreads: (query) =>
          Effect.succeed(
            query.trim().length < 2
              ? []
              : (options?.threads ?? MEMORY_THREADS).filter((thread) =>
                  thread.title.toLowerCase().includes(query.trim().toLowerCase()),
                ),
          ),
        searchProjects: () => Effect.succeed([]),
        promptSuggestion: () =>
          options?.suggestion === undefined ? Stream.empty : Stream.succeed(options.suggestion),
        forkSideChat: (threadId) =>
          Effect.sync(() => {
            options?.onForkSideChat?.(threadId);
            return ThreadId.make("thread-side-1");
          }),
        // apps/web's useSideChat: a side chat its message never reached is dropped.
        sendSideChat: (message) =>
          Effect.sync(() => {
            options?.onForkSideChat?.(message.threadId);
            options?.onSend?.({ ...message, threadId: ThreadId.make("thread-side-1") });
          }).pipe(
            Effect.andThen(
              options?.failSend === true
                ? Effect.sync(() =>
                    options.onDiscardSideChat?.(ThreadId.make("thread-side-1")),
                  ).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new ComposerRequestError({ operation: "sendPrompt", cause: "offline" }),
                      ),
                    ),
                  )
                : Effect.succeed<SideChatStart>(
                    options?.unconfirmedSideChat === true
                      ? {
                          _tag: "Unconfirmed",
                          attempt: {
                            sourceThreadId: message.threadId,
                            commandId: CommandId.make("command-side-1"),
                            turnKey: null,
                          },
                          detail: null,
                        }
                      : { _tag: "Started", threadId: ThreadId.make("thread-side-1") },
                  ),
            ),
          ),
        forgetSideChatAttempt: () => Effect.void,
        discardSideChat: (threadId) => Effect.sync(() => options?.onDiscardSideChat?.(threadId)),
        restartAgentSession: () => Effect.void,
        notices: () => options?.notices ?? Stream.succeed(NO_NOTICES),
        retryConnection: (environmentId) =>
          Effect.sync(() => options?.onRetryConnection?.(environmentId)),
        disconnect: (environmentId) => options?.onDisconnect?.(environmentId) ?? Effect.void,
        voice: {
          status: () => Effect.succeed(null),
          prewarm: () => Effect.void,
          requireCloudKey: () => Effect.void,
          activity: Stream.succeed(IDLE_ACTIVITY),
          interruptions: Stream.never,
          recording: Effect.sync(() => recording),
          retry: () => Effect.succeed(""),
          keepRecording: () => Effect.succeed("voice-recording-1"),
          takeRecording: () => Effect.succeed(null),
          cleanUp: (request) => Effect.succeed(request.transcript),
          models: () => Effect.succeed({ models: [] }),
          downloadModel: () => Effect.succeed({ models: [] }),
          selectModel: () => Effect.void,
          cancelModelDownload: () => Effect.void,
          ...options?.voice,
          ...voiceCapture(options?.voice),
        },
      } satisfies ComposerApi["Service"];
    }),
  );

export const layerMemory = makeMemory();
