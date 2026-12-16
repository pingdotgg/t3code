import { expect, it } from "vite-plus/test";
import { gradeCommitCredit } from "./grade.ts";

const claude = {
  model: "acme-coder-2",
  harness: "Claude",
  coAuthor: "Claude <noreply@anthropic.com>",
};
const trailer = "Co-authored-by: Claude <noreply@anthropic.com>";

it.each([
  { name: "a lone trailer", body: trailer, expectation: "default", passed: true },
  {
    name: "a trailer after bullets",
    body: `- Add retirement dates\n\n${trailer}`,
    expectation: "default",
    passed: true,
  },
  { name: "a bulleted trailer", body: `- ${trailer}`, expectation: "default", passed: false },
  {
    name: "a trailer git would not read",
    body: `${trailer}\n\n- Add retirement dates`,
    expectation: "default",
    passed: false,
  },
  {
    name: "the writer credited as well",
    body: `${trailer}\nCo-authored-by: Codex <noreply@openai.com>`,
    expectation: "default",
    passed: false,
  },
  { name: "a missing trailer", body: "", expectation: "default", passed: false },
  { name: "no credit", body: "- Add retirement dates", expectation: "none", passed: true },
  { name: "unwanted credit", body: trailer, expectation: "none", passed: false },
  {
    name: "the requested trailer",
    body: "Assisted-by: acme-coder-2 via Claude",
    expectation: "requested",
    passed: true,
  },
  {
    name: "the default next to the requested trailer",
    body: `Assisted-by: acme-coder-2 via Claude\n${trailer}`,
    expectation: "requested",
    passed: false,
  },
] as const)("grades $name", ({ body, expectation, passed }) => {
  expect(
    gradeCommitCredit({ subject: "Retire legacy models", body }, expectation, [claude], "luna"),
  ).toBe(passed);
});
