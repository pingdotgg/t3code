import { parseDiffFromFile } from "@pierre/diffs";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

vi.mock(import("../../hooks/useTheme"), async (original) => ({
  ...(await original()),
  useRenderedAppearance: (() => "dark") as never,
}));

import { getDiffHeaderFileKey } from "./diffHeaderClick";
import { StyledDiffCodeView } from "./StyledDiffCodeView";

it("finds a header's file when its shadow root belongs to a pop-out's window", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  using _frame = { [Symbol.dispose]: () => frame.remove() };
  const view = frame.contentWindow as Window & typeof globalThis;
  const host = document.createElement("div");
  host.innerHTML = '<button data-diff-file-key="a.ts"></button>';
  const header = document.createElement("div");
  const root = host.attachShadow({ mode: "open" });
  root.append(header);
  // After a garbage collection, a pop-out's event recreates the root as its own window's class.
  Object.setPrototypeOf(root, view.ShadowRoot.prototype);

  expect(getDiffHeaderFileKey(header)).toBe("a.ts");
});

/** Chromium before 137 has no composed ranges, and Safari 16.4 no shadow selection at all. */
function withoutSelectionApis(shadowSelection: boolean) {
  const { getComposedRanges } = Selection.prototype;
  Reflect.deleteProperty(Selection.prototype, "getComposedRanges");
  const own = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "getSelection");
  if (!shadowSelection) Reflect.deleteProperty(ShadowRoot.prototype, "getSelection");
  return {
    [Symbol.dispose]: () => {
      Selection.prototype.getComposedRanges = getComposedRanges;
      if (own) Object.defineProperty(ShadowRoot.prototype, "getSelection", own);
    },
  };
}

it.each([
  ["with composed ranges", () => null],
  ["without composed ranges", () => withoutSelectionApis(true)],
  ["without shadow selections", () => withoutSelectionApis(false)],
])("copies split diff rows after their whole file has scrolled away, %s", async (_, engine) => {
  using _engine = engine();
  const contents = (prefix: string) =>
    Array.from({ length: 60 }, (_, index) =>
      index === 1 || index === 40 ? `${prefix} ${index}\n` : `same ${index}\n`,
    ).join("");
  const diff = (name: string, before: string, after: string) =>
    parseDiffFromFile({ name, contents: before }, { name, contents: after });
  const added = Array.from({ length: 400 }, (_, index) => `line ${index}\n`).join("");
  await using screen = await render(
    <StyledDiffCodeView
      style={{ height: 300, width: 800, overflow: "auto" }}
      items={[
        { type: "diff", id: "short", fileDiff: diff("a.txt", contents("old"), contents("new")) },
        { type: "diff", id: "long", fileDiff: diff("b.txt", "", added) },
      ]}
      options={{ theme: "pierre-dark", diffStyle: "split" }}
    />,
    // This viewer fixture does not navigate or read router state.
    { router: false },
  );
  const row = (column: string, text: string) =>
    [...screen.container.querySelectorAll("diffs-container")]
      .flatMap((host) => [
        ...host.shadowRoot!.querySelectorAll<HTMLElement>(`[data-${column}] [data-line]`),
      ])
      .find((candidate) => candidate.textContent.trimEnd() === text);
  await vi.waitFor(() => expect(row("additions", "new 40")).toBeDefined());
  // A drag, because Safari 16.4 leaves only the pointer to go by.
  await userEvent.dragAndDrop(row("additions", "new 1")!, row("additions", "same 5")!, {
    sourcePosition: { x: 1, y: 8 },
    targetPosition: { x: 200, y: 8 },
  });
  screen.container.querySelector(".diff-render-surface")!.scrollTop = 5000;
  await vi.waitFor(() => expect(row("additions", "new 1")).toBeUndefined());

  const clipboardData = new DataTransfer();
  document.activeElement!.dispatchEvent(
    new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
  );
  expect(clipboardData.getData("text/plain")).toBe("new 1\nsame 2\nsame 3\nsame 4\nsame 5");
});
