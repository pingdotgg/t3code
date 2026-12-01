import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  checkHiddenThreadTag,
  hiddenThreadTagsUnion,
  hidesTaggedThreads,
  planHiddenThreadTagWrites,
} from "./hiddenThreadTags.ts";

const desk = EnvironmentId.make("desk");
const laptop = EnvironmentId.make("laptop");
const target = (
  environmentId: EnvironmentId,
  hiddenThreadTags: Array<string>,
  hideTaggedThreads = true,
) => ({ environmentId, settings: { hiddenThreadTags, hideTaggedThreads } });

describe("checkHiddenThreadTag", () => {
  it("accepts a trimmed tag and refuses empty, duplicate and multi-line text", () => {
    expect(checkHiddenThreadTag("  studio ", [])).toEqual({ _tag: "valid", tag: "studio" });
    expect(checkHiddenThreadTag("   ", [])).toEqual({ _tag: "empty" });
    expect(checkHiddenThreadTag("studio", [" studio"])).toEqual({
      _tag: "duplicate",
      tag: "studio",
    });
    expect(checkHiddenThreadTag("two\nlines", [])).toEqual({ _tag: "invalid" });
    expect(checkHiddenThreadTag("x".repeat(65), [])).toEqual({ _tag: "invalid" });
  });
});

describe("hidden thread tags across environments", () => {
  it("shows every environment's tags once and hides only where the filter is on with a tag", () => {
    expect(
      hiddenThreadTagsUnion([target(desk, ["studio", " "]), target(laptop, ["private", "studio"])]),
    ).toEqual(["studio", "private"]);
    expect(hidesTaggedThreads({ hiddenThreadTags: ["studio"], hideTaggedThreads: true })).toBe(
      true,
    );
    expect(hidesTaggedThreads({ hiddenThreadTags: [" "], hideTaggedThreads: true })).toBe(false);
    expect(hidesTaggedThreads({ hiddenThreadTags: ["studio"], hideTaggedThreads: false })).toBe(
      false,
    );
  });

  it("changes each environment's own list and skips environments the change leaves as they are", () => {
    const targets = [target(desk, ["studio"]), target(laptop, ["private"], false)];
    expect(planHiddenThreadTagWrites(targets, { type: "add", tag: "studio" })).toEqual([
      { environmentId: laptop, patch: { hiddenThreadTags: ["private", "studio"] } },
    ]);
    expect(planHiddenThreadTagWrites(targets, { type: "remove", tag: "private" })).toEqual([
      { environmentId: laptop, patch: { hiddenThreadTags: [] } },
    ]);
    expect(planHiddenThreadTagWrites(targets, { type: "hide", hide: true })).toEqual([
      { environmentId: laptop, patch: { hideTaggedThreads: true } },
    ]);
  });
});
