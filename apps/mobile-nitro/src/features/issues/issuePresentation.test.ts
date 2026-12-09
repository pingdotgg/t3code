import { describe, expect, it } from "@effect/vitest";
import type { IssueComment, IssueEvent } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";

import { issueStatus, issueTimeline } from "./issuePresentation.ts";
import { issueRichBodyDocument } from "./issueRichBodyDocument.ts";

const comment = (id: string, createdAt: string): IssueComment => ({
  id,
  author: null,
  body: id,
  createdAt,
  url: null,
});

const closed: IssueEvent = {
  id: "closed",
  kind: "closed",
  actor: null,
  createdAt: "2026-11-01T02:00:00Z",
  detail: null,
};

describe("issueTimeline", () => {
  it("interleaves events with comments and drops a comment two pages both carry", () => {
    const timeline = issueTimeline(
      { comments: [comment("b", "2026-11-01T03:00:00Z")], events: [closed] },
      mFallback,
      [comment("a", "2026-11-01T01:00:00Z"), comment("b", "2026-11-01T03:00:00Z")],
    );
    expect(
      timeline.map((entry) => (entry.kind === "comment" ? entry.comment.id : "event")),
    ).toEqual(["a", "event", "b"]);
  });
});

describe("issueStatus", () => {
  it("greys out an issue closed as not planned", () => {
    expect(issueStatus({ category: "open", name: "Open" }).tone).toBe("success");
    expect(issueStatus({ category: "closed", name: "Done", closeReason: "completed" }).tone).toBe(
      "merged",
    );
    expect(
      issueStatus({ category: "closed", name: "Not planned", closeReason: "not_planned" }).tone,
    ).toBe("muted");
  });
});

it("preserves Jira table spans and disclosure while keeping image requests on the issue RPC", () => {
  const { source, attachments } = issueRichBodyDocument(
    [
      {
        kind: "table",
        rows: [
          [
            {
              header: true,
              colSpan: 2,
              rowSpan: 1,
              blocks: [
                {
                  kind: "expand",
                  title: "Runbook <steps>",
                  blocks: [
                    {
                      kind: "markdown",
                      text: "**Check contact.** ![Tracker](https://outside.invalid/pixel)",
                    },
                    { kind: "image", attachmentId: "42", alt: "Diagram" },
                  ],
                },
              ],
            },
          ],
        ],
      },
    ],
    {
      details: "Details",
      image: "Image",
      loading: "Loading image…",
      unavailable: "Image unavailable",
    },
    {},
  );
  expect(source.html).toContain(
    '<th colspan="2" rowspan="1"><details><summary>Runbook &lt;steps&gt;</summary>',
  );
  expect(source.html).toContain("<strong>Check contact.</strong>");
  expect(source.html).toContain('<figure data-attachment="42" data-alt="Diagram">');
  expect(source.html).not.toContain("outside.invalid");
  expect([...attachments]).toEqual(["42"]);
});
