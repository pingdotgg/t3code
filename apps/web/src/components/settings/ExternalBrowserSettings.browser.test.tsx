import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ExternalBrowserInstallMenu } from "./ExternalBrowserSettings";

const environmentId = EnvironmentId.make("env-remote");

const state = vi.hoisted(() => ({
  install: vi.fn(),
}));

vi.mock(import("~/state/clientHostEnvironment"), async (original) => ({
  ...(await original()),
  useIsClientHostEnvironment: (() => false) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: (() => "https://devbox.tailnet.ts.net:3773") as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.install) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
}));

describe("ExternalBrowserInstallMenu", () => {
  it("gives a remote environment a command to run on the browser's machine", async () => {
    state.install.mockReset();
    await using screen = await render(<ExternalBrowserInstallMenu environmentId={environmentId} />);

    await userEvent.click(screen.getByRole("button", { name: "Install extension" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Firefox" }));

    await expect
      .element(
        screen.getByText(
          "curl -fsSL https://devbox.tailnet.ts.net:3773/api/preview/external/extension/install-firefox.sh | sh",
        ),
      )
      .toBeVisible();
    expect(state.install).not.toHaveBeenCalled();
  });
});
