import { describe, expect, it } from "@effect/vitest";

import { buildProof, readSide } from "./prove-scenario.ts";

const report = (
  exitCode: number,
  error?: { code: string; message: string },
  status = error ? "failed" : "passed",
) => ({
  run: {
    results: [
      { titlePath: ["Another scenario the run did not select"], attempts: [] },
      {
        titlePath: ["Tab reaches the submit button"],
        attempts: [
          {
            status,
            steps: [
              { api: "app.open", label: "/pair#token=secret", status: "passed" },
              { api: "expect.toBeFocused", label: "Continue", status: error ? "failed" : "passed" },
            ],
            ...(error === undefined ? {} : { error }),
            artifacts: [
              { kind: "screenshot", path: "tab/attempt-1/screenshots/001-after-tab.png" },
              { kind: "video", path: "tab/attempt-1/video/video.webm" },
            ],
          },
        ],
      },
    ],
  },
});

const passed = report(0);
const failed = report(1, { code: "ASSERTION_FAILED", message: "expected: focused" });
// The control the scenario clicks is missing: the scenario is broken, the bug is not shown.
const brokenScenario = report(1, { code: "LOCATOR_NOT_FOUND", message: "no node" });

describe("prove-scenario", () => {
  it.each([
    { base: failed, head: passed, failsOnBase: true, passesOnHead: true, verdict: /^Proven/ },
    // A "fix" for behavior that never happens: the scenario must fail before it can prove.
    {
      base: passed,
      head: passed,
      failsOnBase: false,
      passesOnHead: true,
      verdict: /passes on base/,
    },
    { base: failed, head: failed, failsOnBase: true, passesOnHead: false, verdict: /still fails/ },
    {
      base: brokenScenario,
      head: passed,
      failsOnBase: false,
      passesOnHead: true,
      verdict: /could not run on base/,
    },
  ])("reports $verdict", (row) => {
    const proof = buildProof(
      readSide("aaaaaaaaaaaa", "/out/base/results", row.base),
      readSide("bbbbbbbbbbbb", "/out/head/results", row.head),
      (path) => path,
    );
    expect(proof).toMatchObject({ failsOnBase: row.failsOnBase, passesOnHead: row.passesOnHead });
    expect(proof.verdict).toMatch(row.verdict);
  });

  it("keeps the whole screenshot link inside its table cell", () => {
    const proof = buildProof(
      readSide("aaaaaaaaaaaa", "/out/base/results", failed),
      readSide("bbbbbbbbbbbb", "/out/head/results", passed),
      () => "shots/after tab (1)|2.png",
    );
    expect(proof.markdown).toContain(
      "| after tab | ![Base aaaaaaaaaa: after tab](<shots/after tab (1)%7C2.png>) |",
    );
  });
});
