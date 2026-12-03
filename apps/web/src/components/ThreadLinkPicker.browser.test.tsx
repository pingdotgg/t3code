import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import * as entities from "~/state/entities";
import * as environments from "~/state/environments";
import * as queries from "~/state/queries";
import { render } from "../../test/render";
import { ThreadLinkPicker } from "./ThreadLinkPicker";

vi.mock(import("~/state/entities"), { spy: true });
vi.mock(import("~/state/environments"), { spy: true });
vi.mock(import("~/state/queries"), { spy: true });

it("waits for the local search before explaining that a match is elsewhere", async () => {
  const here = EnvironmentId.make("laptop");
  const remote = EnvironmentId.make("remote");
  const remoteThread = {
    environmentId: remote,
    id: ThreadId.make("deploy"),
    projectId: ProjectId.make("application"),
    title: "Deploy fix",
    archivedAt: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as ReturnType<typeof entities.useVisibleThreadShells>[number];
  using _threads = vi.spyOn(entities, "useVisibleThreadShells").mockReturnValue([remoteThread]);
  using _environments = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([here, remote]);
  let localSearch: "pending" | "failed" | "settled" = "pending";
  using _search = vi.spyOn(queries, "useThreadSearch").mockImplementation((ids, query) => ({
    matches: [],
    query,
    isPending: ids.includes(here) && query !== "" && localSearch === "pending",
    failed: ids.length === 1 && ids[0] === here && query !== "" && localSearch === "failed",
  }));
  const picker = () => (
    <ThreadLinkPicker
      environmentId={here}
      pending={false}
      isLinked={() => false}
      onSelect={vi.fn()}
    />
  );
  await using screen = await render(picker());
  await screen.getByPlaceholder("Search threads or projects...").fill("deploy");
  await expect.element(screen.getByText("Searching…")).toBeVisible();

  localSearch = "failed";
  await screen.rerender(picker());
  await expect.element(screen.getByText("Search failed")).toBeVisible();

  localSearch = "settled";
  await screen.rerender(picker());
  await expect.element(screen.getByText(/No matching active threads on/)).toBeVisible();
});

it("keeps searching while another environment may still hold a match", async () => {
  const here = EnvironmentId.make("laptop");
  const remote = EnvironmentId.make("remote");
  using _threads = vi.spyOn(entities, "useVisibleThreadShells").mockReturnValue([]);
  using _environments = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([here, remote]);
  let remoteSearch: "pending" | "settled" | "matched" = "pending";
  let localFailed = false;
  using _search = vi.spyOn(queries, "useThreadSearch").mockImplementation((ids, query) => ({
    matches:
      ids.includes(remote) && remoteSearch === "matched"
        ? [
            {
              environmentId: remote,
              threadId: ThreadId.make("older"),
              projectId: ProjectId.make("application"),
              source: "user",
              snippet: "Older notes",
              messageCreatedAt: null,
            },
          ]
        : [],
    query,
    isPending: ids.includes(remote) && query !== "" && remoteSearch === "pending",
    failed: ids.includes(here) && query !== "" && localFailed,
  }));
  const picker = () => (
    <ThreadLinkPicker
      environmentId={here}
      pending={false}
      isLinked={() => false}
      onSelect={vi.fn()}
    />
  );
  await using screen = await render(picker());
  await screen.getByPlaceholder("Search threads or projects...").fill("older notes");
  await vi.waitFor(() => {
    expect(screen.getByRole("status").element().textContent).toBe("Searching…");
  });

  remoteSearch = "settled";
  await screen.rerender(picker());
  await expect.element(screen.getByRole("status")).toHaveTextContent("No active threads found.");

  localFailed = true;
  remoteSearch = "pending";
  await screen.rerender(picker());
  await expect.element(screen.getByRole("status")).toHaveTextContent("Search failed");

  localFailed = false;
  remoteSearch = "matched";
  await screen.rerender(picker());
  await expect.element(screen.getByText(/No matching active threads on/)).toBeVisible();

  remoteSearch = "pending";
  _threads.mockReturnValue([
    {
      environmentId: remote,
      id: ThreadId.make("older"),
      projectId: ProjectId.make("application"),
      title: "Older notes",
      archivedAt: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    } as ReturnType<typeof entities.useVisibleThreadShells>[number],
  ]);
  await screen.rerender(picker());
  await expect.element(screen.getByText(/No matching active threads on/)).toBeVisible();
});
