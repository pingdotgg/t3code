import { assert, it } from "@effect/vitest";

import { markRequiredForgejoChecks } from "./forgejoRequiredChecks.ts";

const required = (pattern: string, name: string) =>
  markRequiredForgejoChecks([{ name, status: "success", description: null, url: null }], {
    enable_status_check: true,
    status_check_contexts: [pattern],
  }).map((check) => [check.name, check.required]);

it.each([
  ["ci/{build,test/{unit,e2e}}", "ci/test/e2e", true],
  ["ci/{build,test/{unit,e2e}}", "ci/test", false],
  ["ci/{build", "ci/build", true],
  ["ci/[!a-c]*", "ci/deploy", true],
  ["ci/[!a-c]*", "ci/build", false],
  ["ci/\\{x,y\\}\\*", "ci/{x,y}*", true],
  ["ci/\\{x,y\\}\\*", "ci/x", false],
  ["deploy, }", "deploy, }", true],
] as const)("pattern %s matching %s marks it required: %s", (pattern, name, matches) => {
  assert.deepStrictEqual(
    required(pattern, name),
    matches
      ? [[name, true]]
      : [
          [name, undefined],
          [pattern, true],
        ],
  );
});

// Forgejo skips a context gobwas/glob cannot compile, so it neither marks nor gates.
it.each(["ci/[a-zA-Z]", "ci/[]", "ci/[z-a]", "ci/[abc"])("ignores uncompilable %s", (pattern) => {
  assert.deepStrictEqual(required(pattern, "ci/a"), [["ci/a", undefined]]);
});

it.each(["x{}y", "x{,}y", "x{{,},}y", "x{a,}{b,}y", "ci/build{,-beta}", "ci/{a,"])(
  "keeps ambiguous empty alternative %s pending and every check gating",
  (pattern) => {
    const checks = [
      { name: "ci/build", status: "pending", description: null, url: null },
      { name: "ci/build-beta", status: "success", description: null, url: null },
    ] as const;
    assert.deepStrictEqual(
      markRequiredForgejoChecks(checks, {
        enable_status_check: true,
        status_check_contexts: ["ci/build-*", pattern],
      }),
      [
        ...checks,
        {
          name: pattern,
          status: "pending",
          description: "Required check pattern cannot be evaluated.",
          url: null,
        },
      ],
    );
  },
);
