import type { PreviewViewportSetting } from "@t3tools/contracts/preview";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { BrowserDeviceToolbar } from "./BrowserDeviceToolbar";

function Viewport({
  width = 1920,
  height = 1080,
  initialSetting = { _tag: "freeform", width, height },
  initialAspectRatio = width / height,
}: {
  width?: number;
  height?: number;
  initialSetting?: Exclude<PreviewViewportSetting, { readonly _tag: "fill" }>;
  initialAspectRatio?: number | null;
}) {
  const [setting, setSetting] = useState<PreviewViewportSetting>(initialSetting);
  const [aspectRatio, setAspectRatio] = useState<number | null>(initialAspectRatio);
  if (setting._tag === "fill") throw new Error("Expected fixed viewport");
  return (
    <>
      <BrowserDeviceToolbar
        setting={setting}
        width={800}
        aspectRatio={aspectRatio}
        onAspectRatioChange={setAspectRatio}
        onChange={async (next) => setSetting(next)}
      />
      <output aria-label="Saved viewport">
        {setting.width} × {setting.height}
      </output>
      <button type="button">Leave toolbar</button>
    </>
  );
}

it.each([{ width: 1920, height: 1080, axis: "width", typed: "2560", expected: "2560 × 1440" }])(
  "keeps each typed $axis digit until the locked size is committed",
  async (testCase) => {
    await using screen = await render(<Viewport {...testCase} />);
    const input = screen.getByRole("spinbutton", { name: `Viewport ${testCase.axis}` });
    await userEvent.clear(input);
    await userEvent.type(input, testCase.typed);
    await expect.element(input).toHaveValue(Number(testCase.typed));
    await screen.getByRole("button", { name: "Leave toolbar" }).click();
    await expect
      .element(screen.getByRole("status", { name: "Saved viewport" }))
      .toHaveTextContent(testCase.expected);
  },
);

it("keeps another client's resize when an untouched field loses focus", async () => {
  const onChange = vi.fn(async () => {});
  const toolbar = (width: number, height: number) => (
    <>
      <BrowserDeviceToolbar
        setting={{ _tag: "freeform", width, height }}
        width={800}
        aspectRatio={null}
        onAspectRatioChange={() => {}}
        onChange={onChange}
      />
      <button type="button">Leave toolbar</button>
    </>
  );
  await using screen = await render(toolbar(1280, 720));
  const input = screen.getByRole("spinbutton", { name: "Viewport width" });
  (input.element() as HTMLInputElement).focus();
  await screen.rerender(toolbar(1024, 768));
  await expect.element(input).toHaveValue(1024);
  (screen.getByRole("button", { name: "Leave toolbar" }).element() as HTMLButtonElement).focus();
  await expect.element(input).toHaveValue(1024);
  expect(onChange).not.toHaveBeenCalled();
});

it("applies a typed size when Enter is pressed", async () => {
  await using screen = await render(<Viewport width={1280} height={720} />);
  const input = screen.getByRole("spinbutton", { name: "Viewport width" });
  await userEvent.clear(input);
  await userEvent.type(input, "1024{Enter}");
  await expect.element(input).toHaveFocus();
  await expect
    .element(screen.getByRole("status", { name: "Saved viewport" }))
    .toHaveTextContent("1024 × 576");
});

it("keeps typed dimensions when switching a preset to Responsive", async () => {
  await using screen = await render(
    <Viewport
      initialSetting={{ _tag: "preset", presetId: "iphone-se", width: 375, height: 667 }}
      initialAspectRatio={null}
    />,
  );
  const widthInput = screen.getByRole("spinbutton", { name: "Viewport width" });
  const preset = screen.getByRole("combobox", { name: "Browser device preset" });

  await userEvent.clear(widthInput);
  await userEvent.type(widthInput, "400");
  await preset.click();
  await page.getByRole("option", { name: "Responsive" }).click();

  await expect.element(preset).toHaveTextContent("Responsive");
  await expect.element(widthInput).toHaveValue(400);
  await expect
    .element(screen.getByRole("status", { name: "Saved viewport" }))
    .toHaveTextContent("400 × 667");
  await expect.element(widthInput).toBeEnabled();

  await screen.getByRole("button", { name: "Leave toolbar" }).click();
  await expect.element(widthInput).toHaveValue(400);
  await expect
    .element(screen.getByRole("status", { name: "Saved viewport" }))
    .toHaveTextContent("400 × 667");
});

it("keeps saved dimensions for an untouched or invalid preset draft", async () => {
  await using screen = await render(
    <Viewport
      initialSetting={{ _tag: "preset", presetId: "iphone-se", width: 375, height: 667 }}
      initialAspectRatio={null}
    />,
  );
  const widthInput = screen.getByRole("spinbutton", { name: "Viewport width" });
  const preset = screen.getByRole("combobox", { name: "Browser device preset" });

  await preset.click();
  await page.getByRole("option", { name: "Responsive" }).click();
  await expect.element(preset).toHaveTextContent("Responsive");
  await expect
    .element(screen.getByRole("status", { name: "Saved viewport" }))
    .toHaveTextContent("375 × 667");
  await expect.element(preset).toBeEnabled();

  await preset.click();
  await page.getByRole("option", { name: /iPhone SE/ }).click();
  await expect.element(preset).toHaveTextContent("iPhone SE");
  await expect.element(widthInput).toBeEnabled();

  await userEvent.clear(widthInput);
  await userEvent.type(widthInput, "100");
  await preset.click();
  await page.getByRole("option", { name: "Responsive" }).click();
  await expect.element(preset).toHaveTextContent("Responsive");
  await expect.element(widthInput).toHaveValue(375);
  await expect
    .element(screen.getByRole("status", { name: "Saved viewport" }))
    .toHaveTextContent("375 × 667");
});
