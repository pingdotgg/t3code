import { type AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  ComposerContextId,
  type FileContextRecord,
  type ImageContextRecord,
  type TerminalContextRecord,
} from "@t3tools/contracts/composerContext";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ServerProvider } from "@t3tools/contracts/server";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as Locator from "effect/ui/testing/Locator";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { Composer, ComposerEvents, ComposerProps } from "../src/components/Composer.ts";
import { ComposerAsk } from "../src/components/composer/composerState.ts";
import type { PromptEditorRecord } from "../src/components/composer/promptEditor/chips.ts";

import { type PromptEditorEvent } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { terminalContextRecord } from "../src/components/terminal/terminalContext.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import { Toast } from "../src/ui/index.ts";
import { Confirmations, ConfirmationsRelay } from "../src/ui/Confirmations.ts";
import { ImageLightbox } from "../src/ui/ImageLightbox.ts";
import { PendingQueuedSends } from "../src/components/composer/pendingQueuedSends.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { I18n } from "../src/i18n/I18n.ts";
import {
  makePlayApp,
  type PlayAppOptions,
  type PlayHost,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "./PlayApp.ts";
import * as FakeMicrophone from "./FakeMicrophone.ts";
import { CODEX_ENCODED, provider, replay } from "./FakeServer.ts";
import type { AttachmentsOptions } from "./server/Attachments.ts";

const HostMessage = UiSchema.TaggedEnum({ Forwarded: { event: ComposerEvents } });

// The composer toasts through the Toast owner App puts above it, open on the composer's thread, asks
// through App's confirmation relay, and tells its parent what it did:
// the host passes each event on, so a story reads them where a real parent would.
export const HostedComposer = Html.component({
  name: "HostedComposer",
  props: ComposerProps,
  model: Schema.Null,
  message: HostMessage,
  events: ComposerEvents,
})
  .make({
    init: () => null,
    update: { Forwarded: ($, { event }) => $.emit(event) },
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              Toast.ScopedOwner(h, {
                props: {
                  scope:
                    h.props.threadId === undefined
                      ? null
                      : scopedThreadKey({
                          environmentId: h.props.environmentId,
                          threadId: h.props.threadId,
                        }),
                },
                view: () =>
                  Composer(h, {
                    props: h.props,
                    onEmit: (event) => HostMessage.Forwarded({ event }),
                  }),
              }),
              ConfirmationsRelay(h, {}),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer]));

let lastEditReport = 0;
/** The next number for an edit report, which the editor raises with each one. */
export const nextEditReport = () => ++lastEditReport;

// TestHost runs no mounts, so the prompt editor's reports are sent as its mount would send them.
export const edited = (value: string): Extract<PromptEditorEvent, { _tag: "Edited" }> => ({
  _tag: "Edited",
  seq: nextEditReport(),
  value,
  cursor: value.length,
  textChanged: true,
});

// The editor's answer to a send key: the text it shows once every earlier edit is reported.
export const submitRequested = (seq: number, value: string): PromptEditorEvent => ({
  _tag: "SubmitRequested",
  seq,
  value,
  cursor: value.length,
});

/** The draft the composer saved for thread-1, as the prompt editor shows it, once it settles. */
export const expectDraft = Effect.fn("expectDraft")(function* <E>(
  play: {
    readonly expect: (locator: Locator.Locator) => {
      readonly toExist: () => Effect.Effect<void, E>;
    };
  },
  text: string,
) {
  yield* play.expect(HtmlLocator.label("Message")).toExist();
  const api = yield* ComposerApi.ComposerApi;
  const draft = yield* api.loadDraft(
    threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
  );
  assert.strictEqual(Option.match(draft, { onNone: () => "", onSome: (d) => d.text }), text);
});

export const modelOptions = [
  {
    provider: ProviderInstanceId.make("devReplay"),
    providerLabel: "Replay (dev)",
    model: "showcase",
    modelLabel: "Showcase",
  },
  {
    provider: ProviderInstanceId.make("codex"),
    providerLabel: "Codex",
    model: "gpt-5",
    modelLabel: "GPT-5",
  },
];

/**
 * The app's real services over fake servers, with the image lightbox App provides above every
 * composer, which a story can publish a saved drawing through.
 */
export const composerApp = (options: PlayAppOptions = {}) =>
  Layer.merge(makePlayApp(options), ImageLightbox.layer);

/** The chips the composer hands its prompt editor, which the editor draws. */
export const editorChips = Effect.map(TestHost.TestHost, (test) => {
  const editor = test.host.mounts().find((entry) => entry.mount.name === "t3/ComposerPromptEditor");
  const args = editor?.mount.args as
    | { readonly records: ReadonlyArray<PromptEditorRecord> }
    | undefined;
  return args?.records ?? [];
});

/** The text the composer hands its prompt editor: the draft, or an open question's answer. */
export const editorValue = Effect.map(TestHost.TestHost, (test) => {
  const editor = test.host.mounts().find((entry) => entry.mount.name === "t3/ComposerPromptEditor");
  return (editor?.mount.args as { readonly value: string } | undefined)?.value ?? "";
});

/** Whether the composer last handed its prompt editor a read-only draft. */
export const editorDisabled = Effect.map(TestHost.TestHost, (test) => {
  const editor = test.host.mounts().find((entry) => entry.mount.name === "t3/ComposerPromptEditor");
  return (editor?.mount.args as { readonly disabled: boolean } | undefined)?.disabled ?? false;
});

/** The number of the last edit report the composer took, which it hands its prompt editor. */
export const editorEditSeq = Effect.map(TestHost.TestHost, (test) => {
  const editor = test.host.mounts().find((entry) => entry.mount.name === "t3/ComposerPromptEditor");
  return (editor?.mount.args as { readonly editSeq: number } | undefined)?.editSeq ?? 0;
});

/** The code block language the composer last handed its prompt editor to apply. */
export const editorCodeLanguage = Effect.map(TestHost.TestHost, (test) => {
  const editor = test.host.mounts().find((entry) => entry.mount.name === "t3/ComposerPromptEditor");
  return (
    (
      editor?.mount.args as
        | {
            readonly codeLanguage: {
              readonly seq: number;
              readonly anchorId: string;
              readonly language: string;
            } | null;
          }
        | undefined
    )?.codeLanguage ?? null
  );
});

/** A machine this browser saved a connection to. */
export const LAPTOP = EnvironmentId.make("laptop");

/** The real composer services over a fake server that serves `proj-1` with `thread-1`. */
export const playComposer = (server: Omit<PlayHost, "environmentId"> = {}) =>
  composerApp({ url: "/threads/thread-1", primary: server });

/** The primary server now takes files up to `maxUploadBytes`, as a new config snapshot says. */
export const advertiseFileLimit = (maxUploadBytes: number) =>
  Effect.map(PlayServers, ({ primary: { host } }) =>
    host.pushServerConfig({
      version: 1,
      type: "snapshot",
      config: {
        ...host.serverConfig,
        environment: {
          ...host.serverConfig.environment,
          capabilities: {
            ...host.serverConfig.environment.capabilities,
            fileAttachments: { maxUploadBytes },
          },
        },
      },
    }),
  );

/** The messages the composer dispatched to its server, in order. */
export const sentMessages = Effect.map(PlayServers, (servers) =>
  servers.primary.commands.messages(),
);

export const threadComposerProps = {
  threadId: ThreadId.make("thread-1"),
  environmentId: PRIMARY_ENVIRONMENT_ID,
  cwd: "/workspace/codething-mvp",
  isRunning: false,
  isSending: false,
  provider: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  interactionMode: "default",
  modelOptions,
  sendsDirectly: true,
  projectId: ProjectId.make("proj-1"),
};

/** This device sends its audio to the thread's environment, as Settings → Voice chooses. */
export const chooseEnvironmentVoice = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
  core.updateDevicePreferences({
    voiceDestination: "environment",
    voiceEnvironmentId: PRIMARY_ENVIRONMENT_ID,
  }),
);

/** A second of quiet, heard by every recording open now. */
export const speak = Effect.map(FakeMicrophone.FakeMicrophone, (microphone) =>
  microphone.say(new Float32Array(16_000)),
);

/** The composer over a server whose Codex models hear audio, so a recording can attach raw. */
export const playComposerHearingAudio = composerApp({
  url: "/threads/thread-1",
  primary: {
    serverConfig: {
      providers: [
        replay,
        provider({
          ...CODEX_ENCODED,
          models: CODEX_ENCODED.models.map((model) => ({ ...model, supportsAudioInput: true })),
        }),
      ],
    },
  },
});

export const commentMic = Locator.inside(
  Locator.attr("data-citation-comment-editor", "true"),
  HtmlLocator.role("button", { name: "Start voice input" }),
);

export const answerQuote: AssistantCitation = {
  version: 1,
  environmentId: PRIMARY_ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("msg-answer"),
  text: "clamp",
  start: 6,
  end: 11,
  prefix: "Added ",
  suffix: ".",
};

/** The composer over a server whose Codex provider reports `changes`. */
export const playComposerWithCodex = (
  changes: Partial<typeof ServerProvider.Encoded>,
  server: Omit<PlayHost, "environmentId" | "serverConfig"> = {},
) =>
  composerApp({
    url: "/threads/thread-1",
    primary: {
      ...server,
      serverConfig: {
        providers: [replay, provider({ ...CODEX_ENCODED, ...changes })],
      },
    },
  });

/** A new-thread draft's composer, whose draft follows it to whichever machine is picked. */
export const draftComposerProps = (environmentId: EnvironmentId) => ({
  ...threadComposerProps,
  threadId: undefined,
  sendsDirectly: false,
  draftKey: "draft:draft-1",
  environmentId,
});

export const surface = Locator.attr("data-chat-composer-surface", "true");
// A 1×1 PNG, whole enough for the composer to read its size.
export const ONE_PIXEL_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (character) => character.charCodeAt(0),
);
export const pngFile = (name: string) => new File([ONE_PIXEL_PNG], name, { type: "image/png" });

export const option = (label: string) =>
  HtmlLocator.role("button", { name: new RegExp(`^${label}`) });
// A closed toast stays in the DOM, ending, until its exit plays.
export const shownToast = Locator.and(
  Locator.attr("data-slot", "toast"),
  Locator.not(Locator.attr("data-ending-style", "")),
);
export const placePrompt = (seq: number, hiddenCharacters: number, replace?: true) => ({
  seq,
  ask: ComposerAsk.PlacePrompt({ text: "Review the diff", hiddenCharacters, replace }),
});
// The desktop app with its server on this computer, so a chosen file has a path the agent can read.
export const onThisComputer = (paths: Readonly<Record<string, string>>) => ({
  desktop: {
    getPathForFile: (file: File) => paths[file.name] ?? "",
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  },
});
export const SCAN_LOG = { "scan.log": "/Users/me/scan.log" };
export const scanLog = () => new File(["log"], "scan.log", { type: "text/plain" });
export const withoutUploads = { capabilities: { repositoryIdentity: true } };
/** The orchestration commands the composer dispatched, by type, in order. */
export const commandTypes = Effect.map(PlayServers, (servers) =>
  servers.primary.commands.log.map((command) => command.type),
);

// Context copied from a message on the laptop: a picture and a terminal excerpt, with their chips.
export const COPIED_SHOT = {
  version: 1 as const,
  kind: "image" as const,
  contextId: ComposerContextId.make("image_att-1"),
  label: "shot.png",
  attachmentId: "att-1",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: ONE_PIXEL_PNG.length,
};
export const pastedFrom = (
  draft: string,
  records: ReadonlyArray<ImageContextRecord | FileContextRecord | TerminalContextRecord>,
  source: EnvironmentId = LAPTOP,
): PromptEditorEvent => ({
  _tag: "PastedContext",
  text: records.map((record) => formatComposerContextReference(record)).join(" and "),
  context: { version: 1, source: { environmentId: source }, records },
  selection: { start: draft.length, end: draft.length },
});
export const laptopHolding = (held: NonNullable<AttachmentsOptions["held"]>) =>
  composerApp({
    url: "/threads/thread-1",
    saved: [{ environmentId: LAPTOP, label: "Laptop", attachments: { held } }],
  });

export const longPaste = (): PromptEditorEvent => ({
  _tag: "PastedLongText",
  text: "x".repeat(40_000),
  selection: { start: 0, end: 0 },
});

export const recordRawAudio = Effect.flatMap(SettingsCoreApi.SettingsCoreApi, (core) =>
  core.updateDevicePreferences({ voiceRawAudio: true }),
);

/** The thread's held and queued rows, as its timeline shows them, by text and whether held. */
export const queuedRows = Effect.map(AtomRegistry.AtomRegistry, (registry) =>
  registry
    .get(
      PendingQueuedSends.family(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      ),
    )
    .map((row) => ({ text: row.text, held: row.held === true })),
);

export const BUILD_FAILURE = terminalContextRecord({
  id: "selection-1",
  terminalId: "default",
  terminalLabel: "Terminal 1",
  lineStart: 3,
  lineEnd: 4,
  text: "npm ERR! missing script: lint",
});
