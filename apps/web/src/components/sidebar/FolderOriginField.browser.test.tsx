import { EnvironmentId, type VcsOriginResult } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const environmentId = EnvironmentId.make("environment:folder-origin");

const state = vi.hoisted(() => ({
  origin: null as VcsOriginResult | null,
  saved: [] as unknown[],
  results: [] as boolean[],
}));

vi.mock(
  import("../../state/entities"),
  () => ({ useEnvironmentSupportsProjectOrigin: () => true }) as never,
);
vi.mock(import("../../state/session"), () => ({ useEnvironmentScope: () => true }) as never);
vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: () => ({ data: state.origin, error: null, isPending: false }),
    }) as never,
);
vi.mock(
  import("../../state/vcs"),
  () =>
    ({
      vcsEnvironment: { origin: () => "origin", setOrigin: "set", testRemote: "test" },
    }) as never,
);
vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand: (command: string) => async (value: { input: unknown }) => {
        if (command === "set") state.saved.push(value.input);
        return command === "set"
          ? { _tag: "Success", value: { createdRepository: false } }
          : { _tag: "Success", value: { failure: null, defaultBranch: "main" } };
      },
    }) as never,
);
vi.mock(import("../../localApi"), () => ({ readLocalApi: () => null }) as never);

import { render } from "../../../test/render";
import { FolderOriginField, useFolderOrigin } from "./FolderOriginField";

const folder = {
  environmentId,
  workspaceRoot: "/home/me/kanshuju",
  name: "kanshuju",
};

/** The parts of the Customize dialog the field works with: its directory and its Save. */
function Harness() {
  const [root, setRoot] = useState(folder.workspaceRoot);
  const origin = useFolderOrigin(folder, root);
  return (
    <div>
      <button type="button" onClick={() => setRoot("/home/me/elsewhere")}>
        Change directory
      </button>
      <FolderOriginField origin={origin} />
      <button
        type="button"
        disabled={origin.blocksSave}
        onClick={() => void origin.saveFirst().then((saved) => state.results.push(saved))}
      >
        Save folder
      </button>
    </div>
  );
}

const reset = (origin: VcsOriginResult) => {
  state.origin = origin;
  state.saved = [];
  state.results = [];
};

describe("FolderOriginField", () => {
  it("shows the folder's repository and saves a new one with the folder", async () => {
    reset({
      repositoryRoot: folder.workspaceRoot,
      isRepositoryRoot: true,
      url: "https://github.com/someone/old.git",
    });
    await using _screen = await render(<Harness />);
    const field = page.getByLabelText("GitHub repository");
    await expect.element(field).toHaveValue("https://github.com/someone/old.git");

    await field.fill("owner/kanshuju");
    await userEvent.click(page.getByRole("button", { name: "Test connection" }));
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Connected. Its default branch is main.");

    await userEvent.click(page.getByRole("button", { name: "Save folder" }));
    await expect.poll(() => state.results).toEqual([true]);
    expect(state.saved).toEqual([
      { cwd: folder.workspaceRoot, url: "https://github.com/owner/kanshuju.git" },
    ]);
  });

  it("holds the folder's Save while the address is not one", async () => {
    reset({ repositoryRoot: folder.workspaceRoot, isRepositoryRoot: true, url: null });
    await using _screen = await render(<Harness />);
    await page.getByLabelText("GitHub repository").fill("not an address");
    await expect.element(page.getByRole("button", { name: "Save folder" })).toBeDisabled();
  });

  it("steps aside while the dialog changes the folder's directory", async () => {
    reset({ repositoryRoot: folder.workspaceRoot, isRepositoryRoot: true, url: null });
    await using _screen = await render(<Harness />);
    await page.getByLabelText("GitHub repository").fill("owner/kanshuju");
    await userEvent.click(page.getByRole("button", { name: "Change directory" }));
    await expect.element(page.getByLabelText("GitHub repository")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Save folder" }));
    await expect.poll(() => state.results).toEqual([true]);
    expect(state.saved).toEqual([]);
  });
});
