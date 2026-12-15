import { describe, expect, it } from "vite-plus/test";

import { ciFromStatusCheckRollup, deriveMergeQueue, parseLatestGateComment } from "./pr-gates.ts";

describe("factory PR gates", () => {
  it("uses the latest exact convention comment and normalizes unknown values", () => {
    const gates = parseLatestGateComment(
      [
        {
          createdAt: "2026-12-15T12:00:00Z",
          body: "factory-gates: builder=claude reviewer=claude verdict=PASS security=PASS design=PASS qa=PASS spine=yes",
          author: { login: "Rla102277" },
        },
        {
          createdAt: "2026-12-15T13:00:00Z",
          body: [
            "free text is ignored",
            "factory-gates: builder=unknown reviewer=opencode verdict=MAYBE security=NA design=NA qa=NA spine=maybe",
          ].join("\n"),
          author: { login: "rla102277" },
        },
      ],
      "Rla102277",
    );
    expect(gates).toEqual({
      builder: null,
      reviewer: "opencode",
      verdict: "pending",
      security: "not-needed",
      design: "not-needed",
      qa: "not-needed",
      spine: false,
      sameFamily: null,
    });
  });

  it("normalizes antigravity Claude as the Claude family", () => {
    const gates = parseLatestGateComment(
      [
        {
          body: "factory-gates: builder=antigravity-claude reviewer=claude verdict=PASS security=NA design=PASS qa=PASS spine=no",
          author: { login: "Rla102277" },
        },
      ],
      "rla102277",
    );
    expect(gates?.sameFamily).toBe(true);
  });

  it("treats lowercase gate values as pending", () => {
    const gates = parseLatestGateComment(
      [
        {
          body: "factory-gates: builder=claude reviewer=grok verdict=pass security=pass design=pass qa=na spine=no",
          author: { login: "Rla102277" },
        },
      ],
      "Rla102277",
    );
    expect(gates).toEqual({
      builder: "claude",
      reviewer: "grok",
      verdict: "pending",
      security: "pending",
      design: "pending",
      qa: "pending",
      spine: false,
      sameFamily: false,
    });
  });

  it("treats uppercase spine values as false", () => {
    const gates = parseLatestGateComment(
      [
        {
          body: "factory-gates: builder=claude reviewer=grok verdict=PASS security=PASS design=PASS qa=PASS spine=YES",
          author: { login: "Rla102277" },
        },
      ],
      "Rla102277",
    );
    expect(gates?.spine).toBe(false);
  });

  it("ignores minimized and forged comments", () => {
    const gates = parseLatestGateComment(
      [
        {
          createdAt: "2026-12-15T12:00:00Z",
          body: "factory-gates: builder=claude reviewer=grok verdict=FAIL security=BLOCK design=PASS qa=PASS spine=no",
          author: { login: "Rla102277" },
        },
        {
          createdAt: "2026-12-15T14:00:00Z",
          body: "factory-gates: builder=claude reviewer=grok verdict=PASS security=PASS design=PASS qa=PASS spine=no",
          author: { login: "different-user" },
          authorAssociation: "NONE",
        },
        {
          createdAt: "2026-12-15T15:00:00Z",
          body: "factory-gates: builder=claude reviewer=grok verdict=PASS security=PASS design=PASS qa=PASS spine=no",
          author: { login: "Rla102277" },
          isMinimized: true,
        },
      ],
      "Rla102277",
    );
    expect(gates?.verdict).toBe("fail");
    expect(gates?.security).toBe("block");
  });

  it("does not store free text and derives CI from rollups", () => {
    expect(
      parseLatestGateComment([{ body: "builder=claude reviewer=grok" }], "Rla102277"),
    ).toBeNull();
    expect(ciFromStatusCheckRollup(null)).toBe("none");
    expect(ciFromStatusCheckRollup({ contexts: [{ conclusion: "SUCCESS" }] })).toBe("passing");
    expect(ciFromStatusCheckRollup({ contexts: [{ conclusion: "FAILURE" }] })).toBe("failing");
    expect(ciFromStatusCheckRollup({ contexts: [{ status: "IN_PROGRESS" }] })).toBe("pending");
    expect(ciFromStatusCheckRollup({ contexts: [{ conclusion: "" }] })).toBe("pending");
  });

  it("puts passing gates first, oldest first, and stops on failures", () => {
    const queue = deriveMergeQueue([
      {
        project: "synthetic-almanac",
        number: 2,
        createdAt: 20,
        ci: "none",
      },
      {
        project: "synthetic-almanac",
        number: 1,
        createdAt: 10,
        ci: "passing",
        gates: { verdict: "pass", security: "pass", design: "pass", qa: "pass" },
      },
    ]);
    expect(queue.entries).toEqual([
      { project: "synthetic-almanac", number: 1 },
      { project: "synthetic-almanac", number: 2 },
    ]);
    expect(queue.state).toBe("moving");
  });

  it("requires security pass and blocks same-family spine reviews", () => {
    const naSpine = deriveMergeQueue([
      {
        project: "synthetic-almanac",
        number: 1,
        createdAt: 20,
        gates: {
          verdict: "pass",
          security: "pass",
          design: "pass",
          qa: "pass",
          spine: false,
          sameFamily: false,
        },
      },
      {
        project: "synthetic-almanac",
        number: 2,
        createdAt: 10,
        gates: {
          verdict: "pass",
          security: "not-needed",
          design: "pass",
          qa: "pass",
          spine: true,
          sameFamily: false,
        },
      },
    ]);
    expect(naSpine.entries.map((entry) => entry.number)).toEqual([1, 2]);
    expect(naSpine.state).toBe("stopped");

    const sameFamily = deriveMergeQueue([
      {
        project: "synthetic-almanac",
        number: 2,
        createdAt: 10,
        gates: {
          verdict: "pass",
          security: "pass",
          design: "pass",
          qa: "pass",
          spine: false,
          sameFamily: true,
        },
      },
    ]);
    expect(sameFamily.entries).toEqual([{ project: "synthetic-almanac", number: 2 }]);
    expect(sameFamily.state).toBe("stopped");
  });

  it("excludes drafts and caps merge queue entries", () => {
    const queue = deriveMergeQueue([
      ...Array.from({ length: 55 }, (_, index) => ({
        project: "synthetic-almanac",
        number: index + 1,
        createdAt: index,
        gates: {
          verdict: "pass" as const,
          security: "pass" as const,
          design: "pass" as const,
          qa: "pass" as const,
          spine: false,
          sameFamily: false,
        },
      })),
      {
        project: "synthetic-almanac",
        number: 56,
        createdAt: -1,
        draft: true,
        gates: {
          verdict: "pass" as const,
          security: "pass" as const,
          design: "pass" as const,
          qa: "pass" as const,
          spine: false,
          sameFamily: false,
        },
      },
    ]);
    expect(queue.entries).toHaveLength(50);
    expect(queue.entries.some((entry) => entry.number === 56)).toBe(false);
    expect(queue.omitted).toBe(5);
  });
});
