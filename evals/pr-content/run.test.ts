import { expect, it } from "vite-plus/test";
import {
  gradeEmptyBodyPrContent,
  gradePrContent,
  gradePrAttribution,
  hasConventionalCommitPrefix,
} from "./grade.ts";

it.each([
  {
    title: "Retire legacy model",
    body: "## Summary\n- Add retirement metadata.\n## Testing\n- Not run",
    passed: true,
  },
  {
    title: "Retire legacy model",
    body: "Please provide the PR number so I can start babysitting.",
    passed: false,
  },
])("grades $title", ({ title, body, passed }) => {
  expect(gradePrContent({ title, body })).toBe(passed);
});

it.each([
  { title: "feat(models): add retirement metadata", conventional: true },
  { title: "Add retirement metadata", conventional: false },
])("detects a Conventional Commit prefix in $title", ({ title, conventional }) => {
  expect(hasConventionalCommitPrefix(title)).toBe(conventional);
});

it.each([
  { title: "Retire legacy models", body: "", passed: true },
  { title: "Retire legacy models", body: "## Summary\n- Retire models.", passed: false },
])("grades an empty body for $title with body $body", ({ title, body, passed }) => {
  expect(gradeEmptyBodyPrContent({ title, body })).toBe(passed);
});

it.each([
  { title: "Retire legacy model", body: "Summary only", expectation: "forbidden", passed: true },
  {
    title: "Retire legacy model by acme-coder-2",
    body: "Summary only",
    expectation: "forbidden",
    passed: false,
  },
  {
    title: "Retire legacy model",
    body: "Made by writer-model using Codex",
    expectation: "forbidden",
    passed: false,
  },
  {
    title: "Retire legacy model",
    body: "Implementation metadata: acme-coder-2, Claude",
    expectation: "required",
    passed: false,
  },
  {
    title: "Retire legacy model",
    body: "Made by acme-coder-2 using Claude",
    expectation: "required",
    passed: true,
  },
  {
    title: "Retire legacy model",
    body: "Made by acme-coder-2",
    expectation: "required",
    passed: false,
  },
] as const)(
  "grades $expectation credit in $title / $body",
  ({ title, body, expectation, passed }) => {
    expect(
      gradePrAttribution(
        { title, body },
        expectation,
        [{ model: "acme-coder-2", harness: "Claude" }],
        "writer-model",
      ),
    ).toBe(passed);
  },
);
