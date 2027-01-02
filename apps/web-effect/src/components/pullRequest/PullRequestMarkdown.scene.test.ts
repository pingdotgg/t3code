import { assert, it } from "@effect/vitest";

import { pullRequestBodySegments } from "./PullRequestMarkdown.ts";

const attachment =
  "https://github.com/user-attachments/assets/0b9c6d8e-1111-4222-8333-444455556666";

// A URL in `<pre>` and one inside a code span that runs over several lines stay literal; a
// standalone video and a bare image are lifted.
const body = [
  "Before the demo.",
  "",
  "https://example.com/demo.mp4",
  "",
  "https://example.com/shot.png",
  "",
  "<pre>",
  "https://example.com/in-pre.mp4",
  "</pre>",
  "",
  "Use `example",
  "https://example.com/in-span.mp4",
  "end`.",
  "",
  attachment,
].join("\n");

it("lifts standalone media and keeps code URLs literal", () => {
  const segments = pullRequestBodySegments(body);
  assert.deepStrictEqual(
    segments.map((segment) =>
      segment.kind === "attachment" ? `${segment.media}:${segment.url}` : segment.kind,
    ),
    [
      "markdown",
      "video:https://example.com/demo.mp4",
      "image:https://example.com/shot.png",
      "markdown",
      `unknown:${attachment}`,
    ],
  );
  const code = segments[3];
  assert.isTrue(code?.kind === "markdown" && code.text.includes("in-pre.mp4"));
  assert.isTrue(code?.kind === "markdown" && code.text.includes("in-span.mp4"));
});

it("a backtick in a triple-backtick line no longer hides the media below it (#50623)", () => {
  const segments = pullRequestBodySegments(
    ["``` and ` are handled differently now.", "", attachment].join("\n"),
  );
  assert.deepStrictEqual(
    segments.map((segment) =>
      segment.kind === "attachment" ? `${segment.media}:${segment.url}` : segment.kind,
    ),
    ["markdown", `unknown:${attachment}`],
  );
});

it("a body that is one HTML media table keeps its footnotes, as apps/web (#62315)", () => {
  const tableOnly = [
    "<table>",
    "<tr><td>",
    "",
    "Before[^a]",
    "",
    "</td><td>",
    "",
    "https://example.com/after.mp4\n\nAfter[^b]\n\n[^a]: First\n\n[^b]: Second",
    "",
    "</td></tr>",
    "</table>",
  ].join("\n");
  // Split into cells, a cell would cite notes the other defines; the body stays whole instead.
  assert.deepStrictEqual(
    pullRequestBodySegments(tableOnly).map((segment) => segment.kind),
    ["markdown"],
  );
});

it("lifts an Enterprise Server upload only in a pull request on that host, as apps/web (#35443)", () => {
  const upload = "https://ghe.example.com/user-attachments/assets/abc-123";
  const body = ["Screenshot:", "", upload].join("\n");
  const kinds = (host?: string) =>
    pullRequestBodySegments(body, host).map((segment) => segment.kind);
  assert.deepStrictEqual(kinds(), ["markdown"]);
  // The same body on its own host, read after the cache holds the hostless split.
  assert.deepStrictEqual(kinds("ghe.example.com"), ["markdown", "attachment"]);
});
