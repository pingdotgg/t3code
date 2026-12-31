import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import {
  AddressError,
  ENVELOPE_TAG,
  FEED_TEXT_MAX,
  ID_PREFIXES,
  MCP_SERVER_NAME,
  MCP_TOOLS,
  MESSAGE_TAG,
  NOTIFICATION_HEADLINE_MAX,
  NOTIFICATION_KINDS,
  NOTIFY_HUMAN_KINDS,
  PROJECT_HUES,
  RESERVED_ADDRESSES,
  SLUG_MAX_LENGTH,
  SPECIALIST_OWNERS,
  escapeBody,
  feedEntryOf,
  feedText,
  formatModelSelection,
  getReasoningEffort,
  idKind,
  isAgentRecipient,
  isAgentRef,
  isId,
  isMemoryScope,
  isNotifyHumanKind,
  isReservedAddress,
  isSpecialistOwner,
  isValidAddress,
  isValidProjectSlug,
  isValidSlug,
  makeId,
  normalizeHeadline,
  pickFallbackModel,
  parseAddress,
  parseMessages,
  projectAddress,
  projectHue,
  projectHues,
  renderMessages,
  slugify,
  specialistAddress,
  todoOrder,
  todoPhase,
  tryParseAddress,
  unescapeBody,
} from "../src/protocol/index.ts";
import type {
  FeedEventInput,
  PrState,
  SocietyAgent,
  Todo,
  TodoPhase,
  TurnStatus,
} from "../src/protocol/index.ts";

function makeTodo(over: Partial<Todo> = {}): Todo {
  return {
    id: "tdo_test",
    title: "Test to-do",
    body: "",
    t3_project_id: null,
    state: "active",
    touched_at: "2026-01-01T00:00:00.000Z",
    tracked: false,
    agent_id: null,
    handed_to: null,
    plan_agent_id: null,
    created_by: "human",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    started_at: null,
    started_by: null,
    done_at: null,
    done_by: null,
    outcome: null,
    pr_url: null,
    assign_asked_at: null,
    no_project: false,
    deleted_at: null,
    ...over,
  };
}

type PhaseAgent = Pick<SocietyAgent, "id" | "activity" | "settled" | "updated_at">;

function makeAgent(over: Partial<PhaseAgent> & { id: string }): PhaseAgent {
  return {
    activity: "idle",
    settled: false,
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function ctxOf(
  agents: PhaseAgent[],
  extra: {
    pendingRequestThreadIds?: Set<string> | Record<string, boolean>;
    prStates?: Record<string, PrState | null>;
    lastTurnStatuses?: Record<string, TurnStatus>;
  } = {},
) {
  return {
    agents: Object.fromEntries(agents.map((a) => [a.id, a])) as Record<string, PhaseAgent>,
    ...extra,
  };
}

describe("ids", () => {
  it("exposes every prefix", () => {
    expect(ID_PREFIXES).toEqual({
      agent: "agt",
      message: "msg",
      notification: "ntf",
      watch: "wch",
      todo: "tdo",
      memoryLeaf: "mlf",
      memoryNode: "mnd",
      promptChange: "pch",
    });
  });

  it("mints prefixed ids that isId recognises", () => {
    for (const kind of Object.keys(ID_PREFIXES) as Array<keyof typeof ID_PREFIXES>) {
      const id = makeId(kind);
      expect(id.startsWith(`${ID_PREFIXES[kind]}_`)).toBe(true);
      expect(isId(kind, id)).toBe(true);
      expect(idKind(id)).toBe(kind);
    }
    expect(isId("agent", makeId("agent"))).toBe(true);
    expect(isId("message", makeId("agent"))).toBe(false);
    expect(isId("agent", "human")).toBe(false);
    expect(isId("agent", 42)).toBe(false);
    expect(isId("agent", "")).toBe(false);
  });

  it("mints unique ids", () => {
    const ids = new Set(Array.from({ length: 200 }, () => makeId("todo")));
    expect(ids.size).toBe(200);
  });

  it("sorts lexicographically in creation order", () => {
    const ids = Array.from({ length: 100 }, () => makeId("message"));
    expect([...ids].sort()).toEqual(ids);
  });
});

describe("addresses", () => {
  it("has no memory participant", () => {
    expect(RESERVED_ADDRESSES).toEqual(["human", "system", "master"]);
    expect(SPECIALIST_OWNERS).toEqual(["master"]);
    expect(isReservedAddress("human")).toBe(true);
    expect(isReservedAddress("system")).toBe(true);
    expect(isReservedAddress("master")).toBe(true);
    expect(isReservedAddress("memory")).toBe(false);
    expect(isSpecialistOwner("master")).toBe(true);
    expect(isSpecialistOwner("memory")).toBe(false);
    expect(isSpecialistOwner("my-project")).toBe(false);
  });

  it("validates slugs", () => {
    expect(isValidSlug("my-project")).toBe(true);
    expect(isValidSlug("a1-b2-c3")).toBe(true);
    expect(isValidSlug("My-Project")).toBe(false);
    expect(isValidSlug("my--project")).toBe(false);
    expect(isValidSlug("-leading")).toBe(false);
    expect(isValidSlug("trailing-")).toBe(false);
    expect(isValidSlug("has space")).toBe(false);
    expect(isValidSlug("")).toBe(false);
    expect(isValidSlug("a".repeat(SLUG_MAX_LENGTH))).toBe(true);
    expect(isValidSlug("a".repeat(SLUG_MAX_LENGTH + 1))).toBe(false);

    expect(isValidProjectSlug("my-project")).toBe(true);
    expect(isValidProjectSlug("master")).toBe(false);
    expect(isValidProjectSlug("human")).toBe(false);
    expect(isValidProjectSlug("system")).toBe(false);
    expect(isValidProjectSlug("memory")).toBe(true);
  });

  it("slugifies free text", () => {
    expect(slugify("My Project!")).toBe("my-project");
    expect(slugify("  Héllo   Wörld  ")).toBe("hello-world");
    expect(slugify("---")).toBeNull();
    expect(slugify("")).toBeNull();
    expect(slugify("a".repeat(100))?.length).toBe(SLUG_MAX_LENGTH);
    expect(slugify(`${"a".repeat(47)} b`)).toBe("a".repeat(47));
  });

  it("parses reserved addresses, projects and specialists", () => {
    expect(tryParseAddress("human")).toEqual({ kind: "human", address: "human" });
    expect(tryParseAddress("system")).toEqual({ kind: "system", address: "system" });
    expect(tryParseAddress("master")).toEqual({ kind: "master", address: "master" });
    expect(tryParseAddress("my-project")).toEqual({
      kind: "project",
      address: "my-project",
      project: "my-project",
    });
    expect(tryParseAddress("my-project/tests")).toEqual({
      kind: "specialist",
      address: "my-project/tests",
      namespace: "my-project",
      project: "my-project",
      specialist: "tests",
    });
    expect(tryParseAddress("master/helper")).toEqual({
      kind: "specialist",
      address: "master/helper",
      namespace: "master",
      project: null,
      specialist: "helper",
    });
    expect(tryParseAddress("memory")).toEqual({
      kind: "project",
      address: "memory",
      project: "memory",
    });
    expect(tryParseAddress("a/b/c")).toBeNull();
    expect(tryParseAddress("human/helper")).toBeNull();
    expect(tryParseAddress("Bad Project")).toBeNull();
    expect(tryParseAddress("my-project/Bad")).toBeNull();
    expect(tryParseAddress("")).toBeNull();
  });

  it("parseAddress throws AddressError on bad input", () => {
    expect(parseAddress("master")).toEqual({ kind: "master", address: "master" });
    expect(() => parseAddress("not a slug")).toThrow(AddressError);
    expect(() => parseAddress("a/b/c")).toThrow(AddressError);
    expect(new AddressError("x").name).toBe("AddressError");
  });

  it("builds addresses", () => {
    expect(isValidAddress("my-project/tests")).toBe(true);
    expect(isValidAddress("human")).toBe(true);
    expect(isValidAddress("not valid")).toBe(false);
    expect(projectAddress("my-project")).toBe("my-project");
    expect(() => projectAddress("master")).toThrow(AddressError);
    expect(specialistAddress("my-project", "tests")).toBe("my-project/tests");
    expect(specialistAddress("master", "helper")).toBe("master/helper");
    expect(() => specialistAddress("human", "helper")).toThrow(AddressError);
    expect(() => specialistAddress("my-project", "Bad")).toThrow(AddressError);
  });

  it("send recipients are agents only, never human or system", () => {
    expect(isAgentRecipient("master")).toBe(true);
    expect(isAgentRecipient("my-project")).toBe(true);
    expect(isAgentRecipient("my-project/tests")).toBe(true);
    expect(isAgentRecipient("master/helper")).toBe(true);
    expect(isAgentRecipient(makeId("agent"))).toBe(true);
    expect(isAgentRecipient("human")).toBe(false);
    expect(isAgentRecipient("system")).toBe(false);
    expect(isAgentRecipient("not an address")).toBe(false);
    expect(isAgentRecipient("")).toBe(false);

    expect(isAgentRef("master")).toBe(true);
    expect(isAgentRef("my-project/tests")).toBe(true);
    expect(isAgentRef(makeId("agent"))).toBe(true);
    expect(isAgentRef("human")).toBe(false);
    expect(isAgentRef("system")).toBe(false);
  });
});

describe("envelope", () => {
  it("round-trips messages through render and parse", () => {
    const rendered = renderMessages([
      {
        id: "msg_1",
        from: "master",
        sent: new Date("2026-11-18T12:03:11.123Z"),
        body: "Does the controller expose torque feedback?",
      },
      {
        id: "msg_2",
        from: "my-project/tests",
        sent: "2026-11-18T12:04:00Z",
        body: "Yes — see `read_agent`.",
        reply_to: "msg_1",
      },
    ]);
    expect(rendered.startsWith(`<${ENVELOPE_TAG}>`)).toBe(true);
    expect(rendered.endsWith(`</${ENVELOPE_TAG}>`)).toBe(true);
    expect(rendered).toContain(
      `<${MESSAGE_TAG} id="msg_1" from="master" sent="2026-11-18T12:03:11Z">`,
    );
    expect(rendered).toContain('reply-to="msg_1"');

    const parsed = parseMessages(rendered);
    expect(parsed).toEqual([
      {
        id: "msg_1",
        from: "master",
        sent: "2026-11-18T12:03:11Z",
        body: "Does the controller expose torque feedback?",
        reply_to: null,
      },
      {
        id: "msg_2",
        from: "my-project/tests",
        sent: "2026-11-18T12:04:00Z",
        body: "Yes — see `read_agent`.",
        reply_to: "msg_1",
      },
    ]);
  });

  it("escapes and unescapes only envelope tags in bodies", () => {
    const body = `Literal <message id="x"> and </message> and <base-layer-messages>, plus a < b && c.`;
    const escaped = escapeBody(body);
    expect(escaped).not.toContain("<message");
    expect(escaped).not.toContain("</message>");
    expect(escaped).not.toContain("<base-layer-messages");
    expect(escaped).toContain("a < b && c");
    expect(unescapeBody(escaped)).toBe(body);

    const rendered = renderMessages([
      { id: "msg_3", from: "master", sent: "2026-11-18T12:00:00Z", body },
    ]);
    const parsed = parseMessages(rendered);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.body).toBe(body);
  });

  it("escapes attributes and refuses empty batches", () => {
    const rendered = renderMessages([
      { id: "msg_4", from: "a&b", sent: "2026-11-18T12:00:00Z", body: "hi" },
    ]);
    expect(rendered).toContain('from="a&amp;b"');
    expect(parseMessages(rendered)[0]?.from).toBe("a&b");
    expect(() => renderMessages([])).toThrow();
  });

  it("ignores text outside envelopes", () => {
    const rendered = renderMessages([
      { id: "msg_5", from: "master", sent: "2026-11-18T12:00:00Z", body: "hello" },
    ]);
    expect(parseMessages(`before\n${rendered}\nafter`)).toHaveLength(1);
    expect(parseMessages("no envelopes here")).toEqual([]);
  });
});

describe("notifications", () => {
  it("knows the notify_human kinds", () => {
    expect(NOTIFY_HUMAN_KINDS).toEqual(["decision", "blocked", "done", "fyi"]);
    expect(NOTIFICATION_KINDS).toContain("breaker");
    for (const kind of NOTIFY_HUMAN_KINDS) expect(isNotifyHumanKind(kind)).toBe(true);
    expect(isNotifyHumanKind("error")).toBe(false);
    expect(isNotifyHumanKind("approval")).toBe(false);
    expect(isNotifyHumanKind(null)).toBe(false);
    expect(isNotifyHumanKind(3)).toBe(false);
  });

  it("normalizes headlines", () => {
    expect(normalizeHeadline("  hello   world\n\n again  ")).toBe("hello world again");
    expect(normalizeHeadline("")).toBe("");
    const long = "a".repeat(200);
    const capped = normalizeHeadline(long);
    expect(capped.length).toBe(NOTIFICATION_HEADLINE_MAX);
    expect(capped.endsWith("…")).toBe(true);
    expect(normalizeHeadline(`${"b".repeat(NOTIFICATION_HEADLINE_MAX - 1)} tail`).length).toBe(
      NOTIFICATION_HEADLINE_MAX,
    );
  });
});

describe("memory scopes", () => {
  it("accepts global and project scopes only", () => {
    expect(isMemoryScope("global")).toBe(true);
    expect(isMemoryScope("project:my-project")).toBe(true);
    expect(isMemoryScope("project:")).toBe(false);
    expect(isMemoryScope("memory")).toBe(false);
    expect(isMemoryScope("")).toBe(false);
    expect(isMemoryScope(null)).toBe(false);
    expect(isMemoryScope(7)).toBe(false);
  });
});

describe("todoPhase", () => {
  it("follows the stored state for open and done", () => {
    expect(todoPhase(makeTodo({ state: "open" }), ctxOf([]))).toBe("open");
    expect(todoPhase(makeTodo({ state: "done" }), ctxOf([]))).toBe("done");
  });

  it("shows deleted, settled and handed", () => {
    expect(todoPhase(makeTodo({ deleted_at: "2026-01-02T00:00:00.000Z" }), ctxOf([]))).toBe(
      "deleted",
    );
    const settled = makeAgent({ id: "agt_1", settled: true });
    expect(
      todoPhase(
        makeTodo({ agent_id: "agt_1", started_at: "2026-01-01T00:00:00.000Z" }),
        ctxOf([settled]),
      ),
    ).toBe("settled");
    expect(todoPhase(makeTodo({ handed_to: "agt_2" }), ctxOf([]))).toBe("handed");
    expect(todoPhase(makeTodo({ started_at: "2026-01-01T00:00:00.000Z" }), ctxOf([]))).toBe(
      "deleted",
    );
    expect(
      todoPhase(
        makeTodo({ agent_id: "agt_missing", started_at: "2026-01-01T00:00:00.000Z" }),
        ctxOf([]),
      ),
    ).toBe("handed");
  });

  it("derives working, needs, failed, review, stopped and idle", () => {
    const base = makeTodo({ agent_id: "agt_1", started_at: "2026-01-01T00:00:00.000Z" });

    expect(todoPhase(base, ctxOf([makeAgent({ id: "agt_1", activity: "working" })]))).toBe(
      "working",
    );
    expect(todoPhase(base, ctxOf([makeAgent({ id: "agt_1", activity: "waiting" })]))).toBe(
      "working",
    );
    expect(todoPhase(base, ctxOf([makeAgent({ id: "agt_1", activity: "error" })]))).toBe("failed");
    expect(
      todoPhase(
        base,
        ctxOf([makeAgent({ id: "agt_1", activity: "idle" })], {
          lastTurnStatuses: { agt_1: "failed" },
        }),
      ),
    ).toBe("failed");
    expect(
      todoPhase(
        base,
        ctxOf([makeAgent({ id: "agt_1", activity: "idle" })], {
          prStates: { agt_1: "open" },
        }),
      ),
    ).toBe("review");
    expect(
      todoPhase(
        base,
        ctxOf([makeAgent({ id: "agt_1", activity: "idle" })], {
          prStates: { agt_1: "draft" },
        }),
      ),
    ).toBe("review");
    expect(
      todoPhase(
        base,
        ctxOf([makeAgent({ id: "agt_1", activity: "idle" })], {
          lastTurnStatuses: { agt_1: "interrupted" },
        }),
      ),
    ).toBe("stopped");
    expect(
      todoPhase(
        base,
        ctxOf([makeAgent({ id: "agt_1", activity: "idle" })], {
          prStates: { agt_1: "merged" },
          lastTurnStatuses: { agt_1: "completed" },
        }),
      ),
    ).toBe("idle");
  });

  it("puts needs-you first and resolves thread-keyed maps", () => {
    const threaded = { ...makeAgent({ id: "agt_1", activity: "error" }), t3_thread_id: "thr_1" };
    const base = makeTodo({ agent_id: "agt_1", started_at: "2026-01-01T00:00:00.000Z" });

    expect(
      todoPhase(base, ctxOf([threaded], { pendingRequestThreadIds: new Set(["thr_1"]) })),
    ).toBe("needs");
    expect(todoPhase(base, ctxOf([threaded], { pendingRequestThreadIds: { thr_1: true } }))).toBe(
      "needs",
    );
    expect(
      todoPhase(base, ctxOf([threaded], { pendingRequestThreadIds: new Set(["agt_1"]) })),
    ).toBe("needs");
    expect(todoPhase(base, ctxOf([threaded], { pendingRequestThreadIds: { thr_1: false } }))).toBe(
      "failed",
    );

    const idle = { ...makeAgent({ id: "agt_2", activity: "idle" }), t3_thread_id: "thr_2" };
    expect(
      todoPhase(
        makeTodo({ agent_id: "agt_2", started_at: "2026-01-01T00:00:00.000Z" }),
        ctxOf([idle], {
          prStates: { thr_2: "open" },
          lastTurnStatuses: { thr_2: "interrupted" },
        }),
      ),
    ).toBe("review");
  });
});

describe("todoOrder", () => {
  const order = (phases: TodoPhase[]) =>
    phases
      .map((phase, i) => ({
        phase,
        touched_at: `2026-01-0${i + 1}T00:00:00.000Z`,
        started_at: null,
      }))
      .sort(todoOrder)
      .map((t) => t.phase);

  it("orders by urgency: needs, failed, live, review, handed, open, done", () => {
    // review and settled share a rank; with no started_at they tie-break on the newest touched_at.
    expect(
      order(["done", "open", "handed", "review", "idle", "failed", "needs", "settled"]),
    ).toEqual(["needs", "failed", "idle", "settled", "review", "handed", "open", "done"]);
  });

  it("puts the longest-running live to-do first and the newest touched first otherwise", () => {
    const live = [
      {
        phase: "working" as const,
        touched_at: "2026-01-03T00:00:00.000Z",
        started_at: "2026-01-02T00:00:00.000Z",
      },
      {
        phase: "working" as const,
        touched_at: "2026-01-01T00:00:00.000Z",
        started_at: "2026-01-01T00:00:00.000Z",
      },
    ];
    expect([...live].sort(todoOrder).map((t) => t.started_at)).toEqual([
      "2026-01-01T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    ]);

    const open = [
      { phase: "open" as const, touched_at: "2026-01-01T00:00:00.000Z", started_at: null },
      { phase: "open" as const, touched_at: "2026-01-05T00:00:00.000Z", started_at: null },
    ];
    expect([...open].sort(todoOrder).map((t) => t.touched_at)).toEqual([
      "2026-01-05T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ]);
  });
});

describe("feedText", () => {
  it("keeps the first paragraph with markdown marks removed", () => {
    expect(
      feedText("# Heading\n**Bold** and `code` and [link](https://example.com)\n\nSecond"),
    ).toBe("Heading Bold and code and link");
    expect(feedText("- [x] done\n- next\n\nlater")).toBe("done next");
    expect(feedText("> quoted line\n\nmore")).toBe("quoted line");
    expect(feedText("")).toBe("");
    expect(feedText("   \n\n  ")).toBe("");
  });

  it("skips a leading code fence whole", () => {
    expect(feedText("```ts\nconst x = 1;\n```\nThen it works")).toBe("Then it works");
    expect(feedText("```\nonly code\n```")).toBe("");
  });

  it("caps length with an ellipsis", () => {
    const long = "word ".repeat(200);
    const text = feedText(long);
    expect(text.length).toBeLessThanOrEqual(FEED_TEXT_MAX);
    expect(text.endsWith("…")).toBe(true);
    expect(feedText("abcdefghij", 5)).toBe("abcd…");
    expect(feedText("abc", 5)).toBe("abc");
  });
});

describe("feedEntryOf", () => {
  const ev = (over: Partial<FeedEventInput> & { type: string }): FeedEventInput => ({
    id: "evt_1",
    seq: 7,
    ts: "2026-01-01T00:00:00.000Z",
    ...over,
  });

  it("turns text, thought and error notices into entries", () => {
    expect(
      feedEntryOf(
        ev({
          type: "turn.event",
          agentId: "agt_1",
          data: { type: "text", text: "Hello **there**" },
        }),
        "agt_1",
      ),
    ).toEqual({
      id: "evt_1",
      seq: 7,
      ts: "2026-01-01T00:00:00.000Z",
      kind: "said",
      text: "Hello there",
    });
    expect(
      feedEntryOf(
        ev({ type: "turn.event", agentId: "agt_1", data: { type: "thought", text: "Thinking" } }),
        "agt_1",
      )?.kind,
    ).toBe("thought");
    expect(
      feedEntryOf(
        ev({
          type: "turn.event",
          agentId: "agt_1",
          data: { type: "notice", level: "error", message: "Boom" },
        }),
        "agt_1",
      )?.kind,
    ).toBe("error");
    expect(
      feedEntryOf(
        ev({
          type: "turn.event",
          agentId: "agt_1",
          data: { type: "notice", level: "info", message: "Fine" },
        }),
        "agt_1",
      ),
    ).toBeNull();
    expect(
      feedEntryOf(
        ev({ type: "turn.event", agentId: "agt_1", data: { type: "tool.started" } }),
        "agt_1",
      ),
    ).toBeNull();
  });

  it("filters by agent and drops live-only events", () => {
    expect(
      feedEntryOf(
        ev({ type: "turn.event", agentId: "agt_2", data: { type: "text", text: "Hi" } }),
        "agt_1",
      ),
    ).toBeNull();
    expect(
      feedEntryOf(
        ev({ type: "turn.event", agentId: "agt_1", seq: null, data: { type: "text", text: "Hi" } }),
        "agt_1",
      ),
    ).toBeNull();
    expect(feedEntryOf(ev({ type: "usage.updated", data: {} }), "agt_1")).toBeNull();
  });

  it("turns failed turns into error entries", () => {
    expect(
      feedEntryOf(
        ev({
          type: "turn.completed",
          data: { agent_id: "agt_1", status: "failed", error: { message: "rate limited" } },
        }),
        "agt_1",
      ),
    ).toMatchObject({ kind: "error", text: "rate limited" });
    expect(
      feedEntryOf(
        ev({
          type: "turn.completed",
          data: { agent_id: "agt_1", status: "failed", error: null },
        }),
        "agt_1",
      ),
    ).toMatchObject({ kind: "error", text: "The turn failed." });
    expect(
      feedEntryOf(
        ev({ type: "turn.completed", data: { agent_id: "agt_1", status: "completed" } }),
        "agt_1",
      ),
    ).toBeNull();
  });

  it("turns messages to and from the human into entries with delivery state", () => {
    expect(
      feedEntryOf(
        ev({
          type: "message.created",
          data: { from: "agt_1", to: "human", body: "Done", state: "delivered" },
        }),
        "agt_1",
      ),
    ).toMatchObject({ kind: "to_you", text: "Done" });
    expect(
      feedEntryOf(
        ev({
          type: "message.created",
          data: { from: "human", to: "agt_1", body: "Please continue", state: "queued" },
        }),
        "agt_1",
      ),
    ).toMatchObject({ kind: "you", text: "Please continue", state: "queued" });
    expect(
      feedEntryOf(
        ev({
          type: "message.created",
          data: { from: "human", to: "agt_1", body: "Hi", state: "failed" },
        }),
        "agt_1",
      ),
    ).toMatchObject({ kind: "you", state: "failed" });
    const delivered = feedEntryOf(
      ev({
        type: "message.created",
        data: { from: "human", to: "agt_1", body: "Hi", state: "delivered" },
      }),
      "agt_1",
    );
    expect(delivered).toBeDefined();
    expect("state" in (delivered ?? {})).toBe(false);
    expect(
      feedEntryOf(
        ev({
          type: "message.created",
          data: { from: "agt_1", to: "master", body: "Internal", state: "delivered" },
        }),
        "agt_1",
      ),
    ).toBeNull();
  });
});

describe("project hues", () => {
  it("assigns palette indices in the given order and wraps around", () => {
    const hues = projectHues(["beta", "alpha", "gamma"]);
    expect(hues).toEqual({ beta: 0, alpha: 1, gamma: 2 });
    expect(projectHues(["beta", "alpha", "beta"])).toEqual({ beta: 0, alpha: 1 });

    const many = Array.from({ length: PROJECT_HUES.length + 2 }, (_, i) => `p${i}`);
    const assigned = projectHues(many);
    expect(assigned["p0"]).toBe(0);
    expect(assigned[`p${PROJECT_HUES.length}`]).toBe(0);
    expect(assigned[`p${PROJECT_HUES.length + 1}`]).toBe(1);
  });

  it("hashes a fallback hue into the palette", () => {
    const hue = projectHue("my-project");
    expect(Number.isInteger(hue)).toBe(true);
    expect(hue).toBeGreaterThanOrEqual(0);
    expect(hue).toBeLessThan(PROJECT_HUES.length);
    expect(projectHue("my-project")).toBe(hue);
  });
});

describe("formatModelSelection", () => {
  it("formats selections and defaults across provider reasoning option IDs", () => {
    expect(formatModelSelection(null)).toBe("Default");
    expect(formatModelSelection(undefined)).toBe("Default");
    expect(formatModelSelection({ providerInstanceId: "codex", model: "gpt-5" })).toBe(
      "codex/gpt-5",
    );
    expect(
      formatModelSelection({
        providerInstanceId: "codex",
        model: "gpt-5",
        options: { effort: "high" },
      }),
    ).toBe("codex/gpt-5 (high)");
    expect(
      formatModelSelection({
        providerInstanceId: "codex",
        model: "gpt-5",
        options: { reasoningEffort: "xhigh" },
      }),
    ).toBe("codex/gpt-5 (xhigh)");
    expect(
      formatModelSelection({
        providerInstanceId: "antigravity",
        model: "gemini-4-neon",
        options: { thought_level: "high" },
      }),
    ).toBe("antigravity/gemini-4-neon (high)");
    expect(
      formatModelSelection({
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
        options: { fastMode: true },
      }),
    ).toBe("claudeAgent/claude-sonnet-4-6");
    expect(formatModelSelection({ providerInstanceId: "", model: "gpt-5" })).toBe("gpt-5");
  });

  it("extracts preferred reasoning option IDs and picks fallback models preferring isDefault", () => {
    expect(getReasoningEffort({ effort: "low", thought_level: "high" }, "thought_level")).toBe(
      "high",
    );
    expect(getReasoningEffort({ fastMode: true })).toBeNull();

    expect(
      pickFallbackModel([
        {
          providerInstanceId: "claudeAgent",
          driver: "claudeAgent",
          displayName: "Claude",
          available: false,
          models: [{ slug: "claude-opus-4-6", isDefault: true }],
        },
        {
          providerInstanceId: "antigravity",
          driver: "antigravity",
          displayName: "Antigravity",
          available: true,
          models: [
            { slug: "gemini-4-carbon" },
            { slug: "gemini-4-neon", isDefault: true, effortOptionId: "thought_level" },
          ],
        },
      ]),
    ).toEqual({ providerInstanceId: "antigravity", model: "gemini-4-neon" });

    expect(
      pickFallbackModel([
        {
          providerInstanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          available: true,
          models: [{ slug: "gpt-5" }],
        },
      ]),
    ).toEqual({ providerInstanceId: "codex", model: "gpt-5" });

    expect(pickFallbackModel([])).toBeNull();
  });
});

describe("MCP_TOOLS", () => {
  const names = MCP_TOOLS.map((tool) => tool.name);
  const tool = (name: string) => MCP_TOOLS.find((t) => t.name === name);
  const propsOf = (name: string): Record<string, unknown> => {
    const schema = tool(name)?.inputSchema as {
      properties?: Record<string, unknown>;
    };
    return schema.properties ?? {};
  };

  it("registers the base server and all 21 tools in order", () => {
    expect(MCP_SERVER_NAME).toBe("base");
    expect(MCP_TOOLS).toHaveLength(21);
    expect(names).toEqual([
      "list_agents",
      "read_agent",
      "send",
      "notify_human",
      "spawn",
      "watch",
      "update_agent",
      "stop",
      "settle",
      "archive",
      "memory_zoom",
      "memory_view",
      "memory_search",
      "memory_note",
      "add_todo",
      "list_todos",
      "update_todo",
      "start_todo",
      "remove_todo",
      "read_prompt",
      "write_prompt",
    ]);
    expect(new Set(names).size).toBe(names.length);
  });

  it("gives every tool a description and an object input schema", () => {
    for (const definition of MCP_TOOLS) {
      expect(definition.description.length).toBeGreaterThan(20);
      expect(definition.inputSchema["type"]).toBe("object");
      expect(definition.inputSchema["additionalProperties"]).toBe(false);
    }
  });

  it("notify_human is bodyless: kind and headline only, no body", () => {
    const notify = tool("notify_human");
    expect(notify).toBeDefined();
    const props = propsOf("notify_human");
    expect(Object.keys(props).sort()).toEqual(["headline", "kind"]);
    expect("body" in props).toBe(false);
    expect(JSON.stringify(notify?.inputSchema)).not.toContain('"body"');
    const schema = notify?.inputSchema as {
      required?: readonly string[];
      additionalProperties?: boolean;
      properties: {
        kind?: { enum?: readonly string[] };
        headline?: { maxLength?: number; type?: string };
      };
    };
    expect(schema.required).toEqual(["kind", "headline"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.kind?.enum).toEqual(["decision", "blocked", "done", "fyi"]);
    expect(schema.properties.headline?.type).toBe("string");
    expect(schema.properties.headline?.maxLength).toBe(NOTIFICATION_HEADLINE_MAX);
  });

  it("send is agent-to-agent only and points at notify_human", () => {
    const send = tool("send");
    expect(send?.description).toContain("Agent-to-agent ONLY");
    expect(send?.description).toContain("notify_human");
    expect(send?.description).toContain("`human` and `system` are rejected");
    expect(propsOf("send")["to"]).toBeDefined();
    expect(propsOf("send")["body"]).toBeDefined();
  });

  it("settle documents the Settled drawer and archive is its alias", () => {
    expect(tool("settle")?.description).toContain("Settled drawer");
    expect(tool("archive")?.description).toContain("Alias for settle");
    expect(tool("archive")?.description).toContain("Settled drawer");
  });

  it("exposes the four memory tree tools and the five to-do tools", () => {
    for (const name of ["memory_zoom", "memory_view", "memory_search", "memory_note"]) {
      expect(tool(name)).toBeDefined();
    }
    for (const name of ["add_todo", "list_todos", "update_todo", "start_todo", "remove_todo"]) {
      expect(tool(name)).toBeDefined();
    }
    for (const name of ["read_prompt", "write_prompt"]) {
      expect(tool(name)).toBeDefined();
    }
  });
});

describe("built-in prompts", () => {
  const names = ["primer", "master", "project", "specialist", "plan"] as const;
  const read = (name: string): string =>
    NodeFS.readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), "utf8");
  const prompts = Object.fromEntries(names.map((name) => [name, read(name)])) as Record<
    (typeof names)[number],
    string
  >;

  it("exist and are non-trivial", () => {
    for (const name of names) {
      expect(prompts[name].length).toBeGreaterThan(500);
    }
  });

  it("carry no personal setup, hardware, model names or dropped prompts", () => {
    const forbidden = [
      "PopVax",
      "Modal",
      "A100",
      "L40S",
      "uv ",
      "memory-keeper",
      "Astra",
      "Luna",
      "MEMORY.md",
      "GPU",
      "interviewee",
      "relay",
    ];
    for (const name of names) {
      for (const word of forbidden) {
        expect(prompts[name], `${name}.md must not contain ${JSON.stringify(word)}`).not.toContain(
          word,
        );
      }
    }
  });

  it("uses live dynamic placeholders", () => {
    expect(prompts.primer).toContain("{address}");
    expect(prompts.primer).toContain("{harnesses and models}");
    expect(prompts.master).toContain("{master model}");
    expect(prompts.project).toContain("{project name}");
    expect(prompts.project).toContain("{repository path}");
    expect(prompts.project).toContain("{project model}");
    expect(prompts.project).toContain("{specialist model}");
    expect(prompts.specialist).toContain("{owner address}");
    expect(prompts.specialist).toContain("{project name}");
    expect(prompts.specialist).toContain("{repository path}");
    expect(prompts.specialist).toContain("{specialist model}");
    expect(prompts.plan).toContain("{owner address}");
    expect(prompts.plan).toContain("{repository path}");
    expect(prompts.plan).toContain("{plan model}");
  });

  it("documents the message contract: send is agent-to-agent, notify_human is bodyless", () => {
    expect(prompts.primer).toContain("`send` is agent-to-agent ONLY");
    expect(prompts.primer).toContain("`human` is not a valid recipient");
    expect(prompts.primer).toContain("`notify_human({ kind, headline })`");
    expect(prompts.primer).toContain("bodyless");
    expect(prompts.primer).toContain("Write the full answer once as your normal chat reply");
    expect(prompts.master).toContain("notify_human");
    expect(prompts.specialist).toContain("notify_human");
    expect(prompts.plan).toContain("notify_human");
  });

  it("documents settle/archive, the memory tree tools and T3 native tools", () => {
    expect(prompts.primer).toContain("`settle` (alias `archive`)");
    expect(prompts.primer).toContain("Settled drawer");
    for (const tool of ["memory_view", "memory_zoom", "memory_search", "memory_note"]) {
      expect(prompts.primer).toContain(tool);
    }
    expect(prompts.primer).toContain("`schedule_task`");
    expect(prompts.primer).toContain("`pull_request_*`");
    expect(prompts.project).toContain("Settled drawer");
    expect(prompts.project).toContain("`pull_request_*`");
    expect(prompts.project).toContain("`schedule_task`");
    expect(prompts.specialist).toContain("`pull_request_*`");
    expect(prompts.specialist).toContain("Settled drawer");
  });
});
