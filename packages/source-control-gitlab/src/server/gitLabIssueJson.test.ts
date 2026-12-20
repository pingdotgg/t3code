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
      "HTML several runs",
      '<p>changed title from <code class="idiff"><span class="idiff left deletion">Old</span> title <span class="idiff right deletion">v1</span></code> to <code class="idiff"><span class="idiff left addition">New</span> title <span class="idiff right addition">v2</span></code></p>',
      "renamed",
      "New title v2",
    ],
    [
      "HTML entities",
      '<p>changed title from <code class="idiff">Fix</code> to <code class="idiff">Fix<span class="idiff left right addition"> &quot;a&quot; &#39;b&#39; &amp; &lt;b&gt; &amp;lt;c&amp;gt;</span></code></p>',
      "renamed",
      `Fix "a" 'b' & <b> &lt;c&gt;`,
    ],
    [
      "title change with legacy partial addition",
      "changed title from **Fix login** to **Fix login{+ on Linux+}**",
      "renamed",
      "Fix login on Linux",
    ],
    [
      "legacy pure deletion",
      "changed title from **Fix login{- bug-}** to **Fix login**",
      "renamed",
      "Fix login",
    ],
    [
      "legacy several runs",
      "changed title from **{-Old-} title {-v1-}** to **{+New+} title {+v2+}**",
      "renamed",
      "New title v2",
    ],
    [
      "legacy title containing to",
      "changed title from **Move A to B** to **Move A to {+C+}**",
      "renamed",
      "Move A to C",
    ],
    [
      "legacy deleted run containing to",
      "changed title from **{-A ** to ** B-}** to **{+New+}**",
      "renamed",
      "New",
    ],
    [
      "legacy new title with marker text",
      "changed title from **{-A-}** to **{+{-x-}+}**",
      "renamed",
      "{-x-}",
    ],
    [
      "legacy malformed deletion runs",
      `changed title from **${"{-x-}".repeat(40)}**`,
      "renamed",
      null,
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
