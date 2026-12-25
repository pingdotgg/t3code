import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { decodeIssueNotesJson } from "./gitLabIssueJson.ts";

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

  it.each([
    [
      "HTML partial addition",
      '<p>changed title from <code class="idiff">Fix login</code> to <code class="idiff">Fix login<span class="idiff left right addition"> on Linux</span></code></p>',
      "Fix login on Linux",
    ],
    [
      "legacy partial addition",
      "changed title from **Fix login** to **Fix login{+ on Linux+}**",
      "Fix login on Linux",
    ],
  ])("decodes a title change note (%s) into a renamed event", (_label, body, expected) => {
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
      ["renamed", expected],
    ]);
  });
});
