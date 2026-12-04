import type { SessionStartHookInput } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "@effect/vitest";

import { makeThreadFactsCompactDelivery } from "./claudeCompactDelivery.ts";

const facts = {
  key: "rucode_thread_facts",
  text: "RuCode thread facts (current as of this message):\nBranch: feature/widgets",
};
const wrappedFacts =
  "<external_rucode_thread_facts>RuCode thread facts (current as of this message):\nBranch: feature/widgets</external_rucode_thread_facts>";
const factsDigest =
  "digest:RuCode thread facts (current as of this message):\nBranch: feature/widgets";
const mcpNote = { key: "mcp_app_item-1", text: "Created Jira issue PROJ-42" };
const similarKey = { key: "rucode_thread_facts_extra", text: "Unrelated context" };
const digest = (text: string) => `digest:${text}`;

function setup(appContext?: ReadonlyArray<{ key: string; text: string; updatedAt?: string }>) {
  const delivery = makeThreadFactsCompactDelivery();
  const delivered = new Map<string, string>();
  delivery.onTurnStart(appContext);
  const hook = delivery.sessionStartHook(delivered, digest).hooks[0]!;
  const sessionStart = (source: SessionStartHookInput["source"] = "compact") =>
    hook(
      {
        hook_event_name: "SessionStart",
        source,
        session_id: "native-thread",
        transcript_path: "/transcript.jsonl",
        cwd: "/workspace",
      },
      undefined,
      { signal: new AbortController().signal },
    );
  const boundary = (current = delivered) => {
    current.clear();
    delivery.onCompactBoundary(current);
  };
  return { delivery, delivered, sessionStart, boundary };
}

describe("Claude thread-facts compact delivery", () => {
  it("delivers only the thread-facts card and records the digest of its original text", async () => {
    const { delivered, sessionStart } = setup([mcpNote, similarKey, facts]);
    delivered.set("mcp_app_item-1", "existing-note-digest");

    expect(await sessionStart()).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: wrappedFacts },
    });
    expect(delivered).toEqual(
      new Map([
        ["mcp_app_item-1", "existing-note-digest"],
        ["rucode_thread_facts", factsDigest],
      ]),
    );
  });

  it("wraps a present entry with empty text", async () => {
    const { delivered, sessionStart } = setup([{ key: "rucode_thread_facts", text: "" }]);

    expect(await sessionStart()).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: "<external_rucode_thread_facts></external_rucode_thread_facts>",
      },
    });
    expect(delivered).toEqual(new Map([["rucode_thread_facts", "digest:"]]));
  });

  it.each(["startup", "resume", "clear", "fork"] as const)(
    "ignores the %s source without recording a pending delivery",
    async (source) => {
      const { delivered, sessionStart, boundary } = setup([facts]);
      delivered.set("mcp_app_item-1", "existing-note-digest");

      expect(await sessionStart(source)).toEqual({});
      expect(delivered).toEqual(new Map([["mcp_app_item-1", "existing-note-digest"]]));
      boundary();
      expect(delivered).toEqual(new Map());
    },
  );

  it.each([
    { name: "omitted", context: undefined },
    { name: "empty", context: [] },
    { name: "MCP-only", context: [mcpNote] },
    { name: "similarly keyed", context: [similarKey] },
  ])("ignores $name app context", async ({ context }) => {
    const { delivered, sessionStart, boundary } = setup(context);

    expect(await sessionStart()).toEqual({});
    expect(delivered).toEqual(new Map());
    boundary();
    expect(delivered).toEqual(new Map());
  });

  it("records delivery after a boundary clears the prior digests", async () => {
    const { delivered, sessionStart, boundary } = setup([facts]);
    delivered.set("mcp_app_item-1", "existing-note-digest");

    boundary();
    await sessionStart();

    expect(delivered).toEqual(new Map([["rucode_thread_facts", factsDigest]]));
  });

  it("restores the hook delivery once after a boundary replaces the original map", async () => {
    const { sessionStart, boundary } = setup([facts]);
    await sessionStart();
    const afterBoundary = new Map([["mcp_app_item-1", "existing-note-digest"]]);
    boundary(afterBoundary);
    expect(afterBoundary).toEqual(new Map([["rucode_thread_facts", factsDigest]]));

    boundary(afterBoundary);
    expect(afterBoundary).toEqual(new Map());
  });

  it("never accumulates multiple deliveries for duplicate compact callbacks", async () => {
    const { delivered, sessionStart, boundary } = setup([facts]);
    const output = {
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: wrappedFacts },
    };

    expect(await Promise.all([sessionStart(), sessionStart()])).toEqual([output, output]);
    boundary();
    expect(delivered).toEqual(new Map([["rucode_thread_facts", factsDigest]]));
    boundary();
    expect(delivered).toEqual(new Map());
  });

  it("drops the prior turn's pending delivery and uses the new card", async () => {
    const { delivery, delivered, sessionStart, boundary } = setup([facts]);
    await sessionStart();
    delivery.onTurnStart([
      {
        key: "rucode_thread_facts",
        text: "RuCode thread facts (current as of this message):\nIssues: PROJ-42",
      },
    ]);
    boundary();
    expect(delivered).toEqual(new Map());

    expect(await sessionStart()).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext:
          "<external_rucode_thread_facts>RuCode thread facts (current as of this message):\nIssues: PROJ-42</external_rucode_thread_facts>",
      },
    });
    expect(delivered).toEqual(
      new Map([
        [
          "rucode_thread_facts",
          "digest:RuCode thread facts (current as of this message):\nIssues: PROJ-42",
        ],
      ]),
    );
  });

  it("forgets a previous card when the next turn carries no entry", async () => {
    const { delivery, delivered, sessionStart, boundary } = setup([facts]);
    await sessionStart();
    delivery.onTurnStart(undefined);
    boundary();

    expect(await sessionStart()).toEqual({});
    expect(delivered).toEqual(new Map());
  });

  it("ignores other hook events", async () => {
    const delivery = makeThreadFactsCompactDelivery();
    delivery.onTurnStart([facts]);
    const delivered = new Map<string, string>();
    const hook = delivery.sessionStartHook(delivered, digest).hooks[0]!;

    expect(
      await hook(
        {
          hook_event_name: "Stop",
          stop_hook_active: false,
          session_id: "native-thread",
          transcript_path: "/transcript.jsonl",
          cwd: "/workspace",
        },
        undefined,
        { signal: new AbortController().signal },
      ),
    ).toEqual({});
    expect(delivered).toEqual(new Map());
  });
});
