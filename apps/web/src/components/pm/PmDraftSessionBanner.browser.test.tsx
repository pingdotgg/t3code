import { EnvironmentId, MetaProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { usePmDraftSessionBanner } from "./PmDraftSessionBanner";

const queries = vi.hoisted(() => ({ board: vi.fn(), workspace: vi.fn() }));
vi.mock("~/state/pmBoard", () => ({
  usePmBoard: (environmentId: unknown, threadId: unknown) => queries.board(environmentId, threadId),
  usePmBoardActions: () => ({}),
  usePmRoleChangePending: () => false,
  pmBoardEnvironment: {},
}));
vi.mock("~/state/metaProjects", () => ({
  useMetaProject: (environmentId: unknown, metaProjectId: unknown) =>
    queries.workspace(environmentId, metaProjectId),
}));
vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => EnvironmentId.make("workspace-owner"),
}));

function setup() {
  queries.board.mockReset().mockReturnValue({ board: { role: "pm", metaProjectId: "platform" } });
  queries.workspace.mockReset().mockImplementation((environmentId) => ({
    data: environmentId === "workspace-owner" ? { title: "Platform" } : null,
  }));
}

function DraftNotice(props: { readonly sendMayLeaveDraftThread: boolean }) {
  const banner = usePmDraftSessionBanner({
    environmentId: EnvironmentId.make("remote-member"),
    draftThreadId: ThreadId.make("remote-pm-draft"),
    project: null,
    environmentLabel: "Remote member",
    sendMayLeaveDraftThread: props.sendMayLeaveDraftThread,
    sendBusy: false,
  });
  return <div>{banner?.title}</div>;
}

it("a PM draft on a remote member reads its role there and names the primary-owned workspace", async () => {
  setup();
  await using screen = await render(<DraftNotice sendMayLeaveDraftThread={false} />);
  await expect.element(screen.getByText("PM session for Platform")).toBeVisible();
  expect(queries.board).toHaveBeenLastCalledWith(
    EnvironmentId.make("remote-member"),
    ThreadId.make("remote-pm-draft"),
  );
  expect(queries.workspace).toHaveBeenLastCalledWith(
    EnvironmentId.make("workspace-owner"),
    MetaProjectId.make("platform"),
  );
});

it("a send that leaves the draft disables its board query and re-enables it when returning", async () => {
  setup();
  await using screen = await render(<DraftNotice sendMayLeaveDraftThread={false} />);
  await screen.rerender(<DraftNotice sendMayLeaveDraftThread={true} />);
  expect(queries.board).toHaveBeenLastCalledWith(null, null);
  await expect.element(screen.getByText("PM session for Platform")).not.toBeInTheDocument();
  await screen.rerender(<DraftNotice sendMayLeaveDraftThread={false} />);
  expect(queries.board).toHaveBeenLastCalledWith(
    EnvironmentId.make("remote-member"),
    ThreadId.make("remote-pm-draft"),
  );
  await expect.element(screen.getByText("PM session for Platform")).toBeVisible();
});
