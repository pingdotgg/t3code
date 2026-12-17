import { assert, describe, it } from "@effect/vitest";

import { renderComment, textMarker } from "./JiraAgentComments.ts";
import {
  FINAL_LIMIT,
  STATUS_MIN_GAP_MS,
  errorSpec,
  finalSpec,
  hashSpec,
  infoSpec,
  planMirror,
  planStatus,
  questionSpec,
  statusSpec,
  stoppedSpec,
} from "./mirrorPlan.ts";

const status = (state: "working" | "done" = "working") =>
  statusSpec({
    issueKey: "ENG-1",
    state,
    kind: "thread",
    openUrl: null,
    plan: [{ content: "Read the code", status: "inProgress" }],
    prUrls: [],
  });

describe("planStatus", () => {
  it("creates the status comment first, then edits at most once per gap, then flushes", () => {
    const first = planStatus({ key: "status:0", spec: status(), row: null, now: 0, final: false });
    assert.strictEqual(first.op, "create");

    const row = { lastEditedAt: 1_000, lastBodyHash: hashSpec(status()) };
    const changed = status("done");
    const soon = planStatus({ key: "status:0", spec: changed, row, now: 2_000, final: false });
    assert.deepStrictEqual(
      { op: soon.op, retryAt: soon.op === "skip" ? soon.retryAt : null },
      { op: "skip", retryAt: 1_000 + STATUS_MIN_GAP_MS },
    );

    const later = planStatus({
      key: "status:0",
      spec: changed,
      row,
      now: 1_000 + STATUS_MIN_GAP_MS,
      final: false,
    });
    assert.strictEqual(later.op, "edit");

    const flushed = planStatus({ key: "status:0", spec: changed, row, now: 2_000, final: true });
    assert.strictEqual(flushed.op, "edit");

    const same = planStatus({ key: "status:0", spec: status(), row, now: 99_000, final: true });
    assert.deepInclude(same, { op: "skip", reason: "unchanged" });
  });
});

describe("planMirror", () => {
  it("lists the status first and only the owed comments that were not posted", () => {
    const ops = planMirror({
      now: 0,
      final: false,
      statusKey: "status:0",
      status: status(),
      statusRow: null,
      items: [
        { key: "final:a", spec: finalSpec("Done.", null) },
        { key: "final:b", spec: finalSpec("Again.", null) },
      ],
      mirrored: (key) => key === "final:a",
    });
    assert.deepStrictEqual(
      ops.map((op) => `${op.op}:${op.key}`),
      ["create:status:0", "create:final:b"],
    );
  });
});

describe("comment texts", () => {
  it("numbers a question's options and mentions the person who started the work", () => {
    const spec = questionSpec({
      body: "Which pipeline?",
      options: [{ label: "Review" }, { label: "Chat instead" }],
      openUrl: "https://j4.example.com/t/1",
    });
    assert.isTrue(spec.mention);
    assert.include(spec.markdown, "1. Review\n2. Chat instead");
    assert.include(spec.markdown, "Reply with the number");
    assert.include(spec.markdown, "[Open in J4 Code](https://j4.example.com/t/1)");
  });

  it("cuts a final answer at 8,000 characters and keeps the J4 link", () => {
    const spec = finalSpec("x".repeat(FINAL_LIMIT * 2), "https://j4.example.com/t/1");
    assert.isBelow(spec.markdown.length, FINAL_LIMIT + 200);
    assert.include(spec.markdown, "[Open in J4 Code](https://j4.example.com/t/1)");
  });

  it("writes error and stop comments under the J4 header", () => {
    assert.include(errorSpec("It broke.", null).markdown, "It broke.");
    assert.isTrue(stoppedSpec("Stopped from Jira.").markdown.startsWith("**J4 Code**"));
    assert.isFalse(infoSpec("Hello").mention);
  });

  it("lists pull requests and plan steps in the status comment", () => {
    const spec = statusSpec({
      issueKey: "ENG-1",
      state: "done",
      kind: "pipeline",
      openUrl: null,
      plan: [{ content: "Review", status: "completed" }],
      prUrls: ["https://github.com/acme/app/pull/7"],
    });
    assert.include(spec.markdown, "Steps");
    assert.include(spec.markdown, "Pull request: https://github.com/acme/app/pull/7");
  });
});

describe("renderComment", () => {
  const spec = questionSpec({ body: "Pick one", options: [{ label: "A" }], openUrl: null });
  const mention = { id: "user-1", name: "Ada" };

  it("writes ADF on Cloud, with a mention node after the header", () => {
    const doc = renderComment(spec, { dataCenter: false, mention });
    assert.isObject(doc);
    const blocks = (
      doc as unknown as { content: ReadonlyArray<{ type: string; content?: unknown[] }> }
    ).content;
    assert.deepInclude(blocks[1]?.content?.[0], {
      type: "mention",
      attrs: { id: "user-1", text: "@Ada" },
    });
  });

  it("writes wiki markup on Data Center, with the username and the outbox marker", () => {
    const text = renderComment(spec, { dataCenter: true, mention, markerId: "m-1" });
    assert.isString(text);
    assert.include(text as string, "[~user-1]");
    assert.isTrue((text as string).endsWith(textMarker("m-1")));
  });

  it("leaves the mention out when the spec does not ask for one", () => {
    const text = renderComment(finalSpec("Done.", null), { dataCenter: true, mention });
    assert.notInclude(text as string, "[~user-1]");
  });
});
