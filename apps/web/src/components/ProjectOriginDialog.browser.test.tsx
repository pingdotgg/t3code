import { EnvironmentId, ProjectId, type VcsOriginResult } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const environmentId = EnvironmentId.make("environment:origin");
const projectRef = { environmentId, projectId: ProjectId.make("project:app") };

const state = vi.hoisted(() => ({
  origin: null as VcsOriginResult | null,
  saved: [] as unknown[],
  tested: [] as unknown[],
  testResult: { failure: null, defaultBranch: "main" } as {
    failure: string | null;
    defaultBranch: string | null;
  },
}));

vi.mock(
  import("../state/entities"),
  () =>
    ({
      readProject: () => ({ id: "project:app" }),
      subscribeProject: () => () => undefined,
      useProject: () => ({ title: "app", workspaceRoot: "/home/me/app" }),
      useEnvironmentSupportsProjectOrigin: () => true,
      readEnvironmentSupportsProjectOrigin: () => true,
    }) as never,
);
vi.mock(
  import("../state/environments"),
  () =>
    ({
      readPrimaryEnvironmentId: () => environmentId,
      usePrimaryEnvironmentId: () => environmentId,
    }) as never,
);
vi.mock(import("../state/server"), () => ({ environmentServerConfigsAtom: "configs" }) as never);
vi.mock(import("../state/session"), () => ({ useEnvironmentScope: () => true }) as never);
vi.mock(
  import("../state/query"),
  () =>
    ({
      useEnvironmentQuery: () => ({ data: state.origin, error: null, isPending: false }),
    }) as never,
);
vi.mock(
  import("../state/vcs"),
  () =>
    ({
      vcsEnvironment: { origin: () => "origin", setOrigin: "set", testRemote: "test" },
    }) as never,
);
vi.mock(
  import("../state/use-atom-command"),
  () =>
    ({
      useAtomCommand: (command: string) => async (value: { input: unknown }) => {
        if (command === "set") {
          state.saved.push(value.input);
          return {
            _tag: "Success",
            value: { createdRepository: state.origin?.repositoryRoot === null },
          };
        }
        state.tested.push(value.input);
        return { _tag: "Success", value: state.testResult };
      },
    }) as never,
);
vi.mock(import("../localApi"), () => ({ readLocalApi: () => null }) as never);
vi.mock(
  import("../state/threadFolderLaunch"),
  () => ({ findThreadFolderProject: () => null }) as never,
);

import { render } from "../../test/render";
import { openProjectOrigin, ProjectOriginDialogHost } from "./ProjectOriginDialog";

const open = (origin: VcsOriginResult) => {
  state.origin = origin;
  state.saved = [];
  state.tested = [];
  state.testResult = { failure: null, defaultBranch: "main" };
  openProjectOrigin(projectRef);
};

describe("ProjectOriginDialog", () => {
  it("shows the folder's address, tests a new one and saves it", async () => {
    open({
      repositoryRoot: "/home/me/app",
      isRepositoryRoot: true,
      url: "https://github.com/someone/old.git",
    });
    await using _screen = await render(<ProjectOriginDialogHost />);
    const address = page.getByLabelText("Address");
    await expect.element(address).toHaveValue("https://github.com/someone/old.git");
    await expect.element(page.getByRole("button", { name: "Open in browser" })).toBeVisible();

    await address.fill("owner/app");
    await expect.element(page.getByText("Saves as https://github.com/owner/app.git")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Test connection" }));
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Connected. Its default branch is main.");
    expect(state.tested).toEqual([
      { cwd: "/home/me/app", url: "https://github.com/owner/app.git" },
    ]);

    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect
      .poll(() => state.saved)
      .toEqual([{ cwd: "/home/me/app", url: "https://github.com/owner/app.git" }]);
    await expect.element(page.getByLabelText("Address")).not.toBeInTheDocument();
  });

  it("says a plain folder becomes a repository, and why a test failed", async () => {
    open({ repositoryRoot: null, isRepositoryRoot: false, url: null });
    await using _screen = await render(<ProjectOriginDialogHost />);
    await expect
      .element(page.getByText("This folder is not a Git repository yet. Saving starts one here."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Save" })).toBeDisabled();

    await page.getByLabelText("Address").fill("/home/me/elsewhere");
    await expect.element(page.getByRole("button", { name: "Test connection" })).toBeDisabled();

    state.testResult = { failure: "not-found", defaultBranch: null };
    await page.getByLabelText("Address").fill("git@github.com:owner/missing.git");
    await userEvent.click(page.getByRole("button", { name: "Test connection" }));
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("No repository there, or this machine's account cannot see it.");
  });

  it("leaves a repository the folder is only inside alone", async () => {
    open({ repositoryRoot: "/home/me", isRepositoryRoot: false, url: null });
    await using _screen = await render(<ProjectOriginDialogHost />);
    await expect.element(page.getByText(/inside the Git repository at \/home\/me/)).toBeVisible();
    await expect.element(page.getByLabelText("Address")).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});
