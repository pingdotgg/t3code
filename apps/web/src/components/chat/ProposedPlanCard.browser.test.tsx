import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ProposedPlanCard } from "./ProposedPlanCard";

const writeFile = vi.hoisted(() =>
  vi.fn<(request: unknown) => Promise<{ _tag: "Success"; value: { relativePath: string } }>>(),
);

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (() => true) as never,
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => writeFile) as never,
}));

it("saves the plan once when Enter is pressed in the workspace path field", async () => {
  const pending = Promise.withResolvers<{
    _tag: "Success";
    value: { relativePath: string };
  }>();
  writeFile.mockReturnValue(pending.promise);
  const environmentId = EnvironmentId.make("environment-local");

  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={"# Migration Plan\n\n- Step 1\n"}
      environmentId={environmentId}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await screen.getByRole("button", { name: "Plan actions" }).click();
  await page.getByRole("menuitem", { name: "Save to workspace" }).click();
  await page.getByRole("textbox", { name: "Workspace path" }).fill("plans/migration.md");
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{Enter}");

  expect(writeFile).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      cwd: "/workspace",
      relativePath: "plans/migration.md",
      contents: "# Migration Plan\n\n- Step 1\n",
    },
  });
  pending.resolve({ _tag: "Success", value: { relativePath: "plans/migration.md" } });
  await expect
    .element(page.getByRole("dialog", { name: "Save plan to workspace" }))
    .not.toBeInTheDocument();
});

it.each(["\n", "\r\n", "\r"])("collapses a 22-line plan joined by %j", async (separator) => {
  const plan = ["# Plan", ...Array.from({ length: 21 }, (_, i) => `- Step ${i + 1}`)].join(
    separator,
  );

  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={plan}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("button", { name: "Expand plan" })).toBeVisible();
  await expect.element(screen.getByText("Step 21")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Expand plan" }).click();
  await expect.element(screen.getByText("Step 21")).toBeVisible();
});
