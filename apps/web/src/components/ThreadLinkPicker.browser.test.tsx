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
    lineage: {
      rootThreadId: ThreadId.make("deploy"),
      parentThreadId: null,
      relationshipToParent: null,
    },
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
    isSettled: true,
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
  let remotePending = true;
  let localFailed = false;
  using _search = vi.spyOn(queries, "useThreadSearch").mockImplementation((ids, query) => ({
    matches: [],
    query,
    isPending: ids.includes(remote) && query !== "" && remotePending,
    isSettled: true,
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
  await expect.element(screen.getByRole("status")).toHaveTextContent("Searching…");

  localFailed = true;
  await screen.rerender(picker());
  await expect.element(screen.getByRole("status")).toHaveTextContent("Search failed");

  localFailed = false;
  _threads.mockReturnValue([
    {
      environmentId: remote,
      id: ThreadId.make("older"),
      projectId: ProjectId.make("application"),
      title: "Older notes",
      archivedAt: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
      lineage: {
        rootThreadId: ThreadId.make("older"),
        parentThreadId: null,
        relationshipToParent: null,
      },
    } as ReturnType<typeof entities.useVisibleThreadShells>[number],
  ]);
  await screen.rerender(picker());
  await expect.element(screen.getByText(/No matching active threads on/)).toBeVisible();

  _threads.mockReturnValue([]);
  remotePending = false;
  await screen.rerender(picker());
  await expect.element(screen.getByRole("status")).toHaveTextContent("No active threads found.");
});
