import { describe, expect, it } from "vite-plus/test";

import { mergeRequestImages, mergeRequestLinks, withoutDashes } from "./mergeRequestBrief.logic";

const MR = "https://gitlab.example.com/group/app/-/merge_requests/855";

describe("mergeRequestImages", () => {
  it("resolves GitLab uploads against the project and keeps absolute images", () => {
    const body = [
      "![before](/uploads/abc123/before.png)",
      '<img width="300" src="https://cdn.example.com/after.png">',
      "![dup](/uploads/abc123/before.png)",
    ].join("\n");
    expect(mergeRequestImages(body, MR)).toEqual([
      "https://gitlab.example.com/group/app/uploads/abc123/before.png",
      "https://cdn.example.com/after.png",
    ]);
  });

  it("lists other links once, without trailing punctuation", () => {
    const body = "Preview: https://review-855.example.com/app. See https://cdn.example.com/a.png";
    expect(mergeRequestLinks(body, ["https://cdn.example.com/a.png"])).toEqual([
      "https://review-855.example.com/app",
    ]);
  });
});

describe("withoutDashes", () => {
  it("replaces em and en dashes", () => {
    expect(withoutDashes("Adds a menu — and fixes – the list")).toBe(
      "Adds a menu, and fixes, the list",
    );
  });
});
