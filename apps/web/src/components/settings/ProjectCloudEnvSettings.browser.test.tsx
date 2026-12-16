import "~/index.css";
import { decodeCloudEnv, serializeCloudEnv } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { CloudEnvEditor } from "./ProjectCloudEnvSettings";

import { ConfirmDialogHost } from "../ConfirmDialogHost";

const spec = decodeCloudEnv({
  projectSlug: "demo",
  displayName: "Demo",
  repositories: [{ url: "https://github.com/o/demo" }],
  runtime: {
    baseImage: "node:24",
    aptPackages: [],
    npmPackages: [],
    pythonPackages: [],
    setupCommands: [],
    envVarNames: [],
  },
  persistence: { workspace: "named-volume" },
});
const snapshot = {
  spec,
  state: "running" as const,
  repositories: [{ path: "demo", status: "dirty" }],
};
it("validates edits and requires confirmation before rebuilding", async () => {
  const onApply = vi.fn(async () => null);
  await using _screen = await render(
    <>
      <ConfirmDialogHost />
      <CloudEnvEditor snapshot={snapshot} initial="" canEdit onApply={onApply} refresh={() => {}} />
    </>,
  );
  const edit = page.getByRole("textbox", { name: "cloud-env.json" });
  const rebuild = page.getByRole("button", { name: "Rebuild" });
  await expect.element(page.getByText("dirty")).toBeVisible();
  await userEvent.fill(edit, '{"env":{"TOKEN":"value"}}');
  await expect.element(rebuild).toBeDisabled();
  await userEvent.fill(edit, serializeCloudEnv(spec));
  await userEvent.click(rebuild);
  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  expect(onApply).not.toHaveBeenCalled();
  await userEvent.click(rebuild);
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));
  expect(onApply).toHaveBeenCalledWith("rebuild", spec, spec);
});
it("allows exporting while hiding mutations from a reader", async () => {
  await using _screen = await render(
    <CloudEnvEditor
      snapshot={snapshot}
      initial=""
      canEdit={false}
      onApply={vi.fn()}
      refresh={() => {}}
    />,
  );
  await expect.element(page.getByRole("textbox")).toHaveAttribute("readonly");
  await expect
    .element(page.getByRole("link", { name: "Export" }))
    .toHaveAttribute("download", "cloud-env.json");
  await expect.element(page.getByRole("button", { name: "Reconcile" })).not.toBeInTheDocument();
});
