import { expect, it, vi } from "vite-plus/test";

import { openInNewTab } from "./openInNewTab.ts";

it("tells a blocked pop-up from an opened tab, as apps/web (#51777)", () => {
  using open = vi.spyOn(window, "open").mockReturnValueOnce(null);
  expect(openInNewTab("https://example.com/sign-in")).toBe(false);

  const tab = document.implementation.createHTMLDocument();
  const click = vi.fn<(target: EventTarget | null) => void>();
  tab.addEventListener("click", (event) => {
    event.preventDefault();
    click(event.target);
  });
  const opened = { opener: window, document: tab };
  open.mockReturnValueOnce(opened as unknown as Window);
  expect(openInNewTab("https://example.com/sign-in")).toBe(true);
  expect(opened.opener).toBeNull();
  const link = click.mock.calls[0]?.[0];
  if (!(link instanceof HTMLAnchorElement)) throw new Error("No link was clicked.");
  expect(link.href).toBe("https://example.com/sign-in");
  expect(link.rel).toBe("noreferrer");
});
