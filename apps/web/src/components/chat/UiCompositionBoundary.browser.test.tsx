import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import UiComposition from "./UiComposition";

function card(source: string, readOnly: boolean, mode: "display" | "question" = "display") {
  return (
    <UiComposition
      draftKey="boundary"
      readOnly={readOnly}
      result={null}
      onAnswer={vi.fn()}
      view={{ type: "composition", title: "Catalog", mode, source }}
    />
  );
}

it("never mounts a read-only modal into the page or takes focus from chat", async () => {
  const source = 'root = Stack([TextContent("Summary"), Modal("Details", true, [Input("notes")])])';
  await using screen = await render(<button>Chat</button>);
  await screen.getByRole("button", { name: "Chat" }).click();
  const chat = document.activeElement;
  await screen.rerender(
    <>
      <button>Chat</button>
      {card(source, true)}
    </>,
  );
  await expect.element(screen.getByText("Summary")).toBeVisible();
  await expect.element(screen.getByText("Details", { exact: true })).toBeVisible();
  expect(screen.container.querySelector('input[name="notes"]')?.closest("[inert]")).toBeTruthy();
  expect(document.activeElement).toBe(chat);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await screen.rerender(card(source, false));
  await expect.element(page.getByRole("dialog", { name: "Details" })).toBeVisible();
});

it.each(["display", "question"] as const)(
  "renders media descriptions without mounting a URL sink in %s mode",
  async (mode) => {
    const url = "/catalog-media-fixture.png";
    const source = `root = Stack([Image("Photo", "${url}"), ImageGallery([{ src: "${url}", alt: "Gallery photo" }]), MarkDownRenderer("**Formatted** ![cover](${url})"), TextContent("![cover][ref]\\n\\n[ref]: ${url}"), Callout("info", "Heads up", "![notice](${url})"), Steps([StepsItem("Details", "![step](${url})")])])`;
    await using screen = await render(card(source, false, mode));
    await expect.element(screen.getByText("Photo", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Gallery photo")).toBeVisible();
    await expect.element(screen.getByText("Formatted", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Heads up")).toBeVisible();
    await expect.element(screen.getByText("Details")).toBeVisible();
    expect(screen.container.querySelector("img[src], [style*='catalog-media-fixture']")).toBeNull();
  },
);

it("strips resources consumed by parent cards without disabling local choices", async () => {
  const url = "/nested-catalog-media.png";
  const source = `root = Stack([ContextCardBlock([ContextCardItem("a", "First", "![body](${url})", "gray", "${url}"), ContextCardItem("b", "Second")]), ListBlock([ListItem("List entry", "Entry details", { src: "${url}", alt: "List photo" })], "image"), OptionCards("choice", "single", [OptionCard("keep", "Keep", "![choice](${url})", Image("Preview", "${url}"))])])`;
  await using screen = await render(card(source, false));
  await expect.element(screen.getByText("First", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("List entry")).toBeVisible();
  const radio = screen.getByRole("radio", { name: /Keep/ });
  await radio.click();
  await expect.element(radio).toBeChecked();
  expect(screen.container.querySelector("img[src], [style*='nested-catalog-media']")).toBeNull();
});
