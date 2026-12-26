import { ComposerContextId, type ComposerContextKind } from "@t3tools/contracts/composerContext";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";

import * as Projection from "./Timeline.ts";

// One finished turn (a user message, two commands and the answer) and one queued message.
export const { at } = Projection;
export const threadId = ThreadId.make("thread-1");

export const item = (ordinal: number, fields: Projection.TurnItemFields) =>
  Projection.item(threadId, ordinal, fields);
export const run = (
  id: string,
  ordinal: number,
  status: Parameters<typeof Projection.run>[3],
  userMessageId: string,
  fields?: Parameters<typeof Projection.run>[5],
) => Projection.run(threadId, id, ordinal, status, userMessageId, fields);
export const message = (id: string, runId: string, text: string) =>
  Projection.userMessage(threadId, id, runId, text);

export const projection = Projection.projection(threadId, {
  runs: [run("run-1", 1, "completed", "msg-user"), run("run-2", 2, "queued", "msg-queued")],
  messages: [
    message("msg-user", "run-1", "Add a clamp helper"),
    message("msg-queued", "run-2", "Then write the tests"),
  ],
  checkpointScopes: [Projection.checkpointScope(threadId, "scope-root")],
  checkpoints: [Projection.checkpoint(threadId, "cp-start", "scope-root")],
  visibleTurnItems: [
    item(0, {
      id: "user-1",
      type: "user_message",
      messageId: "msg-user",
      inputIntent: "turn_start",
      text: "Add a clamp helper",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    }),
    item(1, {
      id: "cmd-1",
      type: "command_execution",
      input: "ls src",
      output: "math.ts",
      exitCode: 0,
    }),
    item(2, {
      id: "cmd-2",
      type: "command_execution",
      input: "cat src/math.ts",
      output: "",
      exitCode: 0,
    }),
    item(3, {
      id: "answer-1",
      type: "assistant_message",
      messageId: "msg-answer",
      text: "Added clamp to src/math.ts.",
      streaming: false,
    }),
  ],
  updatedAt: at(12),
});

const image = (id: string, name: string) => ({
  version: 1 as const,
  kind: "image" as const,
  contextId: `image_${id}`,
  label: name,
  attachmentId: id,
  name,
  mimeType: "image/png",
  sizeBytes: 2048,
});
const notes = {
  version: 1 as const,
  kind: "file" as const,
  contextId: "file_notes",
  label: "notes.pdf",
  attachmentId: "notes",
  name: "notes.pdf",
  mimeType: "application/pdf",
  sizeBytes: 1_300_000,
};
const annotation = {
  version: 1 as const,
  kind: "preview-annotation" as const,
  contextId: "preview-annotation_sidebar",
  label: "Sidebar feedback",
  annotationId: "sidebar",
  pageUrl: "https://example.com/",
  pageTitle: "Example",
  comment: "Leave more space by the sidebar",
  targetSummary: "1 marked region",
  styleChanges: [],
  regionCount: 1,
  screenshotContextId: "image_shot",
};
const reference = (record: { kind: ComposerContextKind; contextId: string; label: string }) =>
  formatComposerContextReference({
    ...record,
    contextId: ComposerContextId.make(record.contextId),
  });

/**
 * A sent message with two images, a PDF and a browser annotation whose screenshot is the third
 * image, each referenced inline as the composer writes them.
 */
export const attachmentMessage = (() => {
  const a = image("a", "a.png");
  const b = image("b", "b.png");
  const shot = image("shot", "preview-annotation-sidebar.png");
  return projectWith([
    item(0, {
      id: "user-attachments",
      type: "user_message",
      messageId: "msg-attachments",
      inputIntent: "turn_start",
      text: `Compare ${reference(a)} with ${reference(b)} and ${reference(notes)}\n${reference(annotation)}`,
      attachments: [a, b, shot, notes].map((record) => ({
        type: record.kind,
        id: record.attachmentId,
        name: record.name,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
      })),
      context: { version: 1, records: [a, b, shot, notes, annotation] },
      createdBy: "user",
      creationSource: "web",
    }),
  ]);
})();

/** A JFIF photo referenced as a file, sent with a generic MIME type, so it draws as an image. */
export const jfifFileMessage = (() => {
  const photo = {
    version: 1 as const,
    kind: "file" as const,
    contextId: "file_photo",
    label: "photo.jfif",
    attachmentId: "photo",
    name: "photo.jfif",
    mimeType: "application/octet-stream",
    sizeBytes: 70,
  };
  return projectWith([
    item(0, {
      id: "user-jfif",
      type: "user_message",
      messageId: "msg-jfif",
      inputIntent: "turn_start",
      text: `Look at ${reference(photo)} please`,
      attachments: [
        {
          type: "file",
          id: photo.attachmentId,
          name: photo.name,
          mimeType: photo.mimeType,
          sizeBytes: photo.sizeBytes,
        },
      ],
      context: { version: 1, records: [photo] },
      createdBy: "user",
      creationSource: "web",
    }),
  ]);
})();

/** One video sent without words, which draws at its own shape. */
export const loneVideoMessage = projectWith([
  item(0, {
    id: "user-video",
    type: "user_message",
    messageId: "msg-attachments",
    inputIntent: "turn_start",
    text: "",
    attachments: [
      { type: "file", id: "clip", name: "clip.mp4", mimeType: "video/mp4", sizeBytes: 4096 },
    ],
    createdBy: "user",
    creationSource: "web",
  }),
]);

/** A PDF sent alone, which draws as a file card rather than a chip in the message's markdown. */
export const fileMessage = projectWith([
  item(0, {
    id: "user-file",
    type: "user_message",
    messageId: "msg-file",
    inputIntent: "turn_start",
    text: reference(notes),
    attachments: [
      {
        type: notes.kind,
        id: notes.attachmentId,
        name: notes.name,
        mimeType: notes.mimeType,
        sizeBytes: notes.sizeBytes,
      },
    ],
    context: { version: 1, records: [notes] },
    createdBy: "user",
    creationSource: "web",
  }),
]);

/** Five files sent with words, which sit above the bubble as cards, the last two folded. */
export const filesWithWordsMessage = (() => {
  const files = ["a", "b", "c", "d", "e"].map((id) => ({
    ...notes,
    contextId: `file_${id}`,
    label: `${id}.pdf`,
    attachmentId: id,
    name: `${id}.pdf`,
  }));
  return projectWith([
    item(0, {
      id: "user-files",
      type: "user_message",
      messageId: "msg-files",
      inputIntent: "turn_start",
      text: `Summarize ${reference(files[0]!)} and the rest`,
      attachments: files.map((record) => ({
        type: record.kind,
        id: record.attachmentId,
        name: record.name,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
      })),
      context: { version: 1, records: files },
      createdBy: "user",
      creationSource: "web",
    }),
  ]);
})();

/** A Snap Shot capture sent alone, which shows its app and window over the image. */
export const snapShotMessage = (() => {
  const capture = image("capture", "Finder window.png");
  const source = {
    kind: "snap-shot" as const,
    capturedAt: "2026-11-01T12:00:00.000Z",
    appName: "Finder",
    windowTitle: "Downloads",
    accessibleText: "Downloads folder, 3 items",
  };
  return projectWith([
    item(0, {
      id: "user-snap-shot",
      type: "user_message",
      messageId: "msg-snap-shot",
      inputIntent: "turn_start",
      text: reference(capture),
      attachments: [
        {
          type: "image",
          id: capture.attachmentId,
          name: capture.name,
          mimeType: capture.mimeType,
          sizeBytes: capture.sizeBytes,
          source,
        },
      ],
      context: { version: 1, records: [{ ...capture, source }] },
      createdBy: "user",
      creationSource: "web",
    }),
  ]);
})();

function projectWith(visibleTurnItems: ReadonlyArray<ReturnType<typeof item>>) {
  return {
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-attachments")],
    messages: [message("msg-attachments", "run-1", "")],
    visibleTurnItems,
  };
}

/** The subagent `thread-1` started, whose card opens its thread `SUBAGENT`. */
export const SUBAGENT = ThreadId.make("thread-subagent");
export const subagentMessage = projectWith([
  item(0, {
    id: "user-subagent",
    type: "user_message",
    messageId: "msg-attachments",
    inputIntent: "turn_start",
    text: "Audit the clamp helper",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  }),
  item(1, {
    id: "subagent-1",
    type: "subagent",
    subagentId: "subagent-1",
    origin: "provider_native",
    driver: "codex",
    providerInstanceId: "codex",
    childThreadId: SUBAGENT,
    prompt: "Check clamp's bounds",
    result: "The bounds hold.",
  }),
]);
