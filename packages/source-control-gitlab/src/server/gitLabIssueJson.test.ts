import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { decodeIssueNotesJson, withMentionReference } from "./gitLabIssueJson.ts";

describe("decodeIssueNotesJson", () => {
  it.each([
    [
      "title change with HTML partial addition",
      '<p>changed title from <code class="idiff">Fix login</code> to <code class="idiff">Fix login<span class="idiff left right addition"> on Linux</span></code></p>',
      "renamed",
      "Fix login on Linux",
    ],
    [
      "title change with legacy partial addition",
      "changed title from **Fix login** to **Fix login{+ on Linux+}**",
      "renamed",
      "Fix login on Linux",
    ],
    [
      "reassignment note",
      "assigned to @bob and unassigned @alice",
      "assigned",
      "bob and unassigned alice",
    ],
  ])("decodes a %s into an event", (_label, body, kind, expected) => {
    const decoded = decodeIssueNotesJson(
      JSON.stringify([
        {
          id: 1,
          body,
          author: { username: "theo" },
          created_at: "2026-07-03T00:00:00Z",
          system: true,
        },
      ]),
    );
    expect(Result.isSuccess(decoded)).toBe(true);
    if (!Result.isSuccess(decoded)) return;
    expect(decoded.success.events.map((event) => [event.kind, event.detail])).toEqual([
      [kind, expected],
    ]);
  });
});

// GitLab writes these names without the path the server is mounted below.
it.each([
  ["merge request !9", "gitlab/team/app", "gitlab/team/app/-/merge_requests/9"],
  ["merge request other/lib!9", "gitlab/other/lib", "gitlab/other/lib/-/merge_requests/9"],
  ["issue #5", "team/app", "gitlab/team/app/-/issues/5"],
  ["issue other/lib#5", "gitlab/other/lib", "gitlab/other/lib/-/issues/5"],
])("links a mention of %s below the server's path", (detail, repository, path) => {
  const event = { id: "1", kind: "referenced", actor: null, createdAt: "", detail } as const;
  const issueUrl = "https://code.example.com/gitlab/team/app/-/issues/1";
  expect(withMentionReference(event, issueUrl, "team/app", "team/app").reference).toMatchObject({
    repository,
    url: `https://code.example.com/${path}`,
  });
});
