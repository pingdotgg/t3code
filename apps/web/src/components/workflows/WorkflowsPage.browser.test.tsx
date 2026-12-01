import { EnvironmentId } from "@t3tools/contracts";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { LayoutPageLocationContext } from "../../layout/pageNavigation";
import { WorkflowsPage } from "./WorkflowsPage";

const environmentId = EnvironmentId.make("laptop");

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: (() => [environmentId]) as never,
  useEnvironments: (() => ({ environments: [{ environmentId, label: "Laptop" }] })) as never,
  usePrimaryEnvironmentId: (() => environmentId) as never,
}));
vi.mock("./useWorkflowEnvironmentIds", () => ({
  useWorkflowEnvironmentIds: () => [environmentId],
}));
vi.mock("./WorkflowRunsView", () => ({
  WorkflowRunsView: () => <div>Run list</div>,
  WorkflowsEmpty: () => null,
}));
vi.mock("./WorkflowPane", () => ({ default: () => <div>Run pane</div> }));

const location = {
  href: "/workflows",
  pathname: "/workflows",
  hash: "",
  search: { run: "run-1", pane: [{ thread: "thread-2" }] },
};

async function renderInPane(width: number) {
  const container = document.createElement("div");
  container.style.width = `${width}px`;
  container.style.height = "600px";
  container.style.display = "flex";
  return render(
    <LayoutPageLocationContext value={location}>
      <WorkflowsPage />
    </LayoutPageLocationContext>,
    { container, router: "/workflows" },
  );
}

describe("WorkflowsPage", () => {
  it("gives a narrow pane on a wide window only the open run pane", async () => {
    await page.viewport(1400, 900);
    await using screen = await renderInPane(460);

    const aside = screen.getByRole("complementary");
    await expect.element(aside.getByText("Run pane")).toBeVisible();
    await expect.element(screen.getByText("Run list")).not.toBeVisible();
    expect(aside.element().getBoundingClientRect().width).toBe(460);
  });

  it("splits the list and the run pane once the pane itself is wide", async () => {
    await page.viewport(1400, 900);
    await using screen = await renderInPane(1000);

    await expect.element(screen.getByText("Run list")).toBeVisible();
    const aside = screen.getByRole("complementary");
    await expect.element(aside.getByText("Run pane")).toBeVisible();
    expect(aside.element().getBoundingClientRect().width).toBe(500);
  });
});
