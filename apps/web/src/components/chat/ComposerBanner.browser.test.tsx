import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { ComposerBanner } from "./ComposerBanner";

it.each([
  { overflow: 1, reserved: 0 },
  { overflow: 40, reserved: 8 },
])("$overflow px of overflow reserves $reserved px for the scrollbar", async (testCase) => {
  await using screen = await render(
    <ComposerBanner.Scroll>
      <div data-testid="content" style={{ height: 100, marginBottom: -testCase.overflow }} />
    </ComposerBanner.Scroll>,
  );
  const content = screen.getByTestId("content").element();
  const viewport = content.closest<HTMLElement>("[data-slot=scroll-area-viewport]")!;

  await expect.element(viewport).toHaveAttribute("data-has-overflow-y");

  expect(viewport.scrollHeight - viewport.clientHeight).toBe(testCase.overflow);
  expect(viewport.clientWidth - content.getBoundingClientRect().width).toBe(testCase.reserved);
});
