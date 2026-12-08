import type { PreviewViewportSetting } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { BrowserDeviceToolbar } from "./BrowserDeviceToolbar";

function Viewport({
  width = 1920,
  height = 1080,
  onCommit,
}: {
  width?: number;
  height?: number;
  onCommit?: () => Promise<void>;
}) {
  const [setting, setSetting] = useState<PreviewViewportSetting>({
    _tag: "freeform",
    width,
    height,
  });
  const [aspectRatio, setAspectRatio] = useState<number | null>(width / height);
  if (setting._tag === "fill") throw new Error("Expected fixed viewport");
  return (
    <>
      <BrowserDeviceToolbar
        setting={setting}
        width={800}
        aspectRatio={aspectRatio}
        onAspectRatioChange={setAspectRatio}
        onChange={async (next) => {
          await onCommit?.();
          setSetting(next);
        }}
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

it.each(["width", "height"] as const)(
  "commits the typed $0 on Enter and keeps it focused",
  async (axis) => {
    let resolveCommit = () => {};
    await using screen = await render(
      <Viewport
        onCommit={() =>
          new Promise<void>((resolve) => {
            resolveCommit = resolve;
          })
        }
      />,
    );
    const input = screen.getByRole("spinbutton", { name: `Viewport ${axis}` });
    await userEvent.clear(input);
    await userEvent.type(input, axis === "width" ? "2560{Enter}" : "1440{Enter}");
    await expect.element(input).toHaveFocus();
    resolveCommit();
    await expect
      .element(screen.getByRole("status", { name: "Saved viewport" }))
      .toHaveTextContent("2560 × 1440");
    await expect.element(input).toHaveFocus();
  },
);
