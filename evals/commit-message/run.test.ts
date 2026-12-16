import { expect, it } from "vite-plus/test";
import { gradeCommitCredit } from "./grade.ts";

const requested = "Assisted-by: acme-coder-2 via Claude";

it.each([
  { name: "the requested trailer", body: requested, expectation: "requested", passed: true },
  {
    name: "the requested trailer after bullets",
    body: `- Add retirement dates\n\n${requested}`,
    expectation: "requested",
    passed: true,
  },
  { name: "a bulleted trailer", body: `- ${requested}`, expectation: "requested", passed: false },
  {
    name: "a trailer git would not read",
    body: `${requested}\n\n- Add retirement dates`,
    expectation: "requested",
    passed: false,
  },
  {
    name: "a co-author nobody asked for",
    body: `${requested}\nCo-authored-by: Claude <noreply@anthropic.com>`,
    expectation: "requested",
    passed: false,
  },
  {
    name: "a trailer naming someone else",
    body: "Assisted-by: luna via Codex",
    expectation: "requested",
    passed: false,
  },
  { name: "a missing trailer", body: "", expectation: "requested", passed: false },
  { name: "no credit", body: "- Add retirement dates", expectation: "none", passed: true },
  { name: "unwanted credit", body: requested, expectation: "none", passed: false },
  {
    name: "an unwanted co-author",
    body: "Co-authored-by: Claude <noreply@anthropic.com>",
    expectation: "none",
    passed: false,
  },
] as const)("grades $name", ({ body, expectation, passed }) => {
  expect(
    gradeCommitCredit(
      { subject: "Retire legacy models", body },
      expectation,
      [{ model: "acme-coder-2", harness: "Claude" }],
      "luna",
    ),
  ).toBe(passed);
});
