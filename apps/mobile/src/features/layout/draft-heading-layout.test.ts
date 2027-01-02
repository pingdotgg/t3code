import { expect, it } from "vite-plus/test";

import { draftHeadingLayout } from "./draft-heading-layout";

it("gives way to the pickers only when the measured heading does not fit above the composer", () => {
  const room = { bodyHeight: 758, keyboardHeight: 336, composerBottom: 302, composerHeight: 156 };

  expect(draftHeadingLayout({ ...room, headingHeight: null }).isVisible).toBe(true);
  expect(draftHeadingLayout({ ...room, headingHeight: 300 })).toMatchObject({
    isVisible: true,
    bottomInset: 458,
    paddingTop: 0,
    paddingBottom: 0,
  });
  expect(draftHeadingLayout({ ...room, headingHeight: 301 }).isVisible).toBe(false);
});
