import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import { ChatMarkdownImage } from "./ChatMarkdownMedia";

describe("remote media loaded from the keyboard", () => {
  // The approval set lives for the whole module, so every case uses a URL no other case does.
  const localImage = (name: string) => `${location.origin}/favicon-16x16.png?${name}`;
  // Reserved documentation address (RFC 5737): the request never gets an answer, so the image stays undecoded.
  const unansweredImage = (name: string) => `https://192.0.2.1/${name}.png`;
  const renderText = (text: string) => render(<ChatMarkdown cwd="/tmp/project" text={text} />);

  it("keeps focus in the page after Load is pressed with Enter", async () => {
    await using screen = await renderText(`![shot](${localImage("keyboard-focus")})`);
    const load = screen.getByRole("button", { name: `Load image from ${location.host}` });
    load.element().focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(screen.container.querySelector("img")).not.toBeNull());
    expect(document.activeElement).not.toBe(document.body);
  });

  it("shows Loading image for a standalone image until it decodes", async () => {
    await using screen = await renderText(`![shot](${unansweredImage("standalone")})`);
    await userEvent.click(screen.getByRole("button", { name: "Load image from 192.0.2.1" }));
    await expect.element(screen.getByText("Loading image")).toBeVisible();
  });

  it("shows no Loading image text for a standalone image that is not remote", async () => {
    await using screen = await render(
      <ChatMarkdownImage
        src={localImage("not-remote")}
        alt="shot"
        copyMarkdown={undefined}
        standalone
        actionsSource={{ kind: "image", name: "shot", src: localImage("not-remote") }}
      />,
    );
    expect(screen.container.textContent).not.toContain("Loading image");
    await vi.waitFor(() => expect(screen.container.querySelector("img")).not.toBeNull());
  });

  it("shows the host chip for an inline image until it loads", async () => {
    await using held = await renderText(`See ![shot](${unansweredImage("inline")}) here`);
    await userEvent.click(held.getByRole("button", { name: "Load image from 192.0.2.1" }));
    await expect.element(held.getByText("Loading image from 192.0.2.1")).toBeVisible();

    await using loaded = await renderText(`See ![shot](${localImage("inline-loads")}) here`);
    await userEvent.click(loaded.getByRole("button", { name: `Load image from ${location.host}` }));
    await expect.element(loaded.getByText("Loading image from")).not.toBeInTheDocument();
    expect(loaded.container.querySelector("img")).not.toBeNull();
  });

  it("loads an image inside a link on the first Enter and follows the link on the next", async () => {
    // The link opens a new tab, so each click that reaches the window unhandled is recorded and cancelled.
    const navigations: Event[] = [];
    const controller = new AbortController();
    window.addEventListener(
      "click",
      (event) => {
        if (!event.defaultPrevented) navigations.push(event);
        event.preventDefault();
      },
      { signal: controller.signal },
    );
    try {
      await using screen = await renderText(
        `[![CI](${localImage("linked")})](https://github.com/o/r)`,
      );
      const link = screen.container.querySelector("a")!;
      link.focus();

      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(screen.container.querySelector("img")).not.toBeNull());
      expect(navigations).toHaveLength(0);

      link.focus();
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(navigations).toHaveLength(1));
      expect(navigations[0]?.target).toBe(link);
    } finally {
      controller.abort();
    }
  });
});
