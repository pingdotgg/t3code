import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  MinecraftModsError,
  type MinecraftModInstallInput,
  type MinecraftModInstallResult,
  type MinecraftModsListResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "../../state/environments";

const mocks = vi.hoisted(() => ({
  install:
    vi.fn<
      (value: {
        input: MinecraftModInstallInput;
      }) => Promise<AtomCommandResult<MinecraftModInstallResult, MinecraftModsError>>
    >(),
  upload: vi.fn<(environmentId: string, file: File) => Promise<string>>(),
  mods: null as MinecraftModsListResult | null,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => mocks.install) as never,
}));
vi.mock(import("../../lib/attachmentUploadQueue"), async (original) => ({
  ...(await original()),
  uploadFileOnce: mocks.upload,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: mocks.mods,
    error: null,
    isPending: false,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => true) as never,
}));

import { MachineMods } from "./MinecraftModsPage";

const environment = {
  environmentId: EnvironmentId.make("mac"),
  label: "Mac",
  connection: { phase: "connected" },
  serverConfig: { environment: { capabilities: { minecraftMods: true } } },
} as unknown as EnvironmentPresentation;

const folder = (minecraftVersion: string) => ({
  id: `lunar/main/mods/fabric-${minecraftVersion}`,
  profile: "main",
  loader: "fabric" as const,
  minecraftVersion,
  mods: [],
});

function setup(mods: MinecraftModsListResult) {
  mocks.mods = mods;
  mocks.install.mockReset();
  mocks.upload.mockReset().mockResolvedValue("attachment-1");
}

it("keeps a chosen file after a failure, so choosing a version is the only step left", async () => {
  setup({ lunarInstalled: true, folders: [folder("26.4.1"), folder("26.2")] });
  mocks.install.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(new MinecraftModsError({ reason: "choose-folder", available: ["Fabric 26.2"] })),
    ),
  );
  mocks.install.mockResolvedValueOnce(
    AsyncResult.success({
      installed: [
        { ...folder("26.2"), name: "Dock", version: "1.0.0" },
        { ...folder("26.2"), name: "Dock Library", version: "1.0.0" },
      ],
      mayAlsoNeed: [],
    }),
  );
  await using _screen = await render(<MachineMods environment={environment} />);

  const jar = new File(["jar"], "dock.jar");
  await userEvent.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, jar);
  await expect.element(page.getByText(/Choose where to install it/)).toBeVisible();

  await userEvent.click(page.getByRole("combobox", { name: "Install to" }));
  await userEvent.click(page.getByRole("option", { name: "Fabric 26.2 · main" }));
  await userEvent.click(page.getByRole("button", { name: "Install", exact: true }));

  await expect
    .element(page.getByText(/^Installed Dock and Dock Library for Fabric 26\.2\./))
    .toBeVisible();
  expect(mocks.install.mock.calls.map(([call]) => call.input)).toEqual([
    { mod: { attachmentId: "attachment-1" } },
    { mod: { attachmentId: "attachment-1" }, folderId: folder("26.2").id },
  ]);
  await expect.element(page.getByLabelText("Mod link or name")).toHaveValue("");
});
