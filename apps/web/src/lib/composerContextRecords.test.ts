import {
  type ComposerContextId,
  EnvironmentId,
  MessageId,
  OrchestrationMessageContext,
  ThreadId,
  TurnItemId,
  type PreviewAnnotationPayload,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";

import {
  formatInlineContextReference,
  removeInlineContextReference,
} from "./composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import {
  asKnownContextRecord,
  buildMessageContext,
  composerContextImportLookupIds,
  isSameComposerContextPayload,
  previewAnnotationContextRecord,
  previewAnnotationFromRecord,
  pullRequestContextKindLabel,
  resolveUserMessageContext,
  responseContextRecord,
  reviewCommentContextLabel,
  selectedMessageContextFragment,
  reviewCommentContextRecord,
  terminalContextRecord,
  terminalContextReference,
  terminalContextDraftFromRecord,
  uploadedAttachmentContextRecord,
} from "./composerContextRecords";

const decodeMessageContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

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

  it("shortens a long annotation comment label without splitting an emoji or leaving a space", () => {
    const record = previewAnnotationContextRecord({
      ...annotation,
      comment: `${"a".repeat(46)}😀 and make the button bigger`,
    });
    expect(record.label).toBe(`${"a".repeat(46)}…`);
    const betweenWords = previewAnnotationContextRecord({
      ...annotation,
      comment: `${"a".repeat(46)} make the button bigger`,
    });
    expect(betweenWords.label).toBe(`${"a".repeat(46)}…`);
  });

  it("shortens a long reply label without splitting an emoji", () => {
    const text = `${"a".repeat(63)}😀 trailing`;
    const record = responseContextRecord({
      citation: {
        version: 1,
        environmentId: EnvironmentId.make("environment-1"),
        threadId: ThreadId.make("thread-1"),
        messageId: MessageId.make("message-1"),
        text,
        start: 0,
        end: text.length,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("item-1"),
      subagents: [],
    });
    expect(record.label).toBe("a".repeat(63));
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

  it("clamps an oversized annotation comment so the record still decodes", () => {
    const record = previewAnnotationContextRecord({ ...annotation, comment: "c".repeat(8_001) });
    expect(record.comment.endsWith("… truncated …")).toBe(true);
    expect(decodeMessageContext({ version: 1, records: [record] }).records).toEqual([record]);
  });

  it("keeps an annotation and its target from a page with a long URL", () => {
    const pageUrl = `http://localhost:3000/?state=${"x".repeat(2_100)}`;
    const record = previewAnnotationContextRecord({
      ...annotation,
      pageUrl,
      elements: annotation.elements.map((target) => ({
        ...target,
        element: { ...target.element, pageUrl },
      })),
    });
    const [decoded] = decodeMessageContext({ version: 1, records: [record] }).records;
    expect(decoded).toEqual(record);
    expect(record.elementIds).toEqual(["el_1"]);
    expect(record.pageUrl).toBe(`${pageUrl.slice(0, 2_047)}…`);
  });

  it("keeps an annotation and its target from a page with a long title", () => {
    const pageTitle = "x".repeat(2_100);
    const record = previewAnnotationContextRecord({
      ...annotation,
      pageTitle,
      elements: annotation.elements.map((target) => ({
        ...target,
        element: { ...target.element, pageTitle },
      })),
    });
    const [decoded] = decodeMessageContext({ version: 1, records: [record] }).records;
    expect(decoded).toEqual(record);
    expect(record.pageTitle).toBe(`${pageTitle.slice(0, 2_047)}…`);
    expect(record.elements?.[0]?.pageTitle).toBe(`${pageTitle.slice(0, 2_047)}…`);
  });

  const deepSelector = `body > ${"div:nth-child(1) > ".repeat(120)}button:nth-child(1)`;
  const longTagName = `custom-${"x".repeat(260)}`;
  const longFileName = `http://localhost:3000/?state=${"f".repeat(2_100)}`;
  const longFunctionName = "fn".repeat(1_050);
  const baseSource = {
    functionName: "SubmitButton",
    fileName: "/repo/src/Button.tsx",
    lineNumber: 12,
    columnNumber: 5,
  };

  it.each([
    {
      name: "deep selector (2306 chars)",
      element: { selector: deepSelector },
      styleSelector: deepSelector,
      expected: { selector: `${deepSelector.slice(0, 2_047)}…` },
    },
    {
      name: "long tagName (267 chars)",
      element: { tagName: longTagName },
      expected: { tagName: `${longTagName.slice(0, 254)}…` },
    },
    {
      name: "long componentName with straddling emoji",
      element: { componentName: `${"c".repeat(2_046)}🚀tail` },
      expected: { componentName: `${"c".repeat(2_046)}…` },
    },
    {
      name: "long source.fileName (2129 chars)",
      element: { source: { ...baseSource, fileName: longFileName } },
      expected: { source: { ...baseSource, fileName: `${longFileName.slice(0, 2_047)}…` } },
    },
    {
      name: "long source.functionName (2100 chars)",
      element: { source: { ...baseSource, functionName: longFunctionName } },
      expected: { source: { ...baseSource, functionName: `${longFunctionName.slice(0, 2_047)}…` } },
    },
    {
      name: "negative source.lineNumber (-1)",
      element: { source: { ...baseSource, lineNumber: -1 } },
      expected: { source: { ...baseSource, lineNumber: null } },
    },
    {
      name: "fractional source.columnNumber (1.5)",
      element: { source: { ...baseSource, columnNumber: 1.5 } },
      expected: { source: { ...baseSource, columnNumber: null } },
    },
    {
      name: "unsafe integer source.lineNumber",
      element: { source: { ...baseSource, lineNumber: Number.MAX_SAFE_INTEGER + 1 } },
      expected: { source: { ...baseSource, lineNumber: null } },
    },
  ])("keeps an annotation with $name", ({ element, styleSelector, expected }) => {
    const record = previewAnnotationContextRecord({
      ...annotation,
      elements: annotation.elements.map((target) => ({
        ...target,
        element: { ...target.element, ...element },
      })),
      styleChanges:
        styleSelector === undefined
          ? annotation.styleChanges
          : annotation.styleChanges.map((change) => ({ ...change, selector: styleSelector })),
    });
    expect(decodeMessageContext({ version: 1, records: [record] }).records).toEqual([record]);
    expect(record.elements?.[0]).toMatchObject(expected);
    if (styleSelector !== undefined) {
      expect(deepSelector).toHaveLength(2306);
      expect(record.styleChangeDetails?.[0]?.selector).toBe(`${styleSelector.slice(0, 2_047)}…`);
    }
  });

  it("removes an expired terminal chip by its kind-scoped id, not the producer id", () => {
    const context = {
      id: "term-1",
      threadId: ThreadId.make("t"),
      createdAt: "2026-01-01T00:00:00.000Z",
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 3,
      lineEnd: 4,
      text: "boom",
    };
    const reference = terminalContextReference(context);
    expect(reference.contextId).toBe("terminal_term-1");

    const prompt = `prose ${formatInlineContextReference(reference)} tail`;
    expect(removeInlineContextReference(prompt, context.id).prompt).toBe(prompt);
    expect(removeInlineContextReference(prompt, reference.contextId).prompt).toBe("prose tail");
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

  it("finds the destination collision for different legacy terminal messages", () => {
    const legacy = (text: string) =>
      asKnownContextRecord(
        upgradeLegacyContextMessage(
          `Inspect this\n\n<terminal_context>\n- Terminal 1 line 1:\n  1 | ${text}\n</terminal_context>`,
        ).records[0],
      )!;
    const first = legacy("A");
    const second = legacy("B");
    if (first.kind !== "terminal" || second.kind !== "terminal") {
      throw new Error("Expected legacy terminal records");
    }
    const destinationId = terminalContextReference(
      terminalContextDraftFromRecord(first, ThreadId.make("t")),
    ).contextId;

    expect(destinationId).toBe("terminal_legacy_terminal_1");
    expect(composerContextImportLookupIds(second)[0]).toBe(destinationId);
    expect(isSameComposerContextPayload(first, second)).toBe(false);
  });

  it("treats an imported legacy id and its canonical reconstruction as the same excerpt", () => {
    const draft = {
      id: "term-1",
      threadId: ThreadId.make("t"),
      createdAt: "2026-01-01T00:00:00.000Z",
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 2,
      text: "A",
    };
    const canonical = terminalContextRecord(draft);
    const imported = { ...canonical, contextId: "legacy_terminal_1" as ComposerContextId };

    expect(isSameComposerContextPayload(canonical, imported)).toBe(true);
    expect(isSameComposerContextPayload(canonical, { ...canonical, text: "B" })).toBe(false);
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

describe("pullRequestContextKindLabel", () => {
  const comment = (url: string, isDraft: boolean) => ({
    id: "pull-request-context:7",
    sectionId: "pull-request:7",
    sectionTitle: "PR #7",
    filePath: "PR #7",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "Title",
    text: "",
    diff: "",
    pullRequest: {
      number: 7,
      title: "Title",
      url,
      headBranch: "feature",
      baseBranch: "main",
      state: "open" as const,
      isDraft,
    },
  });

  it("names the change request the way its host does", () => {
    expect(pullRequestContextKindLabel(comment("https://github.com/acme/app/pull/7", false))).toBe(
      "Open pull request",
    );
    expect(
      pullRequestContextKindLabel(comment("https://gitlab.com/acme/app/-/merge_requests/7", true)),
    ).toBe("Draft merge request");
  });
});

describe("reviewCommentContextLabel", () => {
  const selection = (sectionId: string) => ({
    id: "selection",
    sectionId,
    sectionTitle: "Review",
    filePath: "apps/web/src/page.tsx",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "+12 to +18",
    text: "",
    diff: "",
  });

  it("names the pull request a selection came from", () => {
    expect(reviewCommentContextLabel(selection("pull-request:42"))).toBe("#42 page.tsx L12 to L18");
    expect(reviewCommentContextLabel(selection("turn-diff"))).toBe("page.tsx L12 to L18");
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

  it("keeps a selected preview annotation's screenshot without pulling in unselected images", () => {
    const unselected = { ...annotation, id: "ann_2" };
    const image = (id: string, attachmentId: string) => ({
      attachment: {
        type: "image" as const,
        id,
        name: `${id}.png`,
        mimeType: "image/png",
        sizeBytes: 1,
        file: null,
        previewUrl: `blob:${id}`,
      },
      attachmentId,
    });
    const context = buildMessageContext({
      terminalContexts: [],
      reviewComments: [],
      previewAnnotations: [annotation, unselected],
      attachments: [
        image(annotation.id, "uploaded-shot"),
        image(unselected.id, "uploaded-unselected-shot"),
        image("standalone", "uploaded-standalone"),
      ],
    })!;
    const selected = context.records.find((record) => {
      const known = asKnownContextRecord(record);
      return known?.kind === "preview-annotation" && known.annotationId === annotation.id;
    })!;
    const screenshot = context.records.find((record) => {
      const known = asKnownContextRecord(record);
      return known?.kind === "image" && known.attachmentId === "uploaded-shot";
    })!;
    const fragment = selectedMessageContextFragment({
      ...input,
      records: context.records,
      markdown: `Check ${formatInlineContextReference(selected)}`,
    });

    expect(
      decodeComposerContextFragment(fragment ?? "")?.records.map((record) => record.contextId),
    ).toEqual([selected.contextId, screenshot.contextId]);
  });
});
