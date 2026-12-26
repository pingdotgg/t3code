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
  ["merge request !9", "team/app", "gitlab/team/app", "gitlab/team/app/-/merge_requests/9"],
  [
    "merge request other/lib!9",
    "team/app",
    "gitlab/other/lib",
    "gitlab/other/lib/-/merge_requests/9",
  ],
  // An issue is named like the issues of the checkout it is read from.
  ["issue #5", "team/app", "team/app", "gitlab/team/app/-/issues/5"],
  ["issue other/lib#5", "team/app", "other/lib", "gitlab/other/lib/-/issues/5"],
  ["issue other/lib#5", "gitlab/team/app", "gitlab/other/lib", "gitlab/other/lib/-/issues/5"],
  // `gitlab/team/lib` alone is the web name of `team/lib`.
  [
    "issue gitlab/team/lib#5",
    "team/app",
    "gitlab/gitlab/team/lib",
    "gitlab/gitlab/team/lib/-/issues/5",
  ],
])("links a mention of %s, read from %s, below the server's path", (detail, scope, name, path) => {
  const event = { id: "1", kind: "referenced", actor: null, createdAt: "", detail } as const;
  const issueUrl = "https://code.example.com/gitlab/team/app/-/issues/1";
  expect(withMentionReference(event, issueUrl, "team/app", scope).reference).toMatchObject({
    repository: name,
    url: `https://code.example.com/${path}`,
  });
});
