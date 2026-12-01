import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { PluginEncryptedRelaySettings } from "./PluginEncryptedRelaySettings";

it("generates a shell-safe command for a pinned connection through a jump host", async () => {
  await using screen = await render(<PluginEncryptedRelaySettings />);
  await page.getByRole("textbox", { name: "SSH host", exact: true }).fill("target.example");
  await page.getByRole("textbox", { name: "SSH user" }).fill("alice");
  await page
    .getByRole("textbox", { name: "Host public key path on this device" })
    .fill("./Alice's host.pub");
  await page
    .getByRole("textbox", { name: "Verified host SHA256 fingerprint" })
    .fill("SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  await page.getByRole("spinbutton", { name: "T3 Code port on the host" }).fill("4567");
  await page.getByRole("button", { name: "Use a jump host" }).click();
  await page
    .getByRole("textbox", { name: "SSH jump host (user@host or user@host:port)" })
    .fill("relay@jump.example:2222");
  await page
    .getByRole("textbox", { name: "Trusted jump host keys file on this device" })
    .fill("./jump hosts");
  await page.getByRole("button", { name: "Generate SSH command" }).click();

  expect(screen.container.querySelector("pre")?.textContent).toContain(
    "--host-key './Alice'\\''s host.pub'",
  );
  expect(screen.container.querySelector("pre")?.textContent).toContain(
    "--jump 'relay@jump.example:2222' --jump-known-hosts './jump hosts'",
  );
  await page.getByRole("button", { name: "Use a jump host" }).click();
  expect(screen.container.querySelector("pre")).toBeNull();
});
