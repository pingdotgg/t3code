import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  COMPOSER_CONTEXT_KINDS,
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "./composerContext.ts";

const decodeRecord = Schema.decodeUnknownOption(ComposerContextRecord);
const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

const base = { version: 1, contextId: "ctx_1" } as const;

const spacePage = {
  ...base,
  kind: "page",
  label: "Design",
  environmentId: "env-1",
  spaceId: "space-1",
  pageId: "page-1",
  title: "Design",
  snapshot: {
    version: 1,
    includeChildPages: false,
    truncated: false,
    text: "Captured design",
    contentHash: `sha256:${"a".repeat(64)}`,
    sources: [
      {
        environmentId: "env-1",
        spaceId: "space-1",
        pageId: "page-1",
        revision: 7,
        blockIds: ["block-1"],
      },
    ],
  },
} as const;
const spaceBlock = {
  ...spacePage,
  kind: "block",
  blockId: "old-block",
  resolvedBlockId: "block-1",
};

const spaceRecordWithBytes = (size: number, contextId = "ctx_1") => {
  const record = { ...spacePage, contextId, snapshot: { ...spacePage.snapshot, text: "" } };
  const remaining = size - new TextEncoder().encode(JSON.stringify(record)).byteLength;
  record.snapshot.text = "\0".repeat(Math.floor(remaining / 6)) + "x".repeat(remaining % 6);
  return record;
};

const knownRecords: Record<(typeof COMPOSER_CONTEXT_KINDS)[number], Record<string, unknown>> = {
  image: {
    ...base,
    kind: "image",
    label: "checkout-error.png",
    attachmentId: "att_1",
    name: "checkout-error.png",
    mimeType: "image/png",
    sizeBytes: 1234,
  },
  file: {
    ...base,
    kind: "file",
    label: "notes.txt",
    attachmentId: "att_2",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 12,
  },
  terminal: {
    ...base,
    kind: "terminal",
    label: "Terminal 1 lines 509-514",
    terminalId: "term-1",
    terminalLabel: "Terminal 1",
    lineStart: 509,
    lineEnd: 514,
    text: "error: boom\n  at main.ts:1",
  },
  element: {
    ...base,
    kind: "element",
    label: "<Button>",
    pageUrl: "http://localhost:3000/checkout",
    pageTitle: "Checkout",
    tagName: "button",
    selector: "#pay",
    htmlPreview: '<button id="pay">Pay</button>',
    componentName: "Button",
    source: { functionName: "Button", fileName: "Button.tsx", lineNumber: 12, columnNumber: 3 },
    styles: "color: red;",
  },
  "preview-annotation": {
    ...base,
    kind: "preview-annotation",
    label: "Checkout",
    annotationId: "ann_1",
    pageUrl: "http://localhost:3000/checkout",
    pageTitle: "Checkout",
    comment: "Make this bigger",
    targetSummary: "1 selected element",
    styleChanges: ["font-size: 20px"],
    elements: [
      {
        pageUrl: "http://localhost:3000/checkout",
        pageTitle: "Checkout",
        tagName: "button",
        selector: "#pay",
        htmlPreview: "<button>Pay</button>",
        componentName: "Button",
        source: null,
        styles: "",
      },
    ],
    screenshotContextId: "ctx_2",
  },
  "review-comment": {
    ...base,
    kind: "review-comment",
    label: "ChatComposer.tsx L4118",
    sectionId: "diff-1",
    sectionTitle: "Changes",
    filePath: "apps/web/src/ChatComposer.tsx",
    startIndex: 4118,
    endIndex: 4118,
    rangeLabel: "L4118",
    text: "Why is this here?",
    diff: "+ const x = 1;",
    fenceLanguage: "diff",
    pullRequest: {
      number: 42,
      title: "Improve context chips",
      url: "https://github.com/ashutoshpw/t2code/pull/42",
      headBranch: "feat/context-chips",
      baseBranch: "main",
      state: "open",
      isDraft: false,
    },
  },
  mention: { ...base, kind: "mention", label: "@src/index.ts", path: "src/index.ts" },
  skill: { ...base, kind: "skill", label: "$pinchtab", name: "pinchtab" },
  page: spacePage,
  block: spaceBlock,
  thread: {
    ...base,
    kind: "thread",
    label: "Fix login flow",
    environmentId: "environment-1",
    threadId: "thread-1",
    title: "Fix login flow",
  },
  environment: {
    ...base,
    kind: "environment",
    label: "vps",
    environmentId: "environment-vps",
  },
  response: {
    ...base,
    kind: "response",
    label: "Reviewer (search) finished",
    citation: {
      version: 1,
      environmentId: "environment-1",
      threadId: "thread-1",
      messageId: "message-1",
      text: "Reviewer (search) finished and returned blocked on one finding.",
      start: 0,
      end: 63,
      prefix: "",
      suffix: " I read its report",
    },
    itemId: "turn-item-1",
    subagents: [
      { threadId: "thread-2", title: "review pr 412 (search)" },
      { threadId: "thread-3", title: "review pr 413", environmentId: "environment-2" },
    ],
  },
};

describe("ComposerContextRecord", () => {
  it("keeps unknown kinds with their payload", () => {
    const decoded = decodeRecord({
      ...base,
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
    expect(Option.getOrThrow(decoded)).toEqual({
      version: 1,
      contextId: "ctx_1",
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
  });
});

describe("OrchestrationMessageContext", () => {
  it("drops undecodable records and keeps valid siblings", () => {
    const context = decodeContext({
      version: 1,
      records: [
        knownRecords.skill,
        { version: 1, kind: "image" },
        { ...knownRecords.terminal, contextId: "ctx_2" },
      ],
    });
    expect(context.records.map((record) => record.kind)).toEqual(["skill", "terminal"]);
  });
});

describe("ReviewCommentContextRecord", () => {
  it("accepts a section id derived from a maximum-length file path", () => {
    const filePath = `src/${"a".repeat(2_044)}`;
    const decoded = decodeRecord({
      ...knownRecords["review-comment"],
      sectionId: `pull-request-guide:${filePath}`,
      filePath,
    });
    expect(Option.getOrThrow(decoded)).toMatchObject({ kind: "review-comment", filePath });
  });
});

describe("Spaces completed context records", () => {
  it("round-trips completed snapshots and refuses draft selectors as completed records", () => {
    for (const record of [spacePage, spaceBlock]) {
      expect(Option.getOrThrow(decodeRecord(record))).toEqual(record);
      const { snapshot: _snapshot, ...selector } = record;
      expect(Option.isNone(decodeRecord(selector))).toBe(true);
      expect(Option.isNone(decodeRecord({ ...selector, payload: { forged: true } }))).toBe(true);
    }
    const context = decodeContext({
      version: 1,
      records: [
        spacePage,
        {
          ...spaceBlock,
          contextId: "ctx_2",
        },
        { ...base, contextId: "future", kind: "future-spaces", label: "Future", payload: { v: 2 } },
      ],
    });
    expect(context.records.map((record) => record.kind)).toEqual([
      "page",
      "block",
      "future-spaces",
    ]);
  });

  it("enforces both UTF-16 and UTF-8 text bounds without constraining existing contexts", () => {
    for (const text of ["x".repeat(16_000), "界".repeat(10_922) + "xx"]) {
      expect(
        Option.isSome(decodeRecord({ ...spacePage, snapshot: { ...spacePage.snapshot, text } })),
      ).toBe(true);
    }
    for (const text of ["x".repeat(16_001), "界".repeat(10_923), "😀".repeat(8_001)]) {
      expect(
        Option.isNone(decodeRecord({ ...spacePage, snapshot: { ...spacePage.snapshot, text } })),
      ).toBe(true);
    }
    expect(
      Option.isSome(decodeRecord({ ...knownRecords.terminal, text: "界".repeat(64_000) })),
    ).toBe(true);
  });

  it("bounds serialized records in UTF-8 including JSON escapes and metadata", () => {
    const exact = spaceRecordWithBytes(65_536);
    expect(new TextEncoder().encode(JSON.stringify(exact)).byteLength).toBe(65_536);
    expect(Option.isSome(decodeRecord(exact))).toBe(true);
    expect(Option.isNone(decodeRecord(spaceRecordWithBytes(65_537)))).toBe(true);
    expect(Option.isNone(decodeRecord({ ...exact, label: "Desig界" }))).toBe(true);
  });

  it("bounds source pages and total block identities while checking source provenance", () => {
    const sources = Array.from({ length: 8 }, (_, index) => ({
      ...spacePage.snapshot.sources[0],
      pageId: `page-${index + 1}`,
      blockIds: [],
    }));
    const snapshot = { ...spacePage.snapshot, includeChildPages: true, sources };
    expect(Option.isSome(decodeRecord({ ...spacePage, snapshot }))).toBe(true);
    // Synced copies add their original's page as a source without including child pages.
    expect(
      Option.isSome(
        decodeRecord({ ...spacePage, snapshot: { ...snapshot, includeChildPages: false } }),
      ),
    ).toBe(true);
    for (const invalid of [
      { ...snapshot, sources: [...sources, { ...sources[0], pageId: "page-9" }] },
      { ...snapshot, sources: [sources[0], sources[0]] },
      { ...snapshot, sources: [{ ...sources[0], environmentId: "another-env" }] },
      { ...snapshot, sources: [{ ...sources[0], pageId: "stale-hint" }] },
      { ...snapshot, sources: [{ ...sources[0], revision: -1 }] },
      { ...snapshot, contentHash: "not-a-sha256" },
    ])
      expect(Option.isNone(decodeRecord({ ...spacePage, snapshot: invalid }))).toBe(true);
    const blockIds = Array.from({ length: 100 }, (_, index) => `b-${index}`);
    const full = { ...snapshot, sources: [{ ...sources[0], blockIds }] };
    expect(Option.isSome(decodeRecord({ ...spacePage, snapshot: full }))).toBe(true);
    expect(
      Option.isNone(
        decodeRecord({
          ...spacePage,
          snapshot: {
            ...full,
            sources: [{ ...sources[0], blockIds: [...blockIds, "b-100"] }],
          },
        }),
      ),
    ).toBe(true);
    expect(Option.isNone(decodeRecord({ ...spaceBlock, resolvedBlockId: "absent" }))).toBe(true);
  });

  it("rejects aggregate Spaces envelope overflow before compatibility filtering", () => {
    const records = Array.from({ length: 8 }, (_, index) =>
      spaceRecordWithBytes(index === 7 ? 65_527 : 65_536, `space_${index}`),
    );
    expect(new TextEncoder().encode(JSON.stringify(records)).byteLength).toBe(524_288);
    expect(decodeContext({ version: 1, records }).records).toHaveLength(8);
    const over = [...records.slice(0, 7), spaceRecordWithBytes(65_528, "space_7")];
    expect(() => decodeContext({ version: 1, records: over })).toThrow();
    expect(() =>
      decodeContext({
        version: 1,
        records: [...records.slice(0, 7), { ...records[7], label: "Desig界" }],
      }),
    ).toThrow();
    expect(() =>
      decodeContext({
        version: 1,
        records: Array.from({ length: 9 }, (_, index) => ({
          ...spacePage,
          contextId: `p_${index}`,
        })),
      }),
    ).toThrow();
    expect(() =>
      decodeContext({
        version: 1,
        records: [
          {
            ...spacePage,
            snapshot: undefined,
            payload: "界".repeat(30_000),
          },
        ],
      }),
    ).toThrow();
    expect(
      decodeContext({
        version: 1,
        records: [
          ...records,
          { ...knownRecords.terminal, contextId: "terminal", text: "界".repeat(64_000) },
        ],
      }).records,
    ).toHaveLength(9);
  });

  it("counts malformed raw Spaces snapshot text before compatibility filtering", () => {
    for (const kind of ["page", "block"]) {
      const records = Array.from({ length: 8 }, (_, index) => ({
        ...spacePage,
        kind,
        contextId: `raw_${index}`,
        snapshot: { ...spacePage.snapshot, text: "x".repeat(32_768) },
      }));
      const sibling = {
        ...knownRecords.terminal,
        contextId: "terminal",
        text: "界".repeat(64_000),
      };
      expect(decodeContext({ version: 1, records: [...records, sibling] }).records).toEqual([
        sibling,
      ]);
      expect(() =>
        decodeContext({
          version: 1,
          records: [
            ...records.slice(0, 7),
            { ...records[7], snapshot: { ...spacePage.snapshot, text: "x".repeat(32_769) } },
            sibling,
          ],
        }),
      ).toThrow();
      expect(() =>
        decodeContext({
          version: 1,
          records: records.map((record) => ({
            ...record,
            snapshot: { ...record.snapshot, text: "x".repeat(40_000) },
          })),
        }),
      ).toThrow();
      expect(() =>
        decodeContext({
          version: 1,
          records: records.map((record) => ({
            ...record,
            snapshot: { ...record.snapshot, text: "界".repeat(10_923) },
          })),
        }),
      ).toThrow();
    }
  });
});
