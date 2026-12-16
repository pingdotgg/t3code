import { assert, describe, it } from "@effect/vitest";
import type { JiraAgentComment, JiraHistory } from "@t3tools/issue-tracker-jira/server/JiraApi";

import { CREATED_HISTORY_ID, detectEvents, type DetectInput } from "./JiraAgentIngress.ts";

const BOT = { accountId: "bot-1" } as const;
const ALICE = { accountId: "alice", displayName: "Alice" } as const;

const history = (
  id: string,
  created: string,
  items: JiraHistory["items"],
  author: JiraHistory["author"] = ALICE,
): JiraHistory => ({ id, created, author, items });

const item = (
  field: string,
  from: string | null,
  to: string | null,
  fromString: string | null,
  toText: string | null,
): JiraHistory["items"][number] => ({
  field,
  fieldId: field,
  from,
  to,
  fromString,
  toString: toText,
});

const assign = (id: string, created: string, from: string | null, to: string | null) =>
  history(id, created, [item("assignee", from, to, null, null)]);

const labels = (id: string, created: string, from: string, to: string) =>
  history(id, created, [item("labels", null, null, from, to)]);

const comment = (
  id: string,
  text: string,
  options: {
    readonly created?: string;
    readonly updated?: string;
    readonly body?: unknown;
    readonly author?: JiraAgentComment["author"];
  } = {},
): JiraAgentComment => {
  const created = options.created ?? "2026-05-01T10:00:00.000+0000";
  return {
    id,
    created,
    updated: options.updated ?? created,
    author: options.author === undefined ? ALICE : options.author,
    body: options.body ?? text,
    text,
    internal: false,
    mentions: [],
    properties: {},
  };
};

const mention = (accountId: string) => ({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "mention", attrs: { id: accountId } },
        { type: "text", text: " do it" },
      ],
    },
  ],
});

const OLD_ISSUE = {
  assignee: null,
  created: "2026-01-01T00:00:00.000+0000",
  creator: ALICE,
  reporter: null,
} as const;

const detect = (overrides: Partial<DetectInput> = {}) =>
  detectEvents({
    account: { botOnly: true, jiraUser: BOT },
    issue: { ...OLD_ISSUE, labels: [] },
    histories: [],
    latestHistoryId: null,
    comments: [],
    ownCommentIds: new Set(),
    cursor: null,
    seededAt: Date.parse("2026-03-01T00:00:00.000Z"),
    session: null,
    ...overrides,
  });

describe("detectEvents", () => {
  it("assignment to the agent starts work for a bot account only", () => {
    const histories = [assign("10", "2026-05-01T10:00:00.000+0000", null, "bot-1")];
    const bot = detect({ histories });
    assert.deepStrictEqual(
      bot.events.map((event) => [event.kind, event.actor.id]),
      [["assigned", "alice"]],
    );
    const shared = detect({ histories, account: { botOnly: false, jiraUser: BOT } });
    assert.deepStrictEqual(shared.events, []);
  });

  it("unassigning the agent is an event for a bot account", () => {
    const result = detect({
      histories: [assign("11", "2026-05-01T10:00:00.000+0000", "bot-1", null)],
    });
    assert.deepStrictEqual(
      result.events.map((event) => event.kind),
      ["unassigned"],
    );
  });

  it("matches a Data Center username ignoring case", () => {
    const result = detect({
      account: { botOnly: true, jiraUser: { name: "J4Bot" } },
      histories: [assign("12", "2026-05-01T10:00:00.000+0000", "alice", "j4bot")],
    });
    assert.deepStrictEqual(
      result.events.map((event) => event.kind),
      ["assigned"],
    );
  });

  it("matches a Data Center user key in assignee history", () => {
    const result = detect({
      account: { botOnly: true, jiraUser: { name: "j4bot", key: "JIRAUSER10100" } },
      histories: [assign("13", "2026-05-01T10:00:00.000+0000", null, "JIRAUSER10100")],
    });
    assert.deepStrictEqual(
      result.events.map((event) => event.kind),
      ["assigned"],
    );
  });

  it("reports what an issue created in the window was created with, as its creator", () => {
    const created = {
      labels: ["bug", "j4:chat"],
      assignee: BOT,
      created: "2026-05-01T10:00:00.000+0000",
      creator: { accountId: "bob", displayName: "Bob" },
      reporter: ALICE,
    };
    const result = detect({ issue: created, seededAt: Date.parse("2026-05-01T09:58:00Z") });
    assert.deepStrictEqual(
      result.events.map((event) => [
        event.kind,
        event.kind === "label-added" ? event.label : null,
        event.actor.id,
        "historyId" in event ? event.historyId : null,
      ]),
      [
        ["label-added", "j4:chat", "bob", CREATED_HISTORY_ID],
        ["assigned", null, "bob", CREATED_HISTORY_ID],
      ],
    );
    // A label added after creation is history, not what the issue was created with.
    const later = detect({
      issue: created,
      seededAt: Date.parse("2026-05-01T09:58:00Z"),
      histories: [labels("40", "2026-05-01T10:01:00.000+0000", "bug", "bug j4:chat")],
      account: { botOnly: false, jiraUser: BOT },
    });
    assert.deepStrictEqual(
      later.events.map((event) => [event.kind, "historyId" in event ? event.historyId : null]),
      [["label-added", "40"]],
    );
    assert.deepStrictEqual(
      detect({ issue: created, seededAt: Date.parse("2026-05-02") }).events,
      [],
    );
    assert.deepStrictEqual(
      detect({
        issue: created,
        seededAt: 0,
        cursor: { lastHistoryId: null, lastCommentId: null, lastCommentCreated: null, seededAt: 0 },
      }).events,
      [],
    );
  });

  it("reports j4 family labels added and removed, and nothing for other labels", () => {
    const added = detect({
      histories: [
        labels("20", "2026-05-01T10:00:00.000+0000", "bug", "bug j4:pipeline/Code-Review"),
        labels("21", "2026-05-01T10:01:00.000+0000", "", "urgent"),
      ],
      issue: { ...OLD_ISSUE, labels: ["bug", "j4:pipeline/Code-Review"] },
    });
    assert.deepStrictEqual(
      added.events.map((event) => [event.kind, "label" in event ? event.label : null]),
      [["label-added", "j4:pipeline/Code-Review"]],
    );
    const removed = detect({
      histories: [labels("22", "2026-05-01T10:00:00.000+0000", "J4 bug", "bug")],
      issue: { ...OLD_ISSUE, labels: ["bug"] },
    });
    const event = removed.events[0];
    assert.strictEqual(event?.kind === "label-removed" && event.familyRemains, false);
    const swapped = detect({
      histories: [labels("23", "2026-05-01T10:00:00.000+0000", "j4", "j4:chat")],
      issue: { ...OLD_ISSUE, labels: ["j4:chat"] },
    });
    assert.deepStrictEqual(
      swapped.events.map((entry) => [
        entry.kind,
        entry.kind === "label-removed" ? entry.familyRemains : null,
      ]),
      [
        ["label-added", null],
        ["label-removed", true],
      ],
    );
  });

  it("classifies comments: /j4 command, stop, mention, plain", () => {
    const result = detect({
      comments: [
        comment("1", "  /J4 run pipeline Review please"),
        comment("2", "/j4 stop"),
        comment("3", "@bot look", { body: mention("bot-1") }),
        comment("4", "thanks, looks good"),
        comment("5", "/j4stop is not a command"),
      ],
    });
    assert.deepStrictEqual(
      result.events.map((event) => event.kind === "comment" && event.commentKind),
      ["command", "stop", "mention", "plain", "plain"],
    );
    const first = result.events[0];
    assert.strictEqual(
      first?.kind === "comment" && first.instruction,
      "run pipeline Review please",
    );
  });

  it("ignores @mentions of a shared account but still reads /j4", () => {
    const result = detect({
      account: { botOnly: false, jiraUser: BOT },
      comments: [comment("1", "@bot look", { body: mention("bot-1") }), comment("2", "/j4 hi")],
    });
    assert.deepStrictEqual(
      result.events.map((event) => event.kind === "comment" && event.commentKind),
      ["plain", "command"],
    );
  });

  it("skips own comments by stored id even when a human shares the author", () => {
    const own = comment("7", "/j4 echoed in our own status", { author: BOT });
    const human = comment("8", "/j4 hello", { author: BOT });
    const result = detect({
      comments: [own, human],
      ownCommentIds: new Set(["7"]),
    });
    assert.deepStrictEqual(
      result.events.map((event) => event.kind === "comment" && event.commentId),
      ["8"],
    );
    assert.strictEqual(result.cursor.lastCommentId, "8");
  });

  it("reads a comment edited before the agent saw it as it is now", () => {
    const result = detect({
      comments: [
        comment("1", "/j4 hello", {
          created: "2026-05-01T10:00:00.000+0000",
          updated: "2026-05-01T10:05:00.000+0000",
        }),
      ],
    });
    assert.deepStrictEqual(
      result.events.map((event) => event.kind === "comment" && event.commentKind),
      ["command"],
    );
  });

  it("tags plain comments by whether the session is active", () => {
    const comments = [comment("1", "also do the tests")];
    const finished = detect({ comments, session: { state: "done", startedBy: "label" } });
    const active = detect({ comments, session: { state: "working", startedBy: "label" } });
    const flag = (result: ReturnType<typeof detect>) => {
      const event = result.events[0];
      return event?.kind === "comment" && event.forActiveSession;
    };
    assert.strictEqual(flag(finished), false);
    assert.strictEqual(flag(active), true);
  });

  it("does not replay what the cursor has passed", () => {
    const cursor = {
      lastHistoryId: "20",
      lastCommentId: "5",
      lastCommentCreated: "2026-05-01T09:00:00.000+0000",
      seededAt: 1,
    };
    const result = detect({
      cursor,
      histories: [
        assign("19", "2026-05-01T08:00:00.000+0000", null, "bot-1"),
        assign("20", "2026-05-01T08:30:00.000+0000", null, "bot-1"),
      ],
      latestHistoryId: "20",
      comments: [comment("4", "/j4 old"), comment("5", "/j4 older")],
    });
    assert.deepStrictEqual(result.events, []);
    assert.deepStrictEqual(result.cursor, cursor);
  });

  it("advances the cursors and keeps the seed time", () => {
    const result = detect({
      cursor: {
        lastHistoryId: "20",
        lastCommentId: null,
        lastCommentCreated: null,
        seededAt: 100,
      },
      seededAt: 999,
      histories: [assign("25", "2026-05-01T10:00:00.000+0000", null, "bot-1")],
      latestHistoryId: "27",
      comments: [comment("9", "hello")],
    });
    assert.deepStrictEqual(result.cursor, {
      lastHistoryId: "27",
      lastCommentId: "9",
      lastCommentCreated: "2026-05-01T10:00:00.000+0000",
      seededAt: 100,
    });
  });

  it("seeds a first sighting from the given time and reports the window's changes in order", () => {
    const result = detect({
      seededAt: 1_700_000_000_000,
      histories: [assign("30", "2026-05-01T10:02:00.000+0000", null, "bot-1")],
      latestHistoryId: "30",
      comments: [comment("2", "/j4 go", { created: "2026-05-01T10:01:00.000+0000" })],
    });
    assert.deepStrictEqual(
      result.events.map((event) => event.kind),
      ["comment", "assigned"],
    );
    assert.strictEqual(result.cursor.seededAt, 1_700_000_000_000);
    assert.strictEqual(result.cursor.lastHistoryId, "30");
  });

  it("emits nothing and seeds the cursor when the window is empty", () => {
    const result = detect({ seededAt: 5, latestHistoryId: "44" });
    assert.deepStrictEqual(result.events, []);
    assert.deepStrictEqual(result.cursor, {
      lastHistoryId: "44",
      lastCommentId: null,
      lastCommentCreated: null,
      seededAt: 5,
    });
  });
});
