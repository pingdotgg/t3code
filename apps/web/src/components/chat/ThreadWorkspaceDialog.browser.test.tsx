import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ThreadWorkspaceDialogHost } from "./ThreadWorkspaceDialog";

const environmentId = EnvironmentId.make("local");
const state = vi.hoisted(() => ({
  dialogAtom: Symbol("threadWorkspaceDialogAtom"),
  request: null as unknown,
  projects: [] as Array<Record<string, unknown>>,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === state.dialogAtom
        ? state.request
        : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest),
  };
});
vi.mock("../../state/threadWorkspace", () => ({
  threadWorkspaceDialogAtom: state.dialogAtom,
  openThreadWorkspaceDialog: () => {},
  closeThreadWorkspaceDialog: () => {},
}));
vi.mock("../../state/projects", () => ({ projectEnvironment: { moveThreadWorkspace: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => {} }));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => ({ projectId: ProjectId.make("current"), worktreePath: null }),
  useProject: () => state.projects[0],
  useProjects: () => state.projects,
}));

describe("ThreadWorkspaceDialog", () => {
  it("finds accented project names typed or stored with decomposed accents", async () => {
    state.request = {
      thread: { environmentId, threadId: ThreadId.make("thread") },
      mode: "project",
    };
    state.projects = ["Current", "Café", "Résumé", "Other"].map((title, index) => ({
      id: ProjectId.make(index === 0 ? "current" : `project-${index}`),
      environmentId,
      title,
      workspaceRoot: `/work/project-${index}`,
      archivedAt: null,
      isScratch: false,
    }));
    await using _screen = await render(<ThreadWorkspaceDialogHost />);
    const search = page.getByPlaceholder("Search projects");

    await search.fill("Café");
    await expect.element(page.getByText("Café", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Other", { exact: true })).not.toBeInTheDocument();

    await search.fill("résumé");
    await expect.element(page.getByText("Résumé", { exact: true })).toBeVisible();
  });
});
