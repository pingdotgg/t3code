import { cdp, page } from "vite-plus/test/browser";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { Input } from "./input";
import { Textarea } from "./textarea";

const touch = async (enabled: boolean) => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
};

const fontSizes = () =>
  page
    .getByRole("textbox")
    .elements()
    .map((field) => Number.parseFloat(getComputedStyle(field).fontSize));

it.each([
  ["portrait", 390, 844],
  ["landscape", 844, 390],
])("keeps text fields at 16px or more on a phone in %s", async (_orientation, width, height) => {
  await page.viewport(width, height);
  await touch(true);
  await using _touch = { [Symbol.asyncDispose]: () => touch(false) };
  await using _screen = await render(
    <div className="text-xs">
      <Input size="compact" />
      <Input size="sm" />
      <Textarea size="sm" />
      <input className="text-xs" />
      <div role="textbox" contentEditable suppressContentEditableWarning className="text-sm" />
    </div>,
    { router: false /* no routes involved */ },
  );
  expect(fontSizes()).toEqual([16, 16, 16, 16, 16]);
});

it("keeps the compact text size with a mouse", async () => {
  await page.viewport(1280, 800);
  await using _screen = await render(<Input size="compact" />, {
    router: false /* no routes involved */,
  });
  expect(fontSizes()).toEqual([12]);
});
