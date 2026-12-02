import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { PullRequestCandidatePicker } from "./PullRequestCandidatePicker";

const people = Array.from({ length: 40 }, (_, index) => `person-${index}`);

function Picker() {
  const [open, setOpen] = useState(false);
  return (
    <PullRequestCandidatePicker
      icon="+"
      label="Request a review"
      allowed
      disabledReason=""
      open={open}
      onOpenChange={setOpen}
      query=""
      onQueryChange={() => {}}
      searchLabel="Search people"
      isPending={false}
      error={null}
      candidates={people}
      emptyLabel=""
      noMatchLabel=""
      errorLabel=""
      truncated={false}
      truncatedLabel=""
      candidateKey={(person) => person}
      onSelect={() => {}}
    >
      {(person) => person}
    </PullRequestCandidatePicker>
  );
}

it("holds the panel still while the picker is open", async () => {
  await using screen = await render(
    <div data-testid="panel" className="h-96 w-96 overflow-y-auto">
      <div data-testid="header" className="h-24" />
      <Picker />
      <div className="h-[200vh]" />
    </div>,
    { router: false /* the picker does not route */ },
  );
  await screen.getByLabelText("Request a review").click();
  const list = page.getByRole("listbox").element();
  const listViewport = list.closest("[data-slot=scroll-area-viewport]")!;
  const panel = screen.getByTestId("panel").element();
  const header = screen.getByTestId("header").element().getBoundingClientRect();
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };

  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: frame.left + header.left + header.width / 2,
    y: frame.top + header.top + header.height / 2,
    deltaX: 0,
    deltaY: 300,
  });
  await userEvent.wheel(list, { delta: { y: 300 } });

  await vi.waitFor(() => expect(listViewport.scrollTop).toBeGreaterThan(0));
  expect(panel.scrollTop).toBe(0);
});
