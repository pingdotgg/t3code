import {
  ComposerContextId,
  SlackChannelId,
  SlackTs,
  SlackUserId,
  ThreadId,
  type SlackContextRecord,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  askEntryAvailable,
  currentHeadOf,
  defaultReviewAskMessage,
  deriveReviewAskView,
  slackOriginOf,
} from "./reviewAsk.logic";

type ViewInput = Parameters<typeof deriveReviewAskView>[0];

const prUrl = "https://gitlab.example/team/project/-/merge_requests/42";
const now = "2026-01-01T00:00:00.000Z";
const channelId = SlackChannelId.make("C01");
const slackChannel = {
  kind: "slack",
  version: 1,
  contextId: ComposerContextId.make("slack-channel"),
  label: "Review channel",
  channelId,
} satisfies SlackContextRecord;
const slackThread = {
  ...slackChannel,
  contextId: ComposerContextId.make("slack-thread"),
  threadTs: SlackTs.make("1700000000.123456"),
  permalink: "https://example.slack.com/archives/C01/p1700000000123456",
} satisfies SlackContextRecord;

const openSnapshot: ThreadPullRequestSnapshot = {
  state: "open",
  title: "Fix review state",
  headBranch: "fix-review-state",
  baseBranch: "main",
  isDraft: true,
  updatedAt: null,
  syncedAt: now,
  checksState: "passing",
};
const openLink: ThreadPullRequestLink = {
  host: "gitlab.example",
  repository: "team/project",
  number: 42,
  url: prUrl,
  source: "manual",
  linkedAt: now,
  snapshot: openSnapshot,
  stack: null,
};
const emptyRecord = {
  threadId: ThreadId.make("thread-1"),
  prUrl,
  dismissed: false,
  ask: null,
} satisfies NonNullable<ViewInput["record"]>;
const waitingAsk = {
  reviewer: { slackUserId: SlackUserId.make("U01"), name: "Ada", gitlabUsername: "ada" },
  where: {
    kind: "thread",
    channelId,
    threadTs: slackThread.threadTs,
    permalink: slackThread.permalink,
  },
  channelId,
  state: "waiting",
  message: "Could you review this?",
  askedHeadSha: "old-head",
  askedAt: now,
} as const;
const waitingRecord = { ...emptyRecord, ask: waitingAsk };
const draftAsk = { ...waitingAsk, state: "draft-saved", savedAt: now } as const;
const draftRecord = { ...emptyRecord, ask: draftAsk };
const dismissedRecord = { ...emptyRecord, dismissed: true };
const changesRequested = { ...openSnapshot, reviewDecision: "changes-requested" } as const;

function watch(headSha: string | null): ThreadPullRequestWatch {
  return {
    startedAt: now,
    headSha,
    failedChecks: [],
    passed: true,
    passedChecks: [],
    remarksThrough: now,
    remarkIds: [],
    conflicting: false,
    wakes: 0,
  };
}

function view(overrides: Partial<ViewInput> = {}) {
  return deriveReviewAskView({
    enabled: true,
    link: openLink,
    record: undefined,
    editing: false,
    ...overrides,
  });
}

describe("deriveReviewAskView", () => {
  describe.each([
    ["missing", undefined],
    ["empty", emptyRecord],
  ] as const)("with a %s record", (_name, record) => {
    it.each(["pending", "failing", null, undefined] as const)(
      "hides when checks are %s",
      (checksState) => {
        const link = { ...openLink, snapshot: { ...openSnapshot, checksState } };
        expect(view({ link, record })).toStrictEqual({ kind: "hidden" });
      },
    );

    it("offers without prefill when checks pass", () => {
      expect(view({ record })).toStrictEqual({ kind: "offered", prefill: null });
    });
  });

  it("starts and withdraws the offer when checks change out of order", () => {
    const link = { ...openLink, snapshot: { ...openSnapshot, checksState: "pending" as const } };
    expect(view({ link })).toStrictEqual({ kind: "hidden" });
    expect(view()).toStrictEqual({ kind: "offered", prefill: null });
    expect(view({ link })).toStrictEqual({ kind: "hidden" });
  });

  it.each([
    ["missing link", undefined],
    ["unsynced snapshot", { ...openLink, snapshot: null }],
  ] as const)("hides with a %s even while editing a waiting ask", (_label, link) => {
    expect(view({ link })).toStrictEqual({ kind: "hidden" });
    expect(view({ link, record: waitingRecord, editing: true })).toStrictEqual({ kind: "hidden" });
  });

  describe.each(["closed", "merged"] as const)("on a %s PR", (state) => {
    it.each([
      ["no record", undefined],
      ["an empty record", emptyRecord],
      ["a dismissed record", dismissedRecord],
      ["a saved draft", draftRecord],
      ["a waiting ask", waitingRecord],
    ] as const)("hides with %s", (_label, record) => {
      const link = { ...openLink, snapshot: { ...openSnapshot, state } };
      expect(view({ link, record })).toStrictEqual({ kind: "hidden" });
      expect(view({ link, record, editing: true })).toStrictEqual({ kind: "hidden" });
    });
  });

  it("hides when disabled even if checks pass, an ask is waiting, and the user is editing", () => {
    expect(view({ enabled: false })).toStrictEqual({ kind: "hidden" });
    expect(view({ enabled: false, editing: true, record: waitingRecord })).toStrictEqual({
      kind: "hidden",
    });
  });

  it.each([
    ["a dismissed record", dismissedRecord],
    ["an approved ask", waitingRecord],
  ] as const)("shows editing ahead of %s", (_label, record) => {
    const link = {
      ...openLink,
      snapshot: { ...openSnapshot, reviewDecision: "approved" as const },
    };
    expect(view({ link, record, editing: true })).toStrictEqual({ kind: "editing" });
  });

  it("shows dismissal when the record has no ask and checks pass", () => {
    expect(view({ record: dismissedRecord })).toStrictEqual({ kind: "dismissed" });
  });

  it("preserves a waiting ask on a dismissed record", () => {
    expect(view({ record: { ...waitingRecord, dismissed: true } })).toStrictEqual({
      kind: "waiting",
      ask: waitingAsk,
    });
  });

  it("shows approval for a waiting ask even when checks fail", () => {
    const link = {
      ...openLink,
      snapshot: { ...openSnapshot, reviewDecision: "approved", checksState: "failing" } as const,
    };
    expect(view({ link, record: waitingRecord })).toStrictEqual({
      kind: "approved",
      ask: waitingAsk,
    });
  });

  it("preserves a saved draft when changes are requested on a new passing head", () => {
    const link = { ...openLink, snapshot: changesRequested, watch: watch("new-head") };
    expect(view({ link, record: draftRecord })).toStrictEqual({
      kind: "draft-saved",
      ask: draftAsk,
    });
  });

  it("shows approval for a saved draft", () => {
    const link = {
      ...openLink,
      snapshot: { ...openSnapshot, reviewDecision: "approved" as const },
    };
    expect(view({ link, record: draftRecord })).toStrictEqual({ kind: "approved", ask: draftAsk });
  });

  it.each([
    ["missing", undefined],
    ["empty", emptyRecord],
  ] as const)("offers nothing on an approved merge request with a %s record", (_name, record) => {
    const link = {
      ...openLink,
      snapshot: { ...openSnapshot, reviewDecision: "approved" as const },
    };
    expect(view({ link, record })).toStrictEqual({ kind: "hidden" });
  });

  it.each([
    ["active", { watch: watch("new-head"), endedWatch: watch("old-head") }],
    ["ended", { watch: watch(null), endedWatch: watch("new-head") }],
  ] as const)(
    "re-offers with the stored reviewer and destination on a new %s head",
    (_label, heads) => {
      const link = { ...openLink, ...heads, snapshot: changesRequested };
      expect(view({ link, record: waitingRecord })).toStrictEqual({
        kind: "offered",
        prefill: { reviewer: waitingAsk.reviewer, where: waitingAsk.where },
      });
    },
  );

  it("re-offers on a known head after an ask made with an unknown head", () => {
    const ask = { ...waitingAsk, askedHeadSha: null, where: { kind: "dm" } } as const;
    const link = { ...openLink, watch: watch("new-head"), snapshot: changesRequested };
    expect(view({ link, record: { ...waitingRecord, ask } })).toStrictEqual({
      kind: "offered",
      prefill: { reviewer: waitingAsk.reviewer, where: { kind: "dm" } },
    });
  });

  it.each(["pending", "failing", null, undefined] as const)(
    "keeps waiting on a new head when changes are requested and checks are %s",
    (checksState) => {
      const link = {
        ...openLink,
        snapshot: { ...changesRequested, checksState },
        watch: watch("new-head"),
      };
      expect(view({ link, record: waitingRecord })).toStrictEqual({
        kind: "waiting",
        ask: waitingAsk,
      });
    },
  );

  it.each(["review-required", null, undefined] as const)(
    "keeps waiting on a new passing head when review is %s",
    (reviewDecision) => {
      const link = {
        ...openLink,
        snapshot: { ...openSnapshot, reviewDecision },
        watch: watch("new-head"),
      };
      expect(view({ link, record: waitingRecord })).toStrictEqual({
        kind: "waiting",
        ask: waitingAsk,
      });
    },
  );

  it.each([
    ["equal active head", { watch: watch("old-head"), endedWatch: watch("new-head") }],
    ["equal ended head", { endedWatch: watch("old-head") }],
    ["unknown head with watches", { watch: watch(null), endedWatch: watch(null) }],
    ["unknown head without watches", {}],
  ] as const)("keeps waiting when changes are requested with an %s", (_label, heads) => {
    const link = { ...openLink, ...heads, snapshot: changesRequested };
    expect(view({ link, record: waitingRecord })).toStrictEqual({
      kind: "waiting",
      ask: waitingAsk,
    });
  });
});

describe("currentHeadOf", () => {
  it.each([
    ["active takes precedence", { watch: watch("active"), endedWatch: watch("ended") }, "active"],
    ["active without an ended watch", { watch: watch("active") }, "active"],
    ["null active falls back", { watch: watch(null), endedWatch: watch("ended") }, "ended"],
    ["missing active falls back", { endedWatch: watch("ended") }, "ended"],
    ["both heads null", { watch: watch(null), endedWatch: watch(null) }, null],
    ["both watches absent", {}, null],
  ] as const)("resolves the head when %s", (_label, heads, expected) => {
    expect(currentHeadOf({ ...openLink, ...heads })).toBe(expected);
  });
});

describe("askEntryAvailable", () => {
  it("gates an open PR on the setting", () => {
    expect(askEntryAvailable({ enabled: false, link: openLink })).toBe(false);
    expect(askEntryAvailable({ enabled: true, link: openLink })).toBe(true);
  });

  it("allows opening the entry on an open PR while checks are pending", () => {
    const link = { ...openLink, snapshot: { ...openSnapshot, checksState: "pending" as const } };
    expect(askEntryAvailable({ enabled: true, link })).toBe(true);
  });

  it.each([
    ["absent", undefined],
    ["unsynced", { ...openLink, snapshot: null }],
    ["closed", { ...openLink, snapshot: { ...openSnapshot, state: "closed" } }],
    ["merged", { ...openLink, snapshot: { ...openSnapshot, state: "merged" } }],
  ] as const)("disables the entry for a %s PR", (_label, link) => {
    expect(askEntryAvailable({ enabled: true, link })).toBe(false);
  });
});

describe("slackOriginOf", () => {
  it.each([
    ["no messages", []],
    ["missing context", [{ role: "user" }]],
    ["empty context", [{ role: "user", contextRecords: [] }]],
    ["channel-only chip", [{ role: "user", contextRecords: [slackChannel] }]],
    ["assistant's Slack thread", [{ role: "assistant", contextRecords: [slackThread] }]],
    ["system's Slack thread", [{ role: "system", contextRecords: [slackThread] }]],
  ] as const)("returns null for %s", (_label, messages) => {
    expect(slackOriginOf(messages)).toBeNull();
  });

  it("returns the first threaded Slack chip in message and chip order", () => {
    const otherThread = { ...slackThread, threadTs: SlackTs.make("1699999999.123456") };
    const file = {
      kind: "mention",
      version: 1,
      contextId: ComposerContextId.make("file"),
      label: "File",
      path: "file.ts",
    } as const;
    expect(
      slackOriginOf([
        { role: "assistant", contextRecords: [otherThread] },
        { role: "user" },
        { role: "user", contextRecords: [file, slackChannel, slackThread, otherThread] },
        { role: "user", contextRecords: [otherThread] },
      ]),
    ).toStrictEqual(slackThread);
  });
});

describe("defaultReviewAskMessage", () => {
  it("uses the Slack mention, MR ref and title, then a newline and the plain URL", () => {
    expect(
      defaultReviewAskMessage({
        prRef: "!42",
        title: "Fix review state",
        prUrl,
        reviewerSlackId: "U01",
      }),
    ).toBe(
      "<@U01> could you review !42 when you have a moment? Fix review state\nhttps://gitlab.example/team/project/-/merge_requests/42",
    );
  });

  it("preserves the supplied title and reviewer ID verbatim", () => {
    expect(
      defaultReviewAskMessage({
        prRef: "!9",
        title: "  Keep {name} & paths  ",
        prUrl,
        reviewerSlackId: "W02",
      }),
    ).toBe(
      "<@W02> could you review !9 when you have a moment?   Keep {name} & paths  \nhttps://gitlab.example/team/project/-/merge_requests/42",
    );
  });

  it("adds only the template text and separator when input strings are empty", () => {
    expect(defaultReviewAskMessage({ prRef: "", title: "", prUrl: "", reviewerSlackId: "" })).toBe(
      "<@> could you review  when you have a moment? \n",
    );
  });
});
