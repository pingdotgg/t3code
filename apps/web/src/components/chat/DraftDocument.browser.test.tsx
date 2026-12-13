import { readSnapshot } from "~/lib/citationSnapshots";
import { type AssistantCitation, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";
import { page } from "vite-plus/test/browser";
import { it, expect, vi } from "vite-plus/test";
import { useState } from "react";
import { render } from "../../../test/render";
import { revealCardRegion } from "~/lib/cardRegions";
import { DraftDocument } from "./DraftDocument";
import {
  captureAssistantTextSelection,
  resolveAssistantCitationRange,
} from "../../lib/assistantTextSelection";
import "../../index.css";
const initial =
  "Hi team,\n\nThe release is scheduled for Tuesday. The release code is PINE-34.\n\nThanks,\nMaya";
const updated = initial.replace("Hi team,", "Hi release team,");
function Example() {
  const [draft, set] = useState({ body: initial, revision: 0, reviewed: [] as readonly number[] });
  return (
    <div
      data-testid="scene"
      data-assistant-citation-viewport=""
      style={{ width: 600, background: "var(--background)", padding: 16 }}
    >
      <section
        data-assistant-citation-source="draft:release"
        data-citation-kind="draft"
        data-citation-revision={draft.revision}
      >
        <DraftDocument
          title="Release update"
          {...draft}
          editable
          changes={[
            { before: "Tuesday", after: "Friday at 9am" },
            { before: "PINE-34", after: "PINE-43" },
          ]}
          onSave={async (body, revision, reviewed) => {
            expect(revision).toBe(draft.revision);
            set({ body, reviewed, revision: revision + 1 });
          }}
          onCopy={() => {}}
        />
      </section>
    </div>
  );
}
it("walks one draft from original to final", async () => {
  await page.viewport(760, 700);
  const viewport = document.createElement("div");
  const cite = vi.fn((_citation: AssistantCitation) => true);
  await using s = await render(
    <>
      <Example />
      <AssistantSelectionToolbar
        viewport={viewport}
        onCite={cite}
        threadRef={{ threadId: ThreadId.make("demo"), environmentId: EnvironmentId.make("demo") }}
      />
    </>,
    { container: viewport },
  );
  const button = (name: string) => s.getByRole("button", { name, exact: true });
  await expect.element(s.getByText("PINE-43", { exact: true })).toBeVisible();
  await button("Review suggestions").click();
  await expect.element(s.getByText("PINE-43", { exact: true })).not.toBeInTheDocument();
  await s.getByText(/Hi team,/).click();
  const box = s.getByRole("textbox");
  await box.fill(updated);
  await s.getByRole("heading").click();
  await expect.element(s.getByText(/Hi release team,/)).toBeVisible();
  await expect.poll(() => s.getByRole("status").element().textContent).toBe("");
  await revealCardRegion(s.container, "suggestion:0:after");
  await expect.element(s.getByText("Friday at 9am", { exact: true })).toBeVisible();
  await s.getByText("Friday at 9am", { exact: true }).dblClick();
  expect(
    captureAssistantTextSelection(s.container, document.getSelection())?.selector.source,
  ).toEqual({ kind: "draft", revision: "1", region: "suggestion:0:after" });
  const captured = captureAssistantTextSelection(s.container, document.getSelection())!;
  expect(resolveAssistantCitationRange(captured.source, captured.selector)).not.toBeNull();
  expect(
    resolveAssistantCitationRange(captured.source, {
      ...captured.selector,
      source: { ...captured.selector.source!, revision: "0" },
    }),
  ).toBeNull();
  await expect.element(page.getByRole("button", { name: "Cite selection" })).toBeVisible();
  await page.getByRole("button", { name: "Cite selection" }).click();
  expect(cite).toHaveBeenCalledTimes(1);
  await expect.element(s.getByText("Tuesday", { exact: true })).toBeVisible();
  await s
    .getByRole("group", { name: "Tuesday → Friday at 9am" })
    .getByRole("button", { name: "Accept" })
    .click();
  await expect.element(s.getByText("PINE-43", { exact: true })).toBeVisible();
  await button("Reject").click();
  const snapshot = await readSnapshot(cite.mock.calls[0]![0]);
  if (!snapshot || !("runs" in snapshot)) throw new Error("Missing original draft");
  expect(
    snapshot.runs
      .filter((r) => r.change === "del")
      .map((r) => r.text)
      .join(""),
  ).toBe("Tuesday");
  expect(
    snapshot.runs
      .filter((r) => r.change === "ins")
      .map((r) => r.text)
      .join(""),
  ).toBe("Friday at 9am");
  const p = s.container.querySelector("article p")!;
  expect(p.textContent).toContain("Friday at 9am. The release code is PINE-34.");
  const range = document.createRange();
  const at = p.textContent!.indexOf("Friday at 9am");
  range.setStart(p.firstChild!, at);
  range.setEnd(p.firstChild!, at + 13);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  expect(captureAssistantTextSelection(s.container, sel)?.range.toString()).toBe("Friday at 9am");
  sel.removeAllRanges();
  await s.getByText(/Hi release team,/).click();
  await box.fill(updated.replace("Tuesday", "Friday"));
  await s.getByRole("heading").click();
  await expect.element(s.getByText(/scheduled for Friday\./)).toBeVisible();
});

it.each(["Accept all", "Reject all"])("%s records both decisions together", async (action) => {
  const onSave = vi.fn(async () => {});
  await using s = await render(
    <DraftDocument
      title="Schedule"
      body="Start Tuesday. Code PINE-34."
      revision={4}
      reviewed={[2]}
      editable
      changes={[
        { before: "PINE-34", after: "PINE-43" },
        { before: "Tuesday", after: "Friday at 9am" },
      ]}
      onSave={onSave}
      onCopy={() => {}}
    />,
  );
  await s.getByRole("button", { name: action, exact: true }).click();
  expect(onSave.mock.calls).toEqual([
    [
      action === "Accept all"
        ? "Start Friday at 9am. Code PINE-43."
        : "Start Tuesday. Code PINE-34.",
      4,
      [2, 1, 0],
    ],
  ]);
});
it("shows status only for local edits and slow saves", async () => {
  const gate = Promise.withResolvers<void>();
  await using s = await render(
    <DraftDocument
      title="Schedule"
      body="Start Tuesday."
      revision={4}
      editable
      onSave={() => gate.promise}
      onCopy={() => {}}
    />,
  );
  await s.getByText("Start Tuesday.").click();
  await s.getByRole("textbox").fill("Start Friday.");
  await expect.element(s.getByRole("status")).toHaveTextContent("Unsaved");
  await s.getByRole("heading").click();
  await expect.element(s.getByRole("status")).toHaveTextContent("Saving…");
  gate.resolve();
  await expect.poll(() => s.getByRole("status").element().textContent).toBe("");
});
