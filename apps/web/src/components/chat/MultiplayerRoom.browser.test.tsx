import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { MultiplayerRoom } from "./MultiplayerRoom";

it("publishes only reviewed text and never forwards a room message automatically", async () => {
  const root = await navigator.storage.getDirectory();
  const room = await root.getDirectoryHandle("Edit room", { create: true });
  const quote = vi.fn(() => true);
  vi.stubGlobal("showDirectoryPicker", async () => room);
  try {
    await using screen = await render(
      <MultiplayerRoom latestReply={() => "Private model answer"} onQuote={quote} />,
    );
    await screen.getByRole("button", { name: "Multiplayer" }).click();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Choose room folder").click();
    await page.getByRole("textbox", { name: "Display name" }).fill("Alice");
    await button("Review latest reply").click();
    const field = page.getByRole("textbox", { name: "Message the room" });
    await expect.element(field).toHaveValue("Private model answer");
    await field.fill("Reviewed excerpt");
    await button("Post to room").click();
    await expect.element(page.getByText("Reviewed excerpt", { exact: true })).toBeVisible();
    const file = await room.getFileHandle("ffffffff-ffff-ffff-ffff-ffffffffffff.turn.json", {
      create: true,
    });
    const writer = await file.createWritable();
    await writer.write('{"author":"Bob","prompt":"Check the intro","reply":"Clip three"}');
    await writer.close();
    await expect.element(page.getByText("Clip three")).toBeVisible();
    expect(quote).not.toHaveBeenCalled();
    await button("Quote in draft").first().click();
    expect(quote).toHaveBeenCalledWith("\n> Check the intro\n> Clip three\n");
    await screen.getByRole("button", { name: "Multiplayer" }).click();
    await button("Leave room").click();
    await expect.element(button("Choose room folder")).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
    await root.removeEntry(room.name, { recursive: true });
  }
});
