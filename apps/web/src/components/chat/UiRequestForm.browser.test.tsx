import "~/index.css";

import type { ShowUiResult, ShowUiView } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { UiRequestForm } from "./UiRequestForm";
import UiComposition from "./UiComposition";

it("restores an unsent plan and delivers it only on explicit submit", async () => {
  const onAnswer = vi.fn<(result: ShowUiResult) => Promise<void>>().mockResolvedValue(undefined);
  const view: ShowUiView = {
    type: "plan",
    title: "Pick a rollout",
    plans: [
      { id: "pilot", title: "Pilot", detail: "One team" },
      { id: "all", title: "Everyone", detail: "All teams" },
    ],
  };
  const form = <UiRequestForm view={view} draftKey="test:ui-plan" onAnswer={onAnswer} />;
  await using screen = await render(form);
  await screen.getByText("Everyone", { exact: true }).click();
  await screen.getByRole("textbox", { name: "Note" }).fill("Notify support");
  await screen.rerender(null);
  await screen.rerender(form);
  await expect.element(screen.getByRole("radio", { name: /Everyone/ })).toBeChecked();
  await expect.element(screen.getByRole("textbox")).toHaveValue("Notify support");
  expect(onAnswer).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Submit" }).click();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    status: "submitted",
    answer: { type: "plan", planId: "all", note: "Notify support" },
  });
});

it.each(["Cancel", "Submit"])("sends only the explicit checklist %s result", async (action) => {
  const onAnswer = vi.fn<(result: ShowUiResult) => Promise<void>>().mockResolvedValue(undefined);
  await using screen = await render(
    <UiRequestForm
      draftKey={`test:checklist:${action}`}
      view={{
        type: "checklist",
        title: "Before release",
        items: [
          { id: "backup", label: "Back up" },
          { id: "notify", label: "Notify team" },
        ],
      }}
      onAnswer={onAnswer}
    />,
  );
  await screen.getByRole("checkbox", { name: "Back up" }).click();
  expect(onAnswer).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: action }).click();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith(
    action === "Cancel"
      ? { status: "cancelled" }
      : { status: "submitted", answer: { type: "checklist", checkedIds: ["backup"] } },
  );
});

it("validates named catalog fields, restores a draft, and submits only their values", async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined);
  const view = {
    type: "composition",
    mode: "question",
    title: "Contact",
    source: `root = Stack([FormControl("Notes", Input("notes", "Write notes", "text", { required: true })), Button("Continue", @ToAssistant("Ignore"))])`,
  } as const;
  const form = (
    <UiComposition
      view={view}
      draftKey="test:ui-composition"
      readOnly={false}
      result={null}
      onAnswer={onAnswer}
    />
  );
  await using screen = await render(form);
  await screen.getByRole("button", { name: "Submit" }).click();
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await screen.getByRole("textbox").fill("Notify support");
  await screen.getByRole("button", { name: "Continue" }).click();
  await screen.rerender(null);
  await screen.rerender(form);
  await expect.element(screen.getByRole("textbox")).toHaveValue("Notify support");
  expect(onAnswer).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Submit" }).click();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    status: "submitted",
    answer: { type: "composition", values: { notes: "Notify support" } },
  });
});

it("keeps display tab exploration local and never dispatches an OpenUrl action", async () => {
  const onAnswer = vi.fn();
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    await using screen = await render(
      <UiComposition
        draftKey="display"
        readOnly={false}
        result={{ status: "displayed" }}
        onAnswer={onAnswer}
        view={{
          type: "composition",
          mode: "display",
          title: "Details",
          source: `root = Stack([Tabs([TabItem("a", "Overview", [TextContent("First panel")]), TabItem("b", "Details", [TextContent("Second panel"), Button("Visit", @OpenUrl("https://example.org"))])])])`,
        }}
      />,
    );
    await screen.getByRole("tab", { name: "Details" }).click();
    await expect.element(screen.getByText("Second panel")).toBeVisible();
    await screen.getByRole("button", { name: "Visit" }).click();
    expect(open).not.toHaveBeenCalled();
    expect(onAnswer).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

it("keeps projected questions read-only and renders only saved answers in history", async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined);
  const props = {
    draftKey: "test:ui:history",
    view: {
      type: "composition",
      mode: "question",
      title: "Notes",
      source: 'root = Stack([FormControl("Notes", Input("notes"))])',
    },
    onAnswer,
  } as const;
  await using screen = await render(<UiComposition {...props} readOnly result={null} />);
  await expect.element(screen.getByText("Read only")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Submit" })).not.toBeInTheDocument();
  await screen.rerender(<UiComposition key="editable" {...props} readOnly={false} result={null} />);
  await screen.getByRole("button", { name: "Cancel" }).click();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ status: "cancelled" });
  await screen.rerender(
    <UiComposition
      key="submitted"
      {...props}
      readOnly
      result={{
        status: "submitted",
        answer: { type: "composition", values: { notes: "Reviewed" } },
      }}
    />,
  );
  await expect.element(screen.getByText("Reviewed")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});

it("submits the active cell edit and the untouched slider's displayed minimum", async () => {
  const onAnswer = vi.fn();
  await using screen = await render(
    <UiComposition
      draftKey="test:grid-slider"
      readOnly={false}
      result={null}
      onAnswer={onAnswer}
      view={{
        type: "composition",
        mode: "question",
        title: "Review",
        source: `root = Stack([EditableTable("tasks", [{type:"text",key:"task",header:"Task"}], [{id:"one",values:["Draft"]}]), Slider("priority", "continuous", 7, 20)])`,
      }}
    />,
  );
  await expect.element(screen.getByRole("slider")).toHaveAttribute("aria-valuenow", "7");
  await screen.getByText("Draft", { exact: true }).dblClick();
  await screen.getByRole("cell").getByRole("textbox").fill("Reviewed");
  await screen.getByRole("button", { name: "Submit" }).click();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    status: "submitted",
    answer: {
      type: "composition",
      values: { tasks: [{ id: "one", values: ["Reviewed"] }], priority: [7] },
    },
  });
});

it("restores a chosen date range without interpreting ISO-looking input text as a date", async ({
  onTestFinished,
}) => {
  vi.setSystemTime(new Date(2026, 6, 1));
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const onAnswer = vi.fn();
  const form = (
    <UiComposition
      draftKey="test:range"
      readOnly={false}
      result={null}
      onAnswer={onAnswer}
      view={{
        type: "composition",
        mode: "question",
        title: "Dates",
        source: `root = Stack([DatePicker("period", "range"), Input("notes")])`,
      }}
    />
  );
  await using screen = await render(form);
  const notes = "2026-07-01T00:00:00.000Z";
  await screen.getByRole("textbox").fill(notes);
  await screen.getByText("Select a range").click();
  await screen.getByRole("button", { name: /July 10(th)?, 2026/ }).click();
  await screen.getByRole("button", { name: /July 12(th)?, 2026/ }).click();
  await screen.rerender(null);
  await screen.rerender(form);
  await expect.element(screen.getByText("Jul 10, 2026 - Jul 12, 2026")).toBeVisible();
  await expect.element(screen.getByRole("textbox")).toHaveValue(notes);
  await screen.getByRole("button", { name: "Submit" }).click();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
    status: "submitted",
    answer: {
      type: "composition",
      values: {
        period: {
          from: new Date(2026, 6, 10).toISOString(),
          to: new Date(2026, 6, 12).toISOString(),
        },
        notes,
      },
    },
  });
});
