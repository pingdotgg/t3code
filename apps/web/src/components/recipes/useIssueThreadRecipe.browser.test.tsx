import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, IssueTrackerKind, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";

import { takePendingRecipe } from "./recipeStore";
import { useIssueThreadRecipe } from "./useIssueThreadRecipe";

const state = vi.hoisted(() => ({ newThread: vi.fn(), query: vi.fn() }));
vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  executeAtomQuery: ((_registry: unknown, atom: unknown) => state.query(atom)) as never,
}));
vi.mock(import("~/state/issues"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    issueEnvironment: {
      ...original.issueEnvironment,
      detail: ((target: unknown) => ({ read: "detail", target })) as never,
      children: ((target: unknown) => ({ read: "children", target })) as never,
    },
  };
});

const environmentId = EnvironmentId.make("environment");
const reference = {
  projectId: ProjectId.make("project"),
  tracker: IssueTrackerKind.make("azure-devops"),
  host: "dev.azure.com",
  scope: "acme/Web",
  key: "7",
};
const detail = {
  ...reference,
  displayKey: "#7",
  title: "Composer loses focus",
  url: "https://dev.azure.com/acme/Web/_workitems/edit/7",
  state: { category: "open", name: "Active" },
  body: "<p>Typing drops focus.</p>",
  acceptanceCriteria: "<ul><li>Focus stays</li></ul>",
};

function Harness() {
  const recipe = useIssueThreadRecipe();
  return (
    <button type="button" onClick={() => void recipe.start({ environmentId, reference })}>
      Start
    </button>
  );
}

function setup(children: "ok" | "fail", detailRead: "ok" | "fail" = "ok") {
  state.newThread.mockReset();
  state.query.mockReset();
  state.query.mockImplementation(async (atom: { read: string }) => {
    if (atom.read === "detail") {
      return detailRead === "ok"
        ? { _tag: "Success", value: detail }
        : { _tag: "Failure", cause: new Error("down") };
    }
    return children === "ok"
      ? {
          _tag: "Success",
          value: [
            {
              parentKey: "7",
              hiddenCount: 0,
              tasks: [
                {
                  key: "8",
                  displayKey: "#8",
                  title: "Fix blur",
                  url: "https://dev.azure.com/acme/Web/_workitems/edit/8",
                  state: { category: "open", name: "To Do" },
                  assignees: [],
                },
              ],
            },
          ],
        }
      : { _tag: "Failure", cause: new Error("no children") };
  });
}

it("opens a thread with the work item's context, linked to it on send", async () => {
  setup("ok");
  const draftId = DraftId.make("draft-item");
  const threadId = ThreadId.make("item-thread");
  state.newThread.mockResolvedValue({ draftId, threadId });
  await using screen = await render(<Harness />);

  await userEvent.click(screen.getByRole("button", { name: "Start" }));

  await vi.waitFor(() => expect(state.newThread).toHaveBeenCalledTimes(1));
  const prompt = useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "";
  expect(prompt).toContain("Work on work item #7: `Composer loses focus`");
  expect(prompt).toContain("- Focus stays");
  expect(prompt).toContain("- #8 `Fix blur` (To Do, unassigned)");
  expect(prompt).toContain("Azure DevOps is read-only for this thread");
  expect(takePendingRecipe(scopeThreadRef(environmentId, threadId))).toEqual({
    linkIssue: {
      tracker: "azure-devops",
      host: "dev.azure.com",
      scope: "acme/Web",
      key: "7",
      projectId: "project",
      url: detail.url,
      displayKey: "#7",
      title: "Composer loses focus",
    },
  });
});

it("still opens the thread when the children cannot be read, without claiming none", async () => {
  setup("fail");
  const draftId = DraftId.make("draft-no-children");
  state.newThread.mockResolvedValue({ draftId, threadId: ThreadId.make("t2") });
  await using screen = await render(<Harness />);

  await userEvent.click(screen.getByRole("button", { name: "Start" }));

  await vi.waitFor(() => expect(state.newThread).toHaveBeenCalledTimes(1));
  const prompt = useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "";
  expect(prompt).toContain("Composer loses focus");
  expect(prompt).not.toContain("Child items");
});

it("opens nothing when the work item cannot be read", async () => {
  setup("ok", "fail");
  await using screen = await render(<Harness />);

  await userEvent.click(screen.getByRole("button", { name: "Start" }));

  await vi.waitFor(() => expect(state.query).toHaveBeenCalledTimes(1));
  expect(state.newThread).not.toHaveBeenCalled();
});
