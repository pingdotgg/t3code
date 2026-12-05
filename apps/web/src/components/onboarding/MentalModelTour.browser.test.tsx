import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { TOUR_STORAGE_KEY } from "./guidedTour.logic";
import { MentalModelTour } from "./MentalModelTour";

function renderTour({
  isFirstThread = true,
  basicTurnCompleted = false,
}: { readonly isFirstThread?: boolean; readonly basicTurnCompleted?: boolean } = {}) {
  localStorage.removeItem(TOUR_STORAGE_KEY);
  return render(
    <MentalModelTour isFirstThread={isFirstThread} basicTurnCompleted={basicTurnCompleted} />,
  );
}

const tour = () => page.getByRole("region", { name: "Guided tour" });

it("stays out of the way unless it is the first thread", async () => {
  await using _screen = await renderTour({ isFirstThread: false });
  await expect.element(tour()).not.toBeInTheDocument();
});

it("skip closes the card and keeps it closed after a rerender", async () => {
  await using screen = await renderTour();
  await userEvent.click(screen.getByRole("button", { name: "Skip tour" }));

  await expect.element(tour()).not.toBeInTheDocument();
  expect(JSON.parse(localStorage.getItem(TOUR_STORAGE_KEY)!)).toMatchObject({
    status: "dismissed",
  });

  await screen.rerender(<MentalModelTour isFirstThread />);
  await expect.element(tour()).not.toBeInTheDocument();
});

it("explains a concept only when asked", async () => {
  await using screen = await renderTour();
  await expect.element(page.getByText(/A provider is the coding agent/i)).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Why this matters" }));
  await expect.element(page.getByText(/A provider is the coding agent/i)).toBeVisible();
  await expect.element(page.getByText("The coding agent that acts on your prompt.")).toBeVisible();
});

it("hides delegate_task until a basic turn is complete", async () => {
  await using screen = await renderTour({ basicTurnCompleted: false });
  await expect.element(page.getByText(/Ready for parallel work/i)).not.toBeInTheDocument();

  await screen.rerender(<MentalModelTour isFirstThread basicTurnCompleted />);
  await expect.element(page.getByText(/Ready for parallel work/i)).toBeVisible();
});

it("walks all six steps and persists completion", async () => {
  await using screen = await renderTour();
  for (let step = 0; step < 5; step += 1) {
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
  }
  await expect.element(page.getByText("Link a pull request")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Done" }));
  await expect.element(tour()).not.toBeInTheDocument();
  expect(JSON.parse(localStorage.getItem(TOUR_STORAGE_KEY)!)).toMatchObject({
    status: "completed",
    stepIndex: 5,
  });
});
