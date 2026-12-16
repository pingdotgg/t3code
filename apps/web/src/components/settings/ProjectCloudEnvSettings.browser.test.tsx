import "~/index.css";
import { decodeCloudEnv } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ProjectActionNotice } from "../chat/TimelineWorkEntryRow";
import { CloudEnvEditor, CloudEnvDialog } from "./ProjectCloudEnvSettings";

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
      <CloudEnvEditor
        snapshot={snapshot}
        initial={spec}
        canEdit
        onApply={onApply}
        refresh={() => {}}
      />
    </>,
  );
  const edit = page.getByRole("textbox", { name: "GitHub URL" });
  const rebuild = page.getByRole("button", { name: "Rebuild" });
  await expect.element(page.getByText("dirty")).toBeVisible();
  await userEvent.fill(edit, "invalid");
  await expect.element(rebuild).toBeDisabled();
  await userEvent.fill(edit, spec.repositories[0]!.url);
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
      initial={spec}
      canEdit={false}
      onApply={vi.fn()}
      refresh={() => {}}
    />,
  );
  await expect.element(page.getByRole("textbox", { name: "GitHub URL" })).toBeDisabled();
  await expect
    .element(page.getByRole("link", { name: "Export" }))
    .toHaveAttribute("download", "cloud-env.json");
  await expect.element(page.getByRole("button", { name: "Reconcile" })).not.toBeInTheDocument();
});

it("edits repositories, runtime packages and storage without JSON", async () => {
  const onApply = vi.fn(async () => null);
  const onNotify = vi.fn(async () => true);
  await using _screen = await render(
    <CloudEnvEditor
      snapshot={snapshot}
      initial={spec}
      canEdit
      onApply={onApply}
      onNotify={onNotify}
      refresh={() => {}}
    />,
  );
  await userEvent.click(page.getByRole("button", { name: "Add repository" }));
  await userEvent.fill(
    page.getByRole("textbox", { name: "GitHub URL" }).last(),
    "https://github.com/o/web",
  );
  await userEvent.fill(page.getByRole("textbox", { name: "Branch" }).last(), "main");
  await userEvent.fill(page.getByRole("textbox", { name: "Folder" }).last(), "frontend");
  await userEvent.click(page.getByRole("switch", { name: "Shallow clone" }).last());
  for (const [label, value] of [
    ["apt", "jq"],
    ["npm", "pnpm"],
    ["Python", "pytest"],
  ] as const) {
    await userEvent.fill(page.getByRole("textbox", { name: label, exact: true }), value);
    await userEvent.click(page.getByRole("button", { name: "Add " + label, exact: true }));
  }
  await userEvent.fill(
    page.getByRole("textbox", { name: "Environment variable names" }),
    "API_KEY",
  );
  await userEvent.click(page.getByRole("button", { name: "Add Environment variable names" }));
  await userEvent.click(page.getByRole("button", { name: "Add command" }));
  await userEvent.fill(page.getByRole("textbox", { name: "Setup command" }), "node --version");
  await userEvent.click(page.getByRole("switch", { name: "Persistent workspace" }));
  await expect.element(page.getByRole("textbox", { name: "Volume name" })).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("switch", { name: "Persistent workspace" }));
  await userEvent.fill(page.getByRole("textbox", { name: "Volume name" }), "demo_data");
  await expect.element(page.getByRole("button", { name: "Notify Coordinator" })).toBeDisabled();
  await userEvent.click(page.getByRole("button", { name: "Save" }));
  expect(onApply).toHaveBeenCalledWith(
    "save",
    {
      ...spec,
      repositories: [
        ...spec.repositories,
        { url: "https://github.com/o/web", branch: "main", path: "frontend", shallow: true },
      ],
      runtime: {
        ...spec.runtime,
        aptPackages: ["jq"],
        npmPackages: ["pnpm"],
        pythonPackages: ["pytest"],
        setupCommands: ["node --version"],
        envVarNames: ["API_KEY"],
      },
      persistence: { workspace: "named-volume", volumeName: "demo_data" },
    },
    spec,
  );
  expect(onNotify).not.toHaveBeenCalled();
});
it("opens the Hub dialog, explicitly notifies and renders a passive notice", async () => {
  const onNotify = vi.fn(async () => true);
  await using _screen = await render(
    <>
      <ProjectActionNotice message="Added repo o/web" />
      <CloudEnvDialog>
        <CloudEnvEditor
          snapshot={snapshot}
          initial={spec}
          canEdit
          onApply={vi.fn()}
          onNotify={onNotify}
          refresh={() => {}}
        />
      </CloudEnvDialog>
    </>,
  );
  await expect.element(page.getByText("Added repo o/web")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Cloud environment" }));
  await expect.element(page.getByRole("dialog")).toBeVisible();
  expect(onNotify).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Notify Coordinator" }));
  await expect.element(page.getByText("Coordinator notified")).toBeVisible();
  expect(onNotify).toHaveBeenCalledTimes(1);
});

it("keeps Stop usable after saving a changed base image and preserves unsaved edits", async () => {
  const saved = { ...spec, runtime: { ...spec.runtime, baseImage: "node:22" } };
  const onApply = vi.fn(async () => null);
  await using _screen = await render(
    <CloudEnvEditor
      snapshot={{ ...snapshot, spec: saved, state: "rebuild-required", running: true }}
      initial={spec}
      canEdit
      onApply={onApply}
      refresh={() => {}}
    />,
  );
  await expect.element(page.getByText("Running")).toBeVisible();
  await expect.element(page.getByText("Rebuild required")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Rebuild" })).toBeEnabled();
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await expect.element(stop).toBeEnabled();
  const image = page.getByRole("combobox", { name: "Base image" });
  await userEvent.fill(image, "invalid image");
  await userEvent.click(stop);
  expect(onApply).toHaveBeenCalledExactlyOnceWith("stop", saved, saved);
  await expect.element(image).toHaveValue("invalid image");
});
