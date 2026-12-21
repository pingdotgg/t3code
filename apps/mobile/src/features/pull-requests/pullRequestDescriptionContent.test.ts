import { describe, expect, it } from "vite-plus/test";
import { markdownReferenceDefinitions, type MarkdownNode } from "../../lib/markdownDocument";
import { splitPullRequestBody } from "@t3tools/client-runtime/pull-request-markdown";
import { pullRequestDescriptionContent } from "./pullRequestDescriptionContent";

describe("PR attachments", () => {
  it("combines embedded images and detected media without duplicate URLs", () => {
    const uri = "https://drop.example.com/shot.png";
    const document = {
      type: "root",
      children: [
        { type: "image", url: uri, alt: "Screenshot" },
        { type: "image", url: uri, alt: "Duplicate" },
      ],
    } as MarkdownNode;
    const media = splitPullRequestBody(
      `${uri}\n\nhttps://drop.example.com/demo.mp4\n\nhttps://github.com/user-attachments/assets/123-abc`,
      markdownReferenceDefinitions,
    );
    expect(pullRequestDescriptionContent(document, media).attachments).toEqual([
      { uri, caption: "Screenshot", kind: "image" },
      { uri: "https://drop.example.com/demo.mp4", caption: "Video", kind: "video" },
      {
        uri: "https://github.com/user-attachments/assets/123-abc",
        caption: "123-abc",
        kind: "unknown",
      },
    ]);
  });

  it("captions image links with their decoded file name", () => {
    const media = splitPullRequestBody(
      "https://drop.example.com/My%20Screenshot.png\n\nhttps://drop.example.com/caf%C3%A9.png\n\nhttps://drop.example.com/100%.png",
      markdownReferenceDefinitions,
    );
    expect(
      pullRequestDescriptionContent({ type: "root" } as MarkdownNode, media).attachments.map(
        (attachment) => attachment.caption,
      ),
    ).toEqual(["My Screenshot.png", "café.png", "100%.png"]);
  });

  it("collects videos from a before/after table", () => {
    const media = splitPullRequestBody(
      "<table>\n<tr><th>Before</th><th>After</th></tr>\n<tr><td>\n\nhttps://drop.example.com/before.mp4\n\n</td><td>\n\nhttps://drop.example.com/after.mp4\n\n</td></tr>\n</table>",
      markdownReferenceDefinitions,
    );
    expect(
      pullRequestDescriptionContent({ type: "root" } as MarkdownNode, media).attachments,
    ).toEqual([
      { uri: "https://drop.example.com/before.mp4", caption: "Video", kind: "video" },
      { uri: "https://drop.example.com/after.mp4", caption: "Video", kind: "video" },
    ]);
  });

  it("lists uploads a forge links root-relative, with a video written as an image as a video", () => {
    const document = {
      type: "root",
      children: [
        { type: "image", url: "/uploads/shot.png", alt: "Screenshot" },
        { type: "image", url: "/uploads/demo.mp4", alt: "Demo" },
      ],
    } as MarkdownNode;
    expect(
      pullRequestDescriptionContent(document, [], undefined, (url) => `https://forge.dev${url}`)
        .attachments,
    ).toEqual([
      { uri: "https://forge.dev/uploads/shot.png", caption: "Screenshot", kind: "image" },
      { uri: "https://forge.dev/uploads/demo.mp4", caption: "Demo", kind: "video" },
    ]);
  });
});
