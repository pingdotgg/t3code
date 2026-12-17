import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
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

it("connects two chat dialogs without a folder and only exchanges explicit posts", async () => {
  const quote = vi.fn(() => true);
  await using screen = await render(
    <>
      <MultiplayerRoom latestReply={() => "Private answer"} onQuote={quote} />
      <MultiplayerRoom latestReply={() => ""} onQuote={quote} />
    </>,
  );
  const open = (i: number) => screen.getByRole("button", { name: "Multiplayer" }).nth(i).click();
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const field = (name: string) => page.getByRole("textbox", { name });
  async function code() {
    const box = field("Connection code");
    await expect.element(box, { timeout: 8000 }).toBeVisible();
    return (box.element() as HTMLTextAreaElement).value;
  }
  await open(0);
  await click("Create invite");
  const invite = await code();
  await userEvent.keyboard("{Escape}");
  await open(1);
  await field("Paste invite").fill("not a code");
  await click("Join room");
  await expect.element(page.getByRole("alert")).toBeVisible();
  await field("Paste invite").fill(invite);
  await click("Join room");
  const answer = await code();
  await userEvent.keyboard("{Escape}");
  await open(0);
  await field("Paste reply").fill(invite);
  await click("Connect");
  await expect.element(page.getByRole("alert")).toBeVisible();
  await field("Paste reply").fill(answer);
  await click("Connect");
  await field("Display name").fill("Alice");
  await field("Message the room").fill("Review the intro");
  await click("Post to room");
  await userEvent.keyboard("{Escape}");
  await open(1);
  await expect.element(page.getByText("Review the intro", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Private answer")).not.toBeInTheDocument();
  await field("Display name").fill("Bob");
  await field("Message the room").fill("Use clip two");
  await click("Post to room");
  await userEvent.keyboard("{Escape}");
  await open(0);
  await expect.element(page.getByText("Use clip two", { exact: true })).toBeVisible();
  expect(quote).not.toHaveBeenCalled();
  await click("Leave room");
  await userEvent.keyboard("{Escape}");
  await open(1);
  await expect
    .element(page.getByText("Connection ended. Start a new invite to reconnect."))
    .toBeVisible();
});
