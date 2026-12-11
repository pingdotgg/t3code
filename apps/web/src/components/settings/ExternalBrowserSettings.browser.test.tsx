import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ExternalBrowserInstallMenuView } from "./ExternalBrowserSettings";

describe("ExternalBrowserInstallMenuView", () => {
  it("gives a remote environment a command to run on the browser's machine", async () => {
    const onInstall = vi.fn();
    await using screen = await render(
      <ExternalBrowserInstallMenuView
        local={false}
        httpBaseUrl="https://devbox.tailnet.ts.net:3773"
        canInstall
        onInstall={onInstall}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Firefox" }));

    const copy = screen.getByRole("button", { name: "Copy command" });
    await expect.element(copy).toBeVisible();
    expect(copy.element().parentElement?.textContent).toBe(
      "$curl -fsSL https://devbox.tailnet.ts.net:3773/api/preview/external/extension/install-firefox.sh | sh",
    );
    expect(onInstall).not.toHaveBeenCalled();
  });

  it("offers no command to pipe into a shell over an unencrypted connection", async () => {
    await using screen = await render(
      <ExternalBrowserInstallMenuView
        local={false}
        httpBaseUrl="http://192.168.1.20:3773"
        canInstall
        onInstall={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Firefox" }));

    await expect.element(screen.getByRole("link", { name: "Download the .zip" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy command" }).query()).toBeNull();
  });
});
