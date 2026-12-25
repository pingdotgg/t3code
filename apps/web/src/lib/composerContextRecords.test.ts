import {
  type ComposerContextId,
  OrchestrationMessageContext,
  type PreviewAnnotationContextRecord,
} from "@t2code/contracts/composerContext";
import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t2code/contracts/baseSchemas";
import type { PreviewAnnotationPayload } from "@t2code/contracts/ipc";
import * as Schema from "effect/Schema";
import { upgradeLegacyContextMessage } from "@t2code/shared/composerContextLegacy";

import {
  formatInlineContextReference,
  removeInlineContextReference,
} from "@t2code/client-runtime/composer-editor/inline-context-references";
import { describe, expect, it } from "vite-plus/test";

import {
  asKnownContextRecord,
  buildMessageContext,
  composerContextImportLookupIds,
  isPullRequestSummaryContext,
  isSameComposerContextPayload,
  previewAnnotationContextLabel,
  previewAnnotationContextRecord,
  previewAnnotationFromRecord,
  previewAnnotationTargetText,
  pullRequestContextDisplayState,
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
import { mSource } from "gt-react";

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
  it("keeps marked regions and drawings that older messages list only in their summary", () => {
    const targetText = (targetSummary: string) =>
      previewAnnotationTargetText({ targetSummary }, mSource);
    expect(targetText("1 selected element, 2 marked regions, 3 drawings.")).toBe(
      "1 selected element, 2 marked regions, 3 drawings",
    );
    expect(targetText("1 marked region, 1 drawing.")).toBe("1 marked region, 1 drawing");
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
  it.each([
    ["+181", "a.ts L181"],
    ["+181 to +183", "a.ts L181 to L183"],
    ["-63", "a.ts L63 (before)"],
    ["L4", "a.ts L4"],
  ])("presents review range %s consistently as %s", (rangeLabel, expected) => {
    expect(
      reviewCommentContextLabel({
        id: "review-1",
        sectionId: "file:src/a.ts",
        sectionTitle: "File comment",
        filePath: "src/a.ts",
        startIndex: 0,
        endIndex: 0,
        rangeLabel,
        text: "",
        diff: "",
      }),
    ).toBe(expected);
  });

  it("distinguishes a PR summary from a comment on its diff", () => {
    const summary = {
      id: "review-1",
      sectionId: "pull-request:42",
      sectionTitle: "PR #42",
      filePath: "PR #42",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "Improve context chips",
      text: "Pull request details",
      diff: "",
      pullRequest: {
        number: 42,
        title: "Improve context chips",
        url: "https://github.com/ashutoshpw/t2code/pull/42",
        headBranch: "feat/context-chips",
        baseBranch: "main",
        state: "open" as const,
        isDraft: false,
      },
    };

    expect(isPullRequestSummaryContext(summary)).toBe(true);
    expect(reviewCommentContextLabel(summary)).toBe("#42");
    expect(pullRequestContextDisplayState(summary)).toBe("open");
    expect(pullRequestContextKindLabel(summary)).toBe("Open pull request");
    expect(
      pullRequestContextDisplayState({
        ...summary,
        pullRequest: { ...summary.pullRequest, isDraft: true },
      }),
    ).toBe("draft");
    expect(
      isPullRequestSummaryContext({
        ...summary,
        pullRequest: undefined,
        filePath: "src/a.ts",
        rangeLabel: "+12",
        diff: "+const answer = 42;",
      }),
    ).toBe(false);
  });

  it("builds a preview annotation record with element details and readable style changes", () => {
    expect(previewAnnotationContextLabel(annotation)).toBe("Make this bigger");
    expect(previewAnnotationContextRecord(annotation, { screenshotContextId: "ann_1" })).toEqual({
      version: 1,
      contextId: "preview-annotation_ann_1",
      kind: "preview-annotation",
      label: "Make this bigger",
      annotationId: "ann_1",
      pageUrl: "http://localhost:3000/checkout",
      pageTitle: "Checkout",
      comment: "Make this   bigger",
      targetSummary: "1 selected element",
      styleChanges: ["font-size: (unset) → 20px"],
      styleChangeDetails: annotation.styleChanges,
      elementIds: ["el_1"],
      screenshotContextId: "image_ann_1",
      elements: [
        {
          pageUrl: "http://localhost:3000/checkout",
          pageTitle: "Checkout",
          tagName: "button",
          selector: "#pay",
          htmlPreview: '<button id="pay">Pay</button>',
          componentName: "Button",
          source: null,
          styles: "color: red;",
        },
      ],
    });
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
  it("keeps marked regions and drawings that older messages list only in their summary", () => {
    const targetText = (targetSummary: string) =>
      previewAnnotationTargetText({ targetSummary }, mSource);
    expect(targetText("1 selected element, 2 marked regions, 3 drawings.")).toBe(
      "1 selected element, 2 marked regions, 3 drawings",
    );
    expect(targetText("1 marked region, 1 drawing.")).toBe("1 marked region, 1 drawing");

    const { elements: _e, elementIds: _ids, ...older } = previewAnnotationContextRecord(annotation);
    const pasted = (fields: Partial<PreviewAnnotationContextRecord>) =>
      previewAnnotationContextRecord(previewAnnotationFromRecord({ ...older, ...fields }))
        .targetSummary;
    expect(pasted({ targetSummary: "1 selected element, 2 marked regions, 3 drawings." })).toBe(
      "2 marked regions, 3 drawings",
    );
    expect(
      pasted({ targetSummary: `${"9".repeat(400)} marked regions`, strokeCount: 2 ** 31 }),
    ).toBe("500 marked regions, 500 drawings");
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
      text: "hi [b.ts L4](t2-context://v1/review-comment/rc-1)",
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
    expect(legacy.text).toBe("hi\n\n[T line 1](t2-context://v1/terminal/legacy_terminal_1)");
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
        text: `[b.ts L1](t2-context://v1/review-comment/${record.contextId})`,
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
      markdown: `see [b.ts L4](t2-context://v1/review-comment/${review.contextId})`,
    });

    expect(fragment).toContain(review.contextId);
    expect(fragment).not.toContain(terminal.contextId);
  });
});
