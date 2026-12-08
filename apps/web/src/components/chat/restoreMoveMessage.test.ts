import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ChatAttachmentId,
  type ComposerContextRecord,
  EnvironmentId,
  MessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
import {
  attachmentContextRecord,
  previewAnnotationContextId,
  responseContextRecord,
  reviewCommentContextRecord,
  terminalContextRecord,
} from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";
import { restoreMoveMessageToDraft } from "./restoreMoveMessage";

const environmentId = EnvironmentId.make("environment-laptop");
const threadId = ThreadId.make("thread:moving");
const target = scopeThreadRef(environmentId, threadId);
const draft = () => useComposerDraftStore.getState().getComposerDraft(target);

const reply = (messageId: string) =>
  responseContextRecord({
    citation: {
      version: 1,
      environmentId,
      threadId,
      messageId: MessageId.make(messageId),
      text: `Answer ${messageId}.`,
      start: 0,
      end: 5,
      prefix: "",
      suffix: "",
    },
    itemId: TurnItemId.make(`item:${messageId}`),
    subagents: [],
  });

const excerpt = (id: string) => ({
  id,
  threadId,
  createdAt: "2026-12-05T10:00:00.000Z",
  terminalId: "terminal-1",
  terminalLabel: "Terminal 1",
  lineStart: 3,
  lineEnd: 4,
  text: "npm test\nok",
});

/** The message a move carried: its text points at each record by reference. */
const carried = (
  messageId: string,
  text: (ref: (record: ComposerContextRecord) => string) => string,
  records: ReadonlyArray<ComposerContextRecord>,
  attachments: number = 0,
) => ({
  messageId: MessageId.make(messageId),
  text: text(formatInlineContextReference),
  attachments: Array.from({ length: attachments }, (_, index) => ({
    type: "file" as const,
    id: ChatAttachmentId.make(`file-${index}`),
    name: `notes-${index}.txt`,
    mimeType: "text/plain",
    sizeBytes: 5,
  })),
  context: { version: 1 as const, records },
});

describe("restoreMoveMessageToDraft", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  });

  it("puts the text below what the draft holds, once per message", () => {
    useComposerDraftStore.getState().setPrompt(target, "My own draft");
    const message = carried("message-1", () => "Run it there", []);
    expect(restoreMoveMessageToDraft(target, message)).toEqual({ filesLeft: 0, replyLeft: false });
    expect(draft()?.prompt).toBe("My own draft\n\nRun it there");
    expect(restoreMoveMessageToDraft(target, message)).toBeNull();
    expect(draft()?.prompt).toBe("My own draft\n\nRun it there");
  });

  it("keeps a reply the draft already has and says the returned one stays out", () => {
    const own = reply("own");
    const returned = reply("returned");
    useComposerDraftStore.getState().setReplyTo(target, own);
    const message = carried("message-1", (ref) => `${ref(returned)} Do that`, [returned]);
    expect(restoreMoveMessageToDraft(target, message)).toEqual({ filesLeft: 0, replyLeft: true });
    expect(draft()?.replyTo).toEqual(own);
    expect(draft()?.prompt).toBe("Do that");
  });

  it("brings the returned reply back when the draft has none", () => {
    const returned = reply("returned");
    const message = carried("message-1", (ref) => `${ref(returned)} Do that`, [returned]);
    expect(restoreMoveMessageToDraft(target, message)).toEqual({ filesLeft: 0, replyLeft: false });
    expect(draft()?.replyTo).toEqual(returned);
    expect(draft()?.prompt).toBe("Do that");
  });

  it("keeps one terminal excerpt and points the chip at the one the draft holds", () => {
    const store = useComposerDraftStore.getState();
    store.addTerminalContexts(target, [excerpt("held")], { appendReference: false });
    const record = terminalContextRecord(excerpt("carried"));
    const message = carried("message-1", (ref) => `See ${ref(record)}`, [record]);
    restoreMoveMessageToDraft(target, message);
    const kept = draft()?.terminalContexts ?? [];
    expect(kept.map((entry) => entry.id)).toEqual(["held"]);
    expect(collectInlineContextIds(draft()?.prompt ?? "")).toEqual([
      terminalContextRecord(kept[0]!).contextId,
    ]);
  });

  it("brings an element back as a preview annotation chip, and review comments as they were", () => {
    const element = {
      version: 1 as const,
      kind: "element" as const,
      contextId: toKindScopedComposerContextId("element", "button-1"),
      label: "button",
      pageUrl: "http://localhost:5173/",
      pageTitle: "App",
      tagName: "button",
      selector: "#save",
      htmlPreview: "<button>Save</button>",
      componentName: null,
      source: null,
      styles: "",
    } as ComposerContextRecord;
    const comment = reviewCommentContextRecord({
      id: "comment-1",
      sectionId: "section-1",
      sectionTitle: "Changes",
      filePath: "src/app.ts",
      startIndex: 1,
      endIndex: 2,
      rangeLabel: "L1-L2",
      text: "Rename this.",
      diff: "+const a = 1;",
    });
    const message = carried("message-1", (ref) => `Fix ${ref(element)} and ${ref(comment)}`, [
      element,
      comment,
    ]);
    restoreMoveMessageToDraft(target, message);
    const [annotation] = draft()?.previewAnnotations ?? [];
    expect(annotation?.elements[0]?.element.selector).toBe("#save");
    expect(draft()?.reviewComments.map((entry) => entry.id)).toEqual(["comment-1"]);
    const ids = collectInlineContextIds(draft()?.prompt ?? "");
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(previewAnnotationContextId(annotation!.id));
    expect(ids[1]).toBe(comment.contextId);
  });

  it("leaves file and image chips out, and counts the files to attach again", () => {
    const image = attachmentContextRecord({
      attachment: {
        type: "image",
        id: ChatAttachmentId.make("shot"),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 5,
      },
      attachmentId: "shot",
    });
    const file = attachmentContextRecord({
      attachment: {
        type: "file",
        id: ChatAttachmentId.make("notes"),
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
      },
      attachmentId: "notes",
    });
    const message = carried(
      "message-1",
      (ref) => `Look at ${ref(image)} and ${ref(file)} closely`,
      [image, file],
      2,
    );
    expect(restoreMoveMessageToDraft(target, message)).toEqual({ filesLeft: 2, replyLeft: false });
    expect(collectInlineContextIds(draft()?.prompt ?? "")).toEqual([]);
    expect(draft()?.prompt).toContain("Look at");
    expect(draft()?.prompt).toContain("closely");
  });
});
