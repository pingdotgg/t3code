import { describe, expect, it } from "vite-plus/test";

import { completionDisclosureOpen } from "./completionDisclosure.ts";

describe("completionDisclosureOpen", () => {
  it("follows whether the completion state is required when there is no override", () => {
    expect(completionDisclosureOpen(null, false)).toBe(false);
    expect(completionDisclosureOpen(null, true)).toBe(true);
  });

  it("does not let a collapse from before the completion state was required hide a required one", () => {
    expect(completionDisclosureOpen({ forRequired: false, open: false }, true)).toBe(true);
    expect(completionDisclosureOpen({ forRequired: false, open: true }, false)).toBe(true);
  });

  it("keeps a user override made for the current required-state flag", () => {
    expect(completionDisclosureOpen({ forRequired: true, open: false }, true)).toBe(false);
    expect(completionDisclosureOpen({ forRequired: true, open: true }, true)).toBe(true);
  });
});
