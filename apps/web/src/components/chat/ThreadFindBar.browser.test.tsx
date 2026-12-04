import { useEffect } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { registerCommands } from "~/shortcuts/dispatcher";
import { render } from "../../../test/render";
import { ThreadFindBar } from "./ThreadFindBar";

// Stands in for the chat's window capture listener, which opens the branch picker on
// Mod+Shift+G unless the key was already handled.
function Chat(props: { branchOpens: string[]; steps: number[] }) {
  useEffect(() => {
    const openBranchPicker = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !event.shiftKey || event.key.toLowerCase() !== "g") return;
      event.preventDefault();
      props.branchOpens.push("open");
    };
    window.addEventListener("keydown", openBranchPicker, true);
    return () => window.removeEventListener("keydown", openBranchPicker, true);
  }, [props.branchOpens]);
  return (
    <>
      <textarea aria-label="Composer" />
      <div role="search">
        <input aria-label="Search threads" />
      </div>
      <ThreadFindBar
        open
        query="needle"
        matchCount={3}
        status={null}
        onRetry={() => {}}
        activeIndex={0}
        navigationId={1}
        settled
        focusRequestId={1}
        onQueryChange={() => {}}
        onNext={() => void props.steps.push(1)}
        onPrevious={() => void props.steps.push(-1)}
        onClose={() => {}}
      />
    </>
  );
}

const mod = navigator.platform.toLowerCase().includes("mac") ? "Meta" : "Control";
const next = `{${mod}>}g{/${mod}}`;
const previous = `{${mod}>}{Shift>}G{/Shift}{/${mod}}`;

it("steps matches on Mod+G and Mod+Shift+G ahead of the branch picker chord", async () => {
  // appInit installs the command dispatcher before any chat mounts.
  using _dispatcher = { [Symbol.dispose]: registerCommands({}) };
  const branchOpens: string[] = [];
  const steps: number[] = [];
  // router: false because the find bar never navigates.
  await using _screen = await render(<Chat branchOpens={branchOpens} steps={steps} />, {
    router: false,
  });
  await expect.element(page.getByRole("searchbox", { name: "Find in thread" })).toHaveFocus();

  await userEvent.keyboard(next);
  await userEvent.keyboard(previous);
  await userEvent.click(page.getByRole("textbox", { name: "Composer" }));
  await userEvent.keyboard(previous);
  expect(steps).toEqual([1, -1, -1]);
  expect(branchOpens).toEqual([]);

  await userEvent.click(page.getByRole("textbox", { name: "Search threads" }));
  await userEvent.keyboard(next);
  expect(steps).toEqual([1, -1, -1]);
});
