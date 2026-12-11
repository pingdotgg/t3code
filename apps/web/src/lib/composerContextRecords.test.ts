import {
  EnvironmentId,
  MessageId,
  OrchestrationMessageContext,
  SlackChannelId,
  SlackContextRecord,
  SlackTs,
  ThreadId,
  type PreviewAnnotationPayload,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMessageContext,
<<<<<<< HEAD
  composerContextImportLookupIds,
  environmentContextRecord,
  isSameComposerContextPayload,
||||||| 163c174803
  composerContextImportLookupIds,
  isSameComposerContextPayload,
=======
>>>>>>> 48308f146c
  previewAnnotationContextRecord,
  previewAnnotationFromRecord,
  previewAnnotationTargetText,
  resolveUserMessageContext,
  selectedMessageContextFragment,
  slackContextRecord,
  slackContextReference,
  reviewCommentContextRecord,
  terminalContextRecord,
  uploadedAttachmentContextRecord,
} from "./composerContextRecords";
import { m } from "~/i18n/messages";

const decodeMessageContext = Schema.decodeUnknownSync(OrchestrationMessageContext);
const isSlackContextRecord = Schema.is(SlackContextRecord);

const annotation: PreviewAnnotationPayload = {
  id: "ann_1",
  pageUrl: "http://localhost:3000/checkout",
  pageTitle: "Checkout",
  comment: "  Make this   bigger ",
  elements: [
    {
      id: "el_1",
      rect: { x: 0, y: 0, width: 10, height: 10 },
      element: {
        pageUrl: "http://localhost:3000/checkout",
        pageTitle: "Checkout",
        tagName: "BUTTON",
        selector: "#pay",
        htmlPreview: '<button id="pay">Pay</button>',
        componentName: "Button",
        source: null,
        stack: [],
        styles: "color: red;",
        pickedAt: "2026-01-01T00:00:00.000Z",
      },
    },
  ],
  regions: [],
  strokes: [],
  styleChanges: [
    { targetId: "el_1", selector: "#pay", property: "font-size", previousValue: "", value: "20px" },
  ],
  screenshot: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("composerContextRecords", () => {
  it.each([
    { label: " [#deploys]\n thread ", expected: "#deploys thread" },
    { label: "\n[]", expected: "slack" },
    { label: "x".repeat(200), expected: "x".repeat(200) },
    { label: "x".repeat(201), expected: "x".repeat(200) },
  ])("sanitizes a Slack label to $expected", ({ label, expected }) => {
    expect(
      slackContextRecord({
        ref: { channelId: SlackChannelId.make("C0000000001") },
        label,
        permalink: null,
      }).label,
    ).toBe(expected);
  });

  it.each([
    { name: "a non-https scheme", permalink: "http://example.slack.com/archives/C0000000001/p1" },
    { name: "whitespace", permalink: "https://example.slack.com/archives/C0000000001/p1 x" },
    { name: "angle brackets", permalink: "https://example.slack.com/a<b>" },
    { name: "a double quote", permalink: 'https://example.slack.com/a"b' },
    { name: "a single quote", permalink: "https://example.slack.com/a'b" },
    { name: "a backtick", permalink: "https://example.slack.com/a`b" },
    { name: "a control character", permalink: "https://example.slack.com/a\u0007b" },
    {
      name: "more than 2048 characters",
      permalink: `https://example.slack.com/${"a".repeat(2_048)}`,
    },
  ])("omits a Slack permalink with $name", ({ permalink }) => {
    const record = slackContextRecord({
      ref: { channelId: SlackChannelId.make("C0000000001") },
      label: "#deploys",
      permalink,
    });
    expect(record).not.toHaveProperty("permalink");
    expect(isSlackContextRecord(record)).toBe(true);
  });

  it("uses the channel and optional thread timestamp for Slack identity", () => {
    const channelId = SlackChannelId.make("C0000000001");
    const threadTs = SlackTs.make("1764400000.123456");
    const permalink = "https://example.slack.com/archives/C0000000001/p1764400000123456";
    const channel = slackContextRecord({ ref: { channelId }, label: "#deploys", permalink: null });
    const thread = slackContextRecord({
      ref: { channelId, threadTs },
      label: "#deploys · thread",
      permalink,
    });
    const sameThread = slackContextRecord({
      ref: { channelId, threadTs },
      label: "Renamed",
      permalink: null,
    });
    const otherThread = slackContextRecord({
      ref: { channelId, threadTs: SlackTs.make("1764400000.123457") },
      label: "#deploys · thread",
      permalink,
    });
    expect(channel).toStrictEqual({
      version: 1,
      kind: "slack",
      contextId: "slack_C0000000001",
      label: "#deploys",
      channelId: "C0000000001",
    });
    expect(thread).toStrictEqual({
      version: 1,
      kind: "slack",
      contextId: expect.stringMatching(/^slack_C0000000001-1764400000-123456-[a-f0-9]{16}$/),
      label: "#deploys · thread",
      channelId: "C0000000001",
      threadTs: "1764400000.123456",
      permalink,
    });
    expect(sameThread.contextId).toBe(thread.contextId);
    expect(otherThread.contextId).not.toBe(thread.contextId);
    expect(slackContextReference(channel)).toEqual({
      kind: "slack",
      contextId: "slack_C0000000001",
      label: "#deploys",
    });
  });

  it.each(["", "javascript:void(0)", "http://example.slack.com"])(
    "omits a Slack permalink without the HTTPS prefix: %s",
    (permalink) => {
      expect(
        slackContextRecord({
          ref: { channelId: SlackChannelId.make("C0000000001") },
          label: "#deploys",
          permalink,
        }),
      ).not.toHaveProperty("permalink");
    },
  );

  it("puts the Slack identity after machine records in the message context", () => {
    const environment = environmentContextRecord(EnvironmentId.make("env"), "Build box");
    const slack = slackContextRecord({
      ref: { channelId: SlackChannelId.make("C0000000001") },
      label: "#deploys",
      permalink: null,
    });
    expect(
      buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: [],
        environmentContexts: [environment],
        slackContexts: [slack],
      }),
    ).toEqual({
      version: 1,
      records: [
        environment,
        {
          version: 1,
          kind: "slack",
          contextId: "slack_C0000000001",
          label: "#deploys",
          channelId: "C0000000001",
        },
      ],
    });
  });

  it("copies only ready or persisted server-side attachment IDs", () => {
    const environmentId = EnvironmentId.make("env");
    const image = {
      type: "image" as const,
      id: "local-image",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1,
      file: new File(["x"], "shot.png"),
      previewUrl: "blob:shot",
    };
    expect(uploadedAttachmentContextRecord(image, undefined)).toBeNull();
    expect(
      uploadedAttachmentContextRecord(image, { status: "uploading", environmentId, progress: 0.5 }),
    ).toBeNull();
    expect(
      uploadedAttachmentContextRecord(image, {
        status: "failed",
        environmentId,
        reason: "offline",
        attachmentId: "unfinished",
      }),
    ).toBeNull();
    expect(
      uploadedAttachmentContextRecord(image, {
        status: "ready",
        environmentId,
        attachmentId: "uploaded-image",
      }),
    ).toMatchObject({ attachmentId: "uploaded-image", contextId: "image_local-image" });
    const file = {
      type: "file" as const,
      id: "local-file",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      file: null,
    };
    expect(uploadedAttachmentContextRecord(file, undefined)).toBeNull();
    expect(
      uploadedAttachmentContextRecord(
        { ...file, uploadedAttachmentId: "persisted-file", uploadEnvironmentId: environmentId },
        undefined,
      ),
    ).toMatchObject({ attachmentId: "persisted-file", contextId: "file_local-file" });
  });
<<<<<<< HEAD
  it("does not bind an annotation screenshot to a same-ID file", () => {
    const context = buildMessageContext({
      terminalContexts: [],
      reviewComments: [],
      previewAnnotations: [annotation],
      attachments: [
        {
          attachment: {
            type: "file",
            id: annotation.id,
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 1,
            file: null,
          },
          attachmentId: "uploaded-file",
        },
      ],
    })!;
    expect(context.records.map((record) => record.kind)).toEqual(["preview-annotation", "file"]);
    expect(context.records[0]).not.toHaveProperty("screenshotContextId");
  });
  it("sends a note's record with the other records and its files after the draft's own", () => {
    const note = {
      version: 1 as const,
      kind: "note",
      contextId: "note_abc" as ComposerContextId,
      label: "Flaky login",
      payload: { title: "Flaky login", text: "body" },
    };
    const noteImage = {
      version: 1 as const,
      kind: "image" as const,
      contextId: "image_note-shot" as ComposerContextId,
      label: "shot.png",
      attachmentId: "pending-shot",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1,
    };
    const context = buildMessageContext({
      terminalContexts: [],
      reviewComments: [],
      previewAnnotations: [],
      notes: [{ note, files: [noteImage] }],
      attachments: [
        {
          attachment: {
            type: "file",
            id: "draft-file",
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 1,
            file: null,
          },
          attachmentId: "uploaded-file",
        },
      ],
    })!;
    expect(context.records.map(({ contextId }) => contextId)).toEqual([
      "note_abc",
      "file_draft-file",
      "image_note-shot",
    ]);
    expect(decodeMessageContext(context).records[0]).toEqual(note);
  });
  it.each(["x", "terminal_x"])(
    "preserves canonical terminal IDs across repeated imports: %s",
    (id) => {
      const threadId = ThreadId.make("t1");
      const record = terminalContextRecord({
        id,
        threadId,
        terminalId: "default",
        terminalLabel: "Terminal",
        lineStart: 1,
        lineEnd: 1,
        text: "output",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const restored = terminalContextRecord(terminalContextDraftFromRecord(record, threadId));
      expect(restored).toEqual(record);
      expect(terminalContextRecord(terminalContextDraftFromRecord(restored, threadId))).toEqual(
        record,
      );
    },
  );
||||||| 163c174803
  it("does not bind an annotation screenshot to a same-ID file", () => {
    const context = buildMessageContext({
      terminalContexts: [],
      reviewComments: [],
      previewAnnotations: [annotation],
      attachments: [
        {
          attachment: {
            type: "file",
            id: annotation.id,
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 1,
            file: null,
          },
          attachmentId: "uploaded-file",
        },
      ],
    })!;
    expect(context.records.map((record) => record.kind)).toEqual(["preview-annotation", "file"]);
    expect(context.records[0]).not.toHaveProperty("screenshotContextId");
  });
  it.each(["x", "terminal_x"])(
    "preserves canonical terminal IDs across repeated imports: %s",
    (id) => {
      const threadId = ThreadId.make("t1");
      const record = terminalContextRecord({
        id,
        threadId,
        terminalId: "default",
        terminalLabel: "Terminal",
        lineStart: 1,
        lineEnd: 1,
        text: "output",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const restored = terminalContextRecord(terminalContextDraftFromRecord(record, threadId));
      expect(restored).toEqual(record);
      expect(terminalContextRecord(terminalContextDraftFromRecord(restored, threadId))).toEqual(
        record,
      );
    },
  );
=======
>>>>>>> 48308f146c
  it("scopes colliding producer ids and links the annotation to its screenshot record", () => {
    const id = "same.id:1";
    const context = buildMessageContext({
      terminalContexts: [
        {
          id,
          threadId: ThreadId.make("t1"),
          terminalId: "default",
          terminalLabel: "Terminal",
          lineStart: 1,
          lineEnd: 1,
          text: "output",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      reviewComments: [
        {
          id,
          sectionId: "s",
          sectionTitle: "Review",
          filePath: "file.ts",
          startIndex: 0,
          endIndex: 0,
          rangeLabel: "L1",
          text: "Review",
          diff: "",
        },
      ],
      previewAnnotations: [{ ...annotation, id }],
      attachments: [
        {
          attachment: {
            type: "image",
            id,
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 1,
            file: new File(["x"], "shot.png"),
            previewUrl: "blob:shot",
          },
          attachmentId: "uploaded-image",
        },
        {
          attachment: {
            type: "file",
            id,
            name: "file.txt",
            mimeType: "text/plain",
            sizeBytes: 1,
            file: null,
          },
          attachmentId: "uploaded-file",
        },
      ],
    })!;
    expect(decodeMessageContext(context).records).toHaveLength(5);
    const preview = context.records.find((record) => record.kind === "preview-annotation");
    const image = context.records.find((record) => record.kind === "image");
    expect(preview).toMatchObject({ screenshotContextId: image!.contextId });
    expect(image).toMatchObject({ attachmentId: "uploaded-image" });
  });

  it("restores multiple edits on one target without parsing display strings", () => {
    const styleChanges = [
      ...annotation.styleChanges,
      {
        targetId: "el_1",
        selector: "#pay",
        property: "content",
        previousValue: "a → b",
        value: "first\nsecond → third",
      },
    ];
    const restored = previewAnnotationFromRecord(
      previewAnnotationContextRecord({ ...annotation, styleChanges }),
    );
    expect(restored.styleChanges).toEqual(styleChanges);
    expect(restored.elements[0]?.id).toBe("el_1");
  });

  it.each([
    ["a joined emoji", "\u{1F469}\u200D\u{1F4BB}"],
    ["combining marks", "e\u0301\u0302"],
  ])("drops %s that would cross the annotation label limit whole", (_name, cluster) => {
    const prefix = "a".repeat(45);
    const record = previewAnnotationContextRecord({
      ...annotation,
      comment: `${prefix}${cluster} and make the button bigger`,
    });
    expect(record.label).toBe(`${prefix}…`);
  });

  it("keeps an annotation whose element metadata exceeds the contract limits", () => {
    const longSelector = `body > ${"div:nth-child(1) > ".repeat(120)}button`;
    const longTagName = `custom-${"x".repeat(260)}`;
    const longFileName = `/repo/${"f".repeat(2_100)}.tsx`;
    const longStyleValue = "8px ".repeat(2_100);
    const record = previewAnnotationContextRecord({
      ...annotation,
      elements: annotation.elements.map((target) => ({
        ...target,
        element: {
          ...target.element,
          tagName: longTagName,
          selector: longSelector,
          componentName: longSelector,
          source: {
            functionName: "Button",
            fileName: longFileName,
            lineNumber: -1,
            columnNumber: 1.5,
          },
        },
      })),
      styleChanges: annotation.styleChanges.map((change) => ({
        ...change,
        selector: longSelector,
        previousValue: longStyleValue,
        value: longStyleValue,
      })),
    });

    expect(decodeMessageContext({ version: 1, records: [record] }).records).toEqual([record]);
    expect(record.elements?.[0]).toMatchObject({
      tagName: `${longTagName.slice(0, 254)}…`,
      selector: `${longSelector.slice(0, 2_047)}…`,
      componentName: `${longSelector.slice(0, 2_047)}…`,
      source: {
        functionName: "Button",
        fileName: `${longFileName.slice(0, 2_047)}…`,
        lineNumber: null,
        columnNumber: null,
      },
    });
    expect(record.styleChangeDetails?.[0]?.selector).toBe(`${longSelector.slice(0, 2_047)}…`);
    const clampedStyleValue = `${longStyleValue.slice(0, 7_999)}…`;
    expect(record.styleChangeDetails?.[0]).toMatchObject({
      previousValue: clampedStyleValue,
      value: clampedStyleValue,
    });
    expect(record.styleChanges[0]).toBe(`font-size: ${longStyleValue.slice(0, 2_036)}…`);
  });

  it("keeps an annotation with more selected elements and style changes than a record holds", () => {
    // Each Region drag adds up to 20 elements to the selection, so three drags pass 50.
    const elements = Array.from({ length: 60 }, (_, index) => ({
      ...annotation.elements[0]!,
      id: `el_${index}`,
    }));
    const styleChanges = elements.flatMap((target) =>
      ["font-size", "color", "padding", "margin"].map((property) => ({
        targetId: target.id,
        selector: "#pay",
        property,
        previousValue: "",
        value: "1px",
      })),
    );
    const record = previewAnnotationContextRecord({ ...annotation, elements, styleChanges });

    expect(decodeMessageContext({ version: 1, records: [record] }).records).toEqual([record]);
    expect(record.elementIds).toHaveLength(50);
    expect(record.elementIds?.[49]).toBe("el_49");
  });

  it("clamps oversized review and terminal selections so the records still encode", () => {
    const build = (diffLength: number) =>
      reviewCommentContextRecord({
        id: "rc-big",
        sectionId: "file:a/b.ts",
        sectionTitle: "File comment",
        filePath: "a/b.ts",
        startIndex: 0,
        endIndex: 1,
        rangeLabel: "L1",
        text: "Why?",
        diff: "d".repeat(diffLength),
      });

    const atLimit = build(32_000);
    expect(atLimit.diff).toHaveLength(32_000);
    const overLimit = build(32_001);
    expect(overLimit.diff.length).toBeLessThanOrEqual(32_000);
    expect(overLimit.diff.endsWith("… truncated …")).toBe(true);
    expect(() => decodeMessageContext({ version: 1, records: [atLimit] })).not.toThrow();
    expect(() => decodeMessageContext({ version: 1, records: [overLimit] })).not.toThrow();

    const terminal = terminalContextRecord({
      id: "term-big",
      threadId: ThreadId.make("t"),
      createdAt: "2026-01-01T00:00:00.000Z",
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 2_000,
      text: `${"t".repeat(63_985)}${"😀".repeat(8)}`,
    });
    expect(terminal.text).toBe(`${"t".repeat(63_985)}\n… truncated …`);
    expect(decodeMessageContext({ version: 1, records: [terminal] }).records).toMatchObject([
      { kind: "terminal", text: terminal.text },
    ]);
  });

  it("keeps marked regions and drawings that older messages list only in their summary", () => {
    const targetText = (targetSummary: string) => previewAnnotationTargetText({ targetSummary }, m);
    expect(targetText("1 selected element, 2 marked regions, 3 drawings.")).toBe(
      "1 selected element, 2 marked regions, 3 drawings",
    );
    expect(targetText("1 marked region, 1 drawing.")).toBe("1 marked region, 1 drawing");
  });

  it("resolves structured context directly and upgrades legacy text otherwise", () => {
    const structured = resolveUserMessageContext({
      text: "hi [b.ts L4](t3-context://v1/review-comment/rc-1)",
      context: {
        version: 1,
        records: [
          reviewCommentContextRecord({
            id: "rc-1",
            sectionId: "s",
            sectionTitle: "t",
            filePath: "a/b.ts",
            startIndex: 3,
            endIndex: 3,
            rangeLabel: "L4",
            text: "",
            diff: "",
          }),
        ],
      },
    });
    expect(structured.recordsById.get("review-comment_rc-1")?.kind).toBe("review-comment");
    const legacy = resolveUserMessageContext({
      text: "hi\n\n<terminal_context>\n- T line 1:\n  1 | x\n</terminal_context>",
    });
    expect(legacy.text).toBe("hi\n\n[T line 1](t3-context://v1/terminal/legacy_terminal_1)");
    expect(legacy.recordsById.get("legacy_terminal_1")?.kind).toBe("terminal");
  });
});

describe("producer ids that do not fit the grammar", () => {
  it("folds review comment ids and keeps the raw id in the draft shape", () => {
    const record = reviewCommentContextRecord({
      id: "pull-request-finding:42",
      sectionId: "s",
      sectionTitle: "t",
      filePath: "a/b.ts",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "L1",
      text: "",
      diff: "",
    });
    expect(record.contextId).toMatch(/^review-comment_pull-request-finding-42-[0-9a-f]{16}$/);
    expect(
      resolveUserMessageContext({
        text: `[b.ts L1](t3-context://v1/review-comment/${record.contextId})`,
        context: { version: 1, records: [record] },
      }).recordsById.has(record.contextId),
    ).toBe(true);
  });
});

describe("selectedMessageContextFragment", () => {
  const terminal = terminalContextRecord({
    id: "term-1",
    threadId: ThreadId.make("t"),
    createdAt: "2026-01-01T00:00:00.000Z",
    terminalId: "default",
    terminalLabel: "Terminal 1",
    lineStart: 1,
    lineEnd: 1,
    text: "A",
  });
  const review = reviewCommentContextRecord({
    id: "rc-1",
    sectionId: "s",
    sectionTitle: "t",
    filePath: "a/b.ts",
    startIndex: 3,
    endIndex: 3,
    rangeLabel: "L4",
    text: "",
    diff: "",
  });
  const input = {
    records: [terminal, review],
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make("t"),
    messageId: MessageId.make("msg-1"),
  };

  it("carries only records for chips inside the selection", () => {
    const fragment = selectedMessageContextFragment({
      ...input,
      markdown: `see [b.ts L4](t3-context://v1/review-comment/${review.contextId})`,
    });

    expect(fragment).toContain(review.contextId);
    expect(fragment).not.toContain(terminal.contextId);
  });
});
