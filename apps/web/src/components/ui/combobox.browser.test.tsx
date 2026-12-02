import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import {
  Autocomplete,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "./autocomplete";
import {
  Combobox,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
} from "./combobox";

const items = [
  ...Array.from({ length: 40 }, (_, index) => `option-${index}`),
  ...Array.from({ length: 12 }, (_, index) => `match-${index}`),
];

const pickers = {
  combobox: (
    <Combobox defaultOpen items={items}>
      <ComboboxInput aria-label="Search options" />
      <ComboboxPopup>
        <ComboboxList scrollAreaClassName="max-h-72">
          {(item: string) => (
            <ComboboxItem key={item} value={item}>
              {item}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  ),
  autocomplete: (
    <Autocomplete defaultOpen items={items}>
      <AutocompleteInput aria-label="Search options" />
      <AutocompletePopup>
        <AutocompleteList scrollAreaClassName="max-h-72">
          {(item: string) => (
            <AutocompleteItem key={item} value={item}>
              {item}
            </AutocompleteItem>
          )}
        </AutocompleteList>
      </AutocompletePopup>
    </Autocomplete>
  ),
};

it.each(["combobox", "autocomplete"] as const)(
  "resizes the capped %s scrollbar thumb when filtering shortens the list",
  async (kind) => {
    await using _screen = await render(pickers[kind], {
      router: false /* filtering a popup list does not involve routing */,
    });

    const viewport = page
      .getByRole("listbox")
      .element()
      .closest("[data-slot=scroll-area-viewport]");
    if (!viewport) throw new Error("List is not inside a scroll area");
    await vi.waitFor(() => expect(viewport.clientHeight).toBeLessThanOrEqual(288));
    const thumbHeight = () =>
      document
        .querySelector(
          "[data-slot=scroll-area-scrollbar][data-orientation=vertical] [data-slot=scroll-area-thumb]",
        )
        ?.getBoundingClientRect().height ?? 0;
    await vi.waitFor(() => expect(thumbHeight()).toBeGreaterThan(0));
    const unfilteredThumbHeight = thumbHeight();

    await userEvent.click(page.getByRole("combobox", { name: "Search options" }));
    await userEvent.keyboard("match");
    await vi.waitFor(() => expect(page.getByRole("option").elements()).toHaveLength(12));
    await vi.waitFor(() => expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight));

    await vi.waitFor(() => expect(thumbHeight()).toBeGreaterThan(unfilteredThumbHeight * 2));
  },
);

it("closes when its trigger scrolls out of the scroll container", async () => {
  await using _screen = await render(
    <div className="h-40 overflow-y-auto" data-testid="scroller">
      <Combobox defaultOpen items={items}>
        <ComboboxTrigger>Pick</ComboboxTrigger>
        <ComboboxPopup>
          <ComboboxList>
            {(item: string) => (
              <ComboboxItem key={item} value={item}>
                {item}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
      <div className="h-[200vh]" />
    </div>,
    { router: false /* a scrolled-away trigger does not involve routing */ },
  );

  await vi.waitFor(() => expect(page.getByRole("listbox").elements()).toHaveLength(1));
  page.getByTestId("scroller").element().scrollTop = 400;

  await vi.waitFor(() =>
    expect(page.getByRole("listbox", { includeHidden: true }).elements()).toHaveLength(0),
  );
});
