import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { setPrivacyModeEnabled } from "../privacy/privacyMode";
import { BranchPicker, BranchPickerRefItem } from "./BranchPicker";
import { ComboboxTrigger } from "./ui/combobox";
import "../index.css";

vi.mock(import("../hooks/useUiTranslation"), async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "en") };
});

it("updates current branch badges when the ref names stay the same", async () => {
  const names = ["main", "feature"];
  const picker = (current: string) => (
    <BranchPicker
      items={names}
      filteredItems={names}
      value={current}
      query=""
      onQueryChange={() => {}}
      open
      onOpenChange={() => {}}
      onSelectItem={() => {}}
      hasNextPage={false}
      isFetchingNextPage={false}
      onLoadNext={() => {}}
      statusText={null}
      popupProps={{ className: "flex h-60 w-80 flex-col" }}
      renderItem={(name, index) => (
        <BranchPickerRefItem
          branch={{
            name,
            current: name === current,
            isDefault: name === "main",
            worktreePath: name === current ? "/repo" : null,
          }}
          projectCwd="/repo"
          index={index}
          onClick={() => {}}
        />
      )}
    >
      <ComboboxTrigger>Branches</ComboboxTrigger>
    </BranchPicker>
  );
  await using screen = await render(picker("main"));
  await expect.element(page.getByRole("option", { name: /main/ })).toMatchTextContent(/current/);
  await expect
    .element(page.getByRole("option", { name: /feature/ }))
    .not.toMatchTextContent(/current/);
  expect(
    page.getByRole("option", { name: /main/ }).element().querySelector("[data-privacy]"),
  ).toBeNull();
  expect(
    page
      .getByRole("option", { name: /feature/ })
      .element()
      .querySelector('[data-privacy="title"]')?.textContent,
  ).toBe("feature");
  const featureTruncate = page
    .getByRole("option", { name: /feature/ })
    .element()
    .querySelector<HTMLElement>('[data-privacy="title"]');
  const mainTruncate = page
    .getByRole("option", { name: /main/ })
    .element()
    .querySelector<HTMLElement>('[title="main"]');
  expect(featureTruncate?.getAttribute("title")).toBe("feature");
  expect(mainTruncate?.getAttribute("title")).toBe("main");

  using _resetPrivacy = { [Symbol.dispose]: () => setPrivacyModeEnabled(false) };
  await act(() => setPrivacyModeEnabled(true));
  expect(featureTruncate?.hasAttribute("title")).toBe(false);
  expect(mainTruncate?.getAttribute("title")).toBe("main");
  await act(() => setPrivacyModeEnabled(false));
  expect(featureTruncate?.getAttribute("title")).toBe("feature");

  await screen.rerender(picker("feature"));
  await expect
    .element(page.getByRole("option", { name: /main/ }))
    .not.toMatchTextContent(/current/);
  await expect.element(page.getByRole("option", { name: /feature/ })).toMatchTextContent(/current/);
});
