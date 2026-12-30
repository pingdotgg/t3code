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
    code_police_test: 4,
    fail_closed_trap: 2,
    unasked_friction: 4,
    blind_logging: 1,
    silent_suppression: 2,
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

it("groups only related SQL and prose pins, with high-confidence groups first", () => {
  const result = detect(
    patch(
      "api.ts",
      "if (score < 0.5) return null;",
      "if(p.count > 0) return null;",
      "reason: z",
      "  .string()",
      "  .min(1),",
      "trigger: z.literal('task'),",
      "role: Schema.Literal('system'),",
      "op: z.literal('insert'),",
    ) +
      patch(
        "policy.test.js",
        "assert.match(sql,/select/);",
        "assert.match(sql,/where/);",
        "assert.doesNotMatch(copy, /\\d/);",
      ) +
      patch(
        "view.test.tsx",
        "assert.match(html,/text/);",
        "expect(screen).toContain('text');",
        "expect(document.querySelector('h1')).toMatch(/hey/);",
      ),
    {},
    {},
  );
  expect(result.findings.map((f) => [f.id, f.occurrences])).toEqual([
    ["required-input", 1],
    ["actor-lock", 2],
    ["string-pins", 2],
    ["negative-regex-pin", 1],
    ["threshold", 1],
  ]);
  expect(result.findings[1]).toMatchObject({ line: 6, endLine: 7, confidence: "high" });
  expect(result.findings.at(-1)?.confidence).toBe("low");
});
it("keeps every boundary direction and prefers real calls over examples or declarations", () => {
  const result = detect(
    createTwoFilesPatch(
      "a/live.ts",
      "b/live.ts",
      "authorize(user);\n",
      [
        "// requireAuth()",
        "import { authorize } from 'auth';",
        "const dryRun = flags.enabled;",
        "authorize(user); await deps.getMailer().send(invoice);",
        'curl -H "Authorization: token"',
      ].join("\n") + "\n",
    ) +
      patch("a.md", "sendEmail();") +
      patch("a.test.ts", "sendEmail();") +
      patch("manual.txt", "# note") +
      [
        "mailer().send()",
        "client.sendEmail()",
        "sgMail.send()",
        "resend.emails.send()",
        "emailCustomers()",
      ]
        .map((call, i) => patch(i + ".ts", call))
        .join(""),
    { protectedPaths: ["manual.txt"] },
    {},
  );
  expect(
    result.protectedHits.filter((h) => h.path === "live.ts").map((h) => [h.change, h.line]),
  ).toEqual([
    ["removed", 1],
    ["added", 4],
    ["added", 4],
  ]);
  expect(result.protectedHits.filter((h) => h.reason.startsWith("External"))).toHaveLength(6);
  expect(result.protectedHits).toHaveLength(9);
});
it("checks modified guard entries and immediate read arguments without borrowing nearby imports", () => {
  const result = detect(
    createTwoFilesPatch(
      "a/new-guard.test.ts",
      "b/new-guard.test.ts",
      "const rules = [\n];\n",
      "const rules = [\n /blocked/,\n];\n",
    ) +
      patch(
        "simple-guard.test.ts",
        "import './foo.ts';",
        "readFileSync('fixtures/a.json');",
        "const filename = 'src/api.ts';",
        "readFileSync(filename);",
      ),
    {},
    {},
    new Set(["simple-guard.ts"]),
  );
  expect(result.findings.map((f) => [f.id, f.line, f.occurrences])).toEqual([
    ["no-guard-test-files", 2, 1],
    ["no-source-scraping-tests", 4, 1],
  ]);
});
it("links observed activity and wrapped clauses without matching permission, substring or unrelated balancing text", () => {
  const result = trace(
    {
      threadIds: ["t"],
      findingRefs: [{ path: "a.ts", line: 1, id: "custom", excerpt: "if(checkToken(ctx))" }],
    },
    new Map([
      [
        "GEMINI.md",
        "- You don't need approval.\n- Always consult the catalog or dialog.\n- You must never skip\n  checkToken.",
      ],
      [
        "skills/review/SKILL.md",
        "# Security\nCheck security.\nVerify edge cases.\n# Scope\nAvoid overengineering.",
      ],
    ]),
    new Set(["GEMINI.md"]),
    [{ threadId: "t", messageId: "a", text: "cat GEMINI.md", observed: true, reviewer: false }],
    [],
  );
  expect(result.summaryBySurface).toMatchObject({
    instructions: 1,
    review_skill: 2,
    thread_history: 1,
  });
  expect(result.causes[0]).toMatchObject({ line: 3, matchedTerms: ["checktoken"] });
  expect(result.causes.find((c) => c.threadId)?.path).toBe("activity/a");
});
