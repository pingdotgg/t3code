import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Combobox, ComboboxSearchInput, useComboboxFilter } from "./combobox";

const DECOMPOSED_RESUME = "Résumé";
const COMPOSED_CAFE = "Café";

function matchingLabels(labels: ReadonlyArray<string>, query: string): string[] {
  const matches: string[] = [];
  function Probe() {
    const filter = useComboboxFilter();
    for (const label of labels) {
      if (filter.contains({ label }, query, (item) => item.label)) matches.push(label);
    }
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return matches;
}

describe("useComboboxFilter", () => {
  it("matches accents written as a separate mark in the label or the query", () => {
    const labels = [DECOMPOSED_RESUME, COMPOSED_CAFE, "Other"];

    expect(matchingLabels(labels, "résumé")).toEqual([DECOMPOSED_RESUME]);
    expect(matchingLabels(labels, "resume")).toEqual([DECOMPOSED_RESUME]);
    expect(matchingLabels(labels, "café")).toEqual([COMPOSED_CAFE]);
    expect(matchingLabels(labels, "oth")).toEqual(["Other"]);
  });
});

describe("ComboboxSearchInput", () => {
  it("names the field after its placeholder unless the caller names it", () => {
    const render = (props: { placeholder: string; "aria-label"?: string }) =>
      renderToStaticMarkup(
        <Combobox items={[]}>
          <ComboboxSearchInput {...props} />
        </Combobox>,
      );

    expect(render({ placeholder: "Search models..." })).toContain('aria-label="Search models..."');
    expect(render({ placeholder: "Search", "aria-label": "Search commands" })).toContain(
      'aria-label="Search commands"',
    );
  });
});
