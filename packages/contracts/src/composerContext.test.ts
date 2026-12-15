import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  COMPOSER_CONTEXT_KINDS,
  ComposerContextRecord,
  LinearIssueContextRecord,
  OrchestrationMessageContext,
} from "./composerContext.ts";

const decodeRecord = Schema.decodeUnknownOption(ComposerContextRecord);
const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);
const isLinearIssueContextRecord = Schema.is(LinearIssueContextRecord);

const base = { version: 1, contextId: "ctx_1" } as const;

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
      url: "https://github.com/pingdotgg/t3code/pull/42",
      headBranch: "feat/context-chips",
      baseBranch: "main",
      state: "open",
      isDraft: false,
    },
  },
  mention: { ...base, kind: "mention", label: "@src/index.ts", path: "src/index.ts" },
  skill: { ...base, kind: "skill", label: "$pinchtab", name: "pinchtab" },
  "linear-issue": {
    ...base,
    kind: "linear-issue",
    label: "ATT-612 · Add retry",
    issueId: "issue-1",
    identifier: "ATT-612",
    title: "Add retry",
    url: "https://linear.app/acme/issue/ATT-612",
    teamName: "Attio",
    projectName: "Reliability",
    milestoneName: null,
    stateName: "Todo",
    stateType: "unstarted",
    priorityLabel: "High",
    assigneeName: "Ada",
    labels: ["bug"],
    branchName: "ada/att-612-add-retry",
    description: "Retry failed calls.",
    subIssues: [{ identifier: "ATT-613", title: "Backoff", stateType: "started" }],
    comments: [{ author: "Ada", createdAt: "2026-01-01T00:00:00.000Z", body: "ping" }],
    linkedPullRequests: ["#1362"],
  },
  issue: {
    ...base,
    kind: "issue",
    label: "#42 · Add retry",
    tracker: "github",
    trackerName: "GitHub",
    host: "github.com",
    scope: "acme/api",
    key: "42",
    displayKey: "#42",
    title: "Add retry",
    url: "https://github.com/acme/api/issues/42",
    stateName: "Open",
    stateCategory: "open",
    stateType: "open",
    priorityLabel: "",
    assigneeName: null,
    labels: ["bug"],
    containers: [],
    branchName: "ada/42-add-retry",
    description: "Retry failed calls.",
    comments: [],
    linkedPullRequests: [],
  },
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

describe("linear-issue context record", () => {
  it("accepts records saved before blockedBy existed, including through Schema.is", () => {
    const legacy = knownRecords["linear-issue"];
    expect("blockedBy" in legacy).toBe(false);
    expect(isLinearIssueContextRecord(legacy)).toBe(true);
    expect(Option.isSome(decodeRecord(legacy))).toBe(true);
  });

  it("rejects over-long comment bodies and too many sub-issues", () => {
    const record = knownRecords["linear-issue"];
    expect(
      Option.isNone(
        decodeRecord({
          ...record,
          comments: [{ author: null, createdAt: "x", body: "a".repeat(2_001) }],
        }),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        decodeRecord({
          ...record,
          subIssues: Array.from({ length: 51 }, () => ({
            identifier: "A-1",
            title: "t",
            stateType: "started",
          })),
        }),
      ),
    ).toBe(true);
  });
});
