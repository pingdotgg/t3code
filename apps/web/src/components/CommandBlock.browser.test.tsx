import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { CommandBlock } from "./CommandBlock";

describe("CommandBlock", () => {
  it("names the button Copied while the checkmark shows", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await using screen = await render(
      <CommandBlock command="curl -fsSL https://dume.invalid/install.sh | sh" />,
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Copy command" }));
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("curl -fsSL https://dume.invalid/install.sh | sh");
    writeText.mockRestore();
  });
});
