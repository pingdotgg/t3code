import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("question-review-all"),
  createdAt: "2026-12-03T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "rollout",
      header: "Rollout",
      question: "How should this ship?",
      options: [
        { label: "Incremental", description: "One module at a time" },
        { label: "All at once", description: "Big bang" },
      ],
      multiSelect: false,
    },
    {
      id: "testing",
      header: "Testing",
      question: "How much testing?",
      options: [{ label: "Full suite", description: "Run everything" }],
      multiSelect: true,
    },
    {
      id: "timing",
      header: "Timing",
      question: "When should it land?",
      options: [{ label: "Today", description: "Ship it now" }],
      multiSelect: false,
      allowCustomAnswer: false,
    },
  ],
};

type PanelProps = ComponentProps<typeof ComposerPendingUserInputPanel>;

function view(overrides: Partial<PanelProps> = {}) {
  return (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[prompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{}}
      questionIndex={0}
      onToggleOption={() => {}}
      onAdvance={() => {}}
      onDismiss={() => {}}
      {...overrides}
    />
  );
}

it("starts in wizard mode and toggles between one question and all questions", async () => {
  await using screen = await render(view());
  await expect.element(screen.getByText("How should this ship?", { exact: true })).toBeVisible();
  expect(screen.getByText("How much testing?", { exact: true }).query()).toBeNull();

  const toggle = screen.getByRole("button", { name: "Review all questions" });
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();

  await expect.element(screen.getByText("How much testing?", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("When should it land?", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Show one question at a time" }))
    .toHaveAttribute("aria-pressed", "true");

  await screen.getByRole("button", { name: "Show one question at a time" }).click();
  expect(screen.getByText("How much testing?", { exact: true }).query()).toBeNull();
  await expect.element(screen.getByText("How should this ship?", { exact: true })).toBeVisible();
});

it("renders every question's free-text choice as a visible, editable answer", async () => {
  const onChangeCustomAnswer = vi.fn();
  await using screen = await render(view({ reviewAll: true, onChangeCustomAnswer }));

  const choices = screen.container.querySelectorAll("[data-pending-user-input-custom-choice]");
  expect(choices).toHaveLength(2);
  for (const choice of choices) expect(choice.textContent).toContain("Type your own answer");
  for (const header of ["Rollout", "Testing"]) {
    await expect.element(screen.getByLabelText(`Your answer to ${header}`)).toBeVisible();
  }

  await userEvent.fill(screen.getByLabelText("Your answer to Testing"), "my own answer");
  expect(onChangeCustomAnswer).toHaveBeenCalledWith("testing", "my own answer");
});

it("edits the matching question and jumps to it in review-all mode", async () => {
  const onToggleOption = vi.fn();
  const onGoToQuestion = vi.fn();
  await using screen = await render(
    view({
      reviewAll: true,
      questionIndex: 1,
      onToggleOption,
      onGoToQuestion,
      answers: { rollout: { selectedOptionValues: ["Incremental"] } },
    }),
  );

  await screen.getByRole("button", { name: /Full suite/ }).click();
  expect(onToggleOption).toHaveBeenCalledWith("testing", "Full suite");
  expect(onToggleOption).toHaveBeenCalledTimes(1);

  await screen.getByRole("button", { name: "Go to question Rollout" }).click();
  expect(onGoToQuestion).toHaveBeenCalledWith(0);
  await expect
    .element(screen.getByRole("button", { name: "Go to question Rollout" }))
    .toHaveAttribute("aria-current", "step");
  expect(
    screen
      .getByRole("button", { name: "Go to question Testing" })
      .element()
      .getAttribute("aria-current"),
  ).toBeNull();
});

it("hides the free-text choice when a question disallows custom answers", async () => {
  await using screen = await render(view({ reviewAll: true }));
  expect(
    screen.container.querySelector('[data-pending-user-input-custom-choice="timing"]'),
  ).toBeNull();
});
