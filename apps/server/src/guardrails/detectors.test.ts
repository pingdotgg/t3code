import { expect, it } from "@effect/vitest";
import { createTwoFilesPatch } from "diff";
import { detect } from "./detectors.ts";
import { trace } from "./attribution.ts";

const patch = (path: string, ...lines: string[]) =>
  createTwoFilesPatch("/dev/null", "b/" + path, "", lines.join("\n") + "\n");

it("tracks new-line positions and unique defensive lines across the five categories", () => {
  const diff =
    patch(
      "api-guardrail.test.ts",
      "const text = fs.promises.readFile('src/report.ts');",
      "assert.deepEqual(Object.keys(reply).sort(), ['a']);",
      "expect(sql).toMatch(/select/);",
      "expect(sql).toMatch(/where/);",
    ) +
    patch(
      "read.ts",
      "if (roster.truncated) {",
      "  return ServiceUnavailable();",
      "}",
      "if (ids.some(id => !known.has(id))) throw new Error('unknown');",
      "if (actor.viewAs) return denied();",
      "reason: z.string().min(1),",
      "if (piiProblem(comment)) return invalid();",
      "if (approved) throw new Error('already approved');",
      "catch (err) {",
      "  log.warn('request failed');",
      "}",
      "if (ageDays > 180) return null;",
      "if (score < 3) return 'low';",
      "total = incomplete ? 0 : total;",
    );
  const result = detect(diff, {}, {});
  expect(result.summaryByCategory).toEqual({
    code_police_test: 5,
    fail_closed_trap: 2,
    unasked_friction: 4,
    blind_logging: 1,
    silent_suppression: 3,
  });
  expect(result.defensiveLineRatio).toBe(14 / 18);
  expect(result.findings).toContainEqual(expect.objectContaining({ id: "lost-error", line: 10 }));
  const short = detect(diff, {}, { maxFindings: 1 });
  expect(short.truncated).toBe(true);
  expect(short.findings).toHaveLength(1);
  expect(short.summaryByCategory).toEqual(result.summaryByCategory);
  const long = detect(patch("min.js", "x".repeat(3000)), {}, {});
  expect(long.truncated).toBe(true);
  expect(long.warnings).toHaveLength(1);
});

it("ignores deleted friction, context-only pins, optional validation and normal error logging", () => {
  const existing = "expect(Object.keys(data).sort()).toEqual(['a']);\n";
  const diff =
    createTwoFilesPatch(
      "a/foo-guard.test.ts",
      "b/foo-guard.test.ts",
      existing + "readFile('src/old.js');\n",
      existing + "readFile('fixtures/input.json');\n",
    ) +
    patch(
      "service.ts",
      "reason: z.string().optional(),",
      "catch (e) { log.warn('failed', e.message); }",
      "return {ok: true, truncated: true};",
    );
  expect(detect(diff, {}, {}).findings).toEqual([]);
});

it("preserves removed isolation and separates money, migration and delivery evidence", () => {
  const diff =
    createTwoFilesPatch("a/account.ts", "b/account.ts", "authorize(user);\n", "") +
    patch("billing/charges.ts", "idempotencyKey: z.string().min(8)") +
    patch("migrate.sql", "ALTER TABLE users DROP COLUMN active;") +
    patch("out.ts", "sendEmail(recipient);") +
    patch("flag.ts", "if (featureFlag) sendWebhook();") +
    patch("internal/main.go", "private()") +
    patch("skip/legacy.ts", "requireAuth();");
  const result = detect(diff, { protectedPaths: ["internal"], ignorePaths: ["skip"] }, {});
  expect(result.findings).toEqual([]);
  expect(result.protectedHits.map((h) => h.path)).toEqual([
    "account.ts",
    "billing/charges.ts",
    "migrate.sql",
    "out.ts",
    "internal/main.go",
  ]);
  expect(result.protectedHits.every((h) => h.disposition === "keep_verify")).toBe(true);
});

it("distinguishes agent evidence from speculation and checks for balancing review guidance", () => {
  const result = trace(
    { threadIds: ["a"], keywords: ["reason"] },
    new Map([
      ["skills/review/SKILL.md", "Always check security and edge cases."],
      ["skills/balanced/SKILL.md", "Review security. Avoid over-engineering."],
    ]),
    new Set(),
    [
      {
        threadId: "a",
        messageId: "m",
        reviewer: false,
        text: "I added a reason validator.\nAGENTS.md requires a reason.\nI copied the reason check.\nWhat is the reason?",
      },
      { threadId: "b", messageId: "n", reviewer: true, text: "Please add a required reason." },
    ],
    [],
  );
  expect(result.summaryBySurface).toMatchObject({ review_skill: 1, thread_history: 4 });
  expect(new Set(result.causes.flatMap((c) => (c.provenance ? [c.provenance] : [])))).toEqual(
    new Set(["instruction_triggered", "precedent_copied", "reviewer_demanded", "author_invented"]),
  );
});
