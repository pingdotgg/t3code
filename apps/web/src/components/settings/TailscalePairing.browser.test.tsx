import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { TailscalePairingForm } from "./TailscalePairing";

it("checks the saved machine before pairing and repairs HTTPS only on request", async () => {
  const repair = vi.fn().mockResolvedValue({ status: "verified" });
  const reaches = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const pair = vi.fn();
  const id = EnvironmentId.make("laptop-id");
  await using _screen = await render(
    <div className="dark bg-background text-foreground p-5 max-w-lg">
      <TailscalePairingForm
        canDiscover
        check={reaches}
        repairHttps={repair}
        peers={{
          data: {
            status: "running",
            hosts: ["laptop.example.ts.net", "workstation.example.ts.net"],
          },
          isPending: false,
          refresh: () => {},
        }}
        expectedEnvironmentId={id}
        expectedLabel="Laptop"
        busy={false}
        error={null}
        clearError={() => {}}
        submitLabel="Add route"
        onPair={pair}
      />
    </div>,
  );
  await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
  expect(reaches).toHaveBeenCalledWith({
    host: "https://laptop.example.ts.net",
    environmentId: id,
  });
  expect(repair).not.toHaveBeenCalled();
  expect(pair).not.toHaveBeenCalled();
  await userEvent.fill(page.getByLabelText("SSH username"), "developer");
  await userEvent.click(page.getByRole("button", { name: "Repair HTTPS over SSH" }));
  expect(repair).toHaveBeenCalledWith({
    host: "laptop.example.ts.net",
    sshUser: "developer",
    expectedEnvironmentId: id,
    openPairing: false,
  });
  await expect.element(page.getByPlaceholder("Pairing code")).toBeVisible();
  await userEvent.fill(page.getByPlaceholder("Pairing code"), " SAMPLE ");
  await userEvent.click(page.getByRole("button", { name: "Add route" }));
  expect(pair).toHaveBeenCalledWith({
    host: "https://laptop.example.ts.net",
    pairingCode: "SAMPLE",
  });
});
